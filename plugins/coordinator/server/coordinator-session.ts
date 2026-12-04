import { randomUUID } from "node:crypto";
import type { ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import {
  COORDINATOR_TOOL_DEFINITIONS,
  runCoordinatorTool,
  type CoordinatorMode,
  type ToolContext,
  type ToolOutcome,
} from "./coordinator-tools.js";
import { parseIncoming, type IncomingMessage } from "./envelope.js";
import {
  isText,
  isToolUse,
  type ChatMessage,
  type ContentBlock,
  type LlmClient,
  type LlmResponse,
  type ToolResultBlock,
  type ToolUseBlock,
} from "./llm.js";
import type { PaseoTools } from "./paseo-mcp.js";
import type { ProjectStore } from "./project-store.js";
import { renderSystemPrompt } from "./prompts.js";
import type { Effort } from "./settings.js";
import { loadBoard, renderBoard } from "./thread-board.js";

/** Model rounds one turn may take before the coordinator stops and says so. */
const MAX_ROUNDS = 24;
/** Messages kept when a long transcript starts a fresh model conversation. */
const KEEP_ON_RESET = 40;

export interface ConversationState {
  version: 1;
  messages: ChatMessage[];
  userMessages: Array<[id: string, text: string]>;
  nextUserMessage: number;
  /** Memory hash last shown to the model, so unchanged memory is not repeated every turn. */
  shownMemoryHash: string | null;
  epoch: number;
}

export function emptyConversation(): ConversationState {
  return {
    version: 1,
    messages: [],
    userMessages: [],
    nextUserMessage: 1,
    shownMemoryHash: null,
    epoch: 0,
  };
}

export interface TurnSink {
  item(item: ProviderTimelineItem): void;
}

export interface TurnResult {
  status: "completed" | "failed" | "canceled";
  error?: string;
  usage: { inputTokens: number; outputTokens: number; cachedInputTokens: number };
  rounds: number;
}

export interface CoordinatorSessionOptions {
  conversationId: string;
  store: ProjectStore;
  paseo: PaseoTools | null;
  llm: LlmClient;
  cwd: string;
  model: string;
  mode: CoordinatorMode;
  effort: Effort;
  maxTranscriptMessages: number;
}

const ATTRIBUTE_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
};

function escapeAttribute(value: string): string {
  return value.replace(/[&<>"]/g, (character) => ATTRIBUTE_ESCAPES[character] ?? character);
}

/** A message that starts a model turn: a plain user message, not a tool result. */
function startsUserTurn(message: ChatMessage): boolean {
  if (message.role !== "user") return false;
  if (typeof message.content === "string") return true;
  return !message.content.some((block) => block.type === "tool_result");
}

/**
 * Keeps the newest messages from a user-turn boundary and drops thinking blocks: the result is a
 * new conversation for the API, so nothing in it claims a prefix it no longer has.
 */
export function trimForNewEpoch(messages: ChatMessage[], keep: number): ChatMessage[] {
  let start = Math.max(0, messages.length - keep);
  while (start < messages.length && !startsUserTurn(messages[start]!)) start += 1;
  const kept: ChatMessage[] = [];
  for (const message of messages.slice(start)) {
    if (typeof message.content === "string") {
      kept.push(message);
      continue;
    }
    const content = message.content.filter(
      (block) => block.type !== "thinking" && block.type !== "redacted_thinking",
    );
    kept.push({ role: message.role, content });
  }
  return kept;
}

export class CoordinatorSession {
  state: ConversationState;
  model: string;
  mode: CoordinatorMode;
  private readonly options: CoordinatorSessionOptions;

  constructor(options: CoordinatorSessionOptions, state: ConversationState) {
    this.options = options;
    this.state = state;
    this.model = options.model;
    this.mode = options.mode;
  }

  static async load(options: CoordinatorSessionOptions): Promise<CoordinatorSession> {
    const saved = await options.store.readConversation<ConversationState>(options.conversationId);
    return new CoordinatorSession(options, saved?.version === 1 ? saved : emptyConversation());
  }

  async save(): Promise<void> {
    await this.options.store.writeConversation(this.options.conversationId, this.state);
  }

  private toolContext(): ToolContext {
    return {
      store: this.options.store,
      paseo: this.options.paseo,
      cwd: this.options.cwd,
      mode: this.mode,
      userMessages: new Map(this.state.userMessages),
    };
  }

  /** Records what Paseo told us about a thread before the model reads the board. */
  private async applyNotification(message: IncomingMessage): Promise<string | undefined> {
    if (message.kind !== "agent-notification" || !message.sourceAgentId) return undefined;
    const record = await this.options.store.findThreadByAgent(message.sourceAgentId);
    if (!record) return undefined;
    await this.options.store.updateThread(record.id, (current) => ({
      ...current,
      lastEvent: {
        event: message.event ?? "unknown",
        at: new Date().toISOString(),
        text: message.text.slice(0, 4000),
      },
    }));
    return record.id;
  }

  private async renderIncoming(messages: IncomingMessage[]): Promise<string> {
    const parts: string[] = [];
    for (const message of messages) {
      if (message.trust === "principal") {
        const id = `u${this.state.nextUserMessage++}`;
        this.state.userMessages.push([id, message.text]);
        parts.push(`<message id="${id}" trust="principal">\n${message.text}\n</message>`);
        continue;
      }
      const threadId = await this.applyNotification(message);
      const attributes = [
        `trust="relay"`,
        `kind="${escapeAttribute(message.kind)}"`,
        message.event ? `event="${escapeAttribute(message.event)}"` : "",
        threadId ? `thread="${threadId}"` : "",
        message.sourceAgentTitle ? `from="${escapeAttribute(message.sourceAgentTitle)}"` : "",
      ]
        .filter(Boolean)
        .join(" ");
      parts.push(`<message ${attributes}>\n${message.text}\n</message>`);
    }
    return parts.join("\n\n");
  }

  /** Board and memory ride in the new user message, so the transcript stays append-only. */
  private async renderContext(): Promise<string> {
    const board = renderBoard(await loadBoard(this.options.store, this.options.paseo));
    const memory = await this.options.store.readMemory();
    const sections = [`<board>\n${board}\n</board>`];
    if (memory.hash !== this.state.shownMemoryHash) {
      sections.push(
        `<memory hash="${memory.hash}">\n${memory.content.trim() || "(empty)"}\n</memory>`,
      );
      this.state.shownMemoryHash = memory.hash;
    }
    return sections.join("\n");
  }

  private maybeStartNewEpoch(): void {
    if (this.state.messages.length <= this.options.maxTranscriptMessages) return;
    this.state.messages = trimForNewEpoch(this.state.messages, KEEP_ON_RESET);
    this.state.epoch += 1;
    // The new conversation has not seen memory yet.
    this.state.shownMemoryHash = null;
  }

  async runTurn(input: {
    promptText: string;
    turnId: string;
    sink: TurnSink;
    signal: AbortSignal;
  }): Promise<TurnResult> {
    const usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
    const { sink, signal, turnId } = input;
    this.maybeStartNewEpoch();
    const incoming = await this.renderIncoming(parseIncoming(input.promptText));
    const context = await this.renderContext();
    this.state.messages.push({
      role: "user",
      content: [{ type: "text", text: `${context}\n\n${incoming}` }],
    });
    await this.save();

    const system = renderSystemPrompt(await this.options.store.readInstructions());
    let itemCounter = 0;
    const nextId = (prefix: string) => `${turnId}-${prefix}${++itemCounter}`;

    for (let round = 1; round <= MAX_ROUNDS; round += 1) {
      if (signal.aborted) return { status: "canceled", usage, rounds: round - 1 };
      let response: LlmResponse;
      try {
        response = await this.options.llm.createMessage({
          model: this.model,
          system,
          messages: this.state.messages,
          tools: COORDINATOR_TOOL_DEFINITIONS,
          effort: this.options.effort,
          signal,
        });
      } catch (error) {
        if (signal.aborted) return { status: "canceled", usage, rounds: round - 1 };
        const message = error instanceof Error ? error.message : String(error);
        sink.item({ type: "error", id: nextId("e"), message });
        await this.save();
        return { status: "failed", error: message, usage, rounds: round };
      }
      addUsage(usage, response);
      const next = await this.applyResponse(response, sink, nextId);
      await this.save();
      if (next === "done") return { status: "completed", usage, rounds: round };
    }
    sink.item({
      type: "notification",
      id: nextId("n"),
      level: "warning",
      message: `Stopped after ${MAX_ROUNDS} model rounds in one turn`,
    });
    return { status: "completed", usage, rounds: MAX_ROUNDS };
  }

  /** Records one model reply, runs its tool calls, and says whether the turn goes on. */
  private async applyResponse(
    response: LlmResponse,
    sink: TurnSink,
    nextId: (prefix: string) => string,
  ): Promise<"continue" | "done"> {
    const content: ContentBlock[] = response.content ?? [];
    this.state.messages.push({ role: "assistant", content });
    for (const block of content) {
      if (isText(block) && block.text.trim()) {
        sink.item({ type: "assistant_message", id: nextId("a"), text: block.text });
      }
    }
    if (response.stop_reason === "refusal") {
      const details = response.stop_details;
      const reason = details?.explanation ?? details?.category ?? "the model declined";
      sink.item({
        type: "notification",
        id: nextId("n"),
        level: "warning",
        message: `Declined: ${reason}`,
      });
      return "done";
    }
    if (response.stop_reason === "pause_turn") return "continue";
    const toolUses = content.filter(isToolUse);
    if (toolUses.length === 0) {
      if (response.stop_reason === "max_tokens") {
        sink.item({
          type: "notification",
          id: nextId("n"),
          level: "warning",
          message: "Reply cut off at the token limit",
        });
      }
      return "done";
    }
    const toolContext = this.toolContext();
    const results = await Promise.all(
      toolUses.map((use) => runToolUse(use, toolContext, sink, nextId("t"))),
    );
    // All results of one round go back in one message.
    this.state.messages.push({ role: "user", content: results });
    return "continue";
  }
}

function addUsage(usage: TurnResult["usage"], response: LlmResponse): void {
  usage.inputTokens += response.usage?.input_tokens ?? 0;
  usage.outputTokens += response.usage?.output_tokens ?? 0;
  usage.cachedInputTokens += response.usage?.cache_read_input_tokens ?? 0;
}

function toolItem(
  use: ToolUseBlock,
  itemId: string,
  text: string,
  outcome: ToolOutcome | null,
): ProviderTimelineItem {
  const base = {
    type: "tool_call" as const,
    id: itemId,
    callId: use.id,
    name: use.name,
    detail: { type: "plain_text" as const, label: use.name, text, icon: "bot" as const },
  };
  if (!outcome) return { ...base, status: "running", error: null };
  if (outcome.isError) return { ...base, status: "failed", error: outcome.content };
  return { ...base, status: "completed", error: null };
}

async function runToolUse(
  use: ToolUseBlock,
  context: ToolContext,
  sink: TurnSink,
  itemId: string,
): Promise<ToolResultBlock> {
  sink.item(toolItem(use, itemId, JSON.stringify(use.input), null));
  const outcome = await runCoordinatorTool(use.name, use.input, context);
  sink.item(toolItem(use, itemId, outcome.summary, outcome));
  const result: ToolResultBlock = {
    type: "tool_result",
    tool_use_id: use.id,
    content: outcome.content,
  };
  if (outcome.isError) result.is_error = true;
  return result;
}

export function newConversationId(): string {
  return `c${randomUUID().replace(/-/g, "").slice(0, 20)}`;
}
