import { randomUUID } from "node:crypto";
import type { ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import {
  COORDINATOR_TOOL_DEFINITIONS,
  runCoordinatorTool,
  type CoordinatorMode,
  type ToolContext,
  type ToolOutcome,
} from "./coordinator-tools.js";
import {
  compact,
  estimateMessages,
  estimateTokens,
  splitForCompaction,
  startsUserTurn,
  type CompactionSplit,
  summaryOf,
  withSummary,
} from "./compaction.js";
import { parseIncoming, type IncomingMessage } from "./envelope.js";
import { readDigest } from "./inbox.js";
import { escapeXml, quoteRelay, strongestTrust, type Trust } from "./trust.js";
import {
  isText,
  isToolUse,
  promptTokens,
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
/** The tool list's share of every request, estimated once from its JSON. */
const TOOLS_ESTIMATE = estimateTokens(JSON.stringify(COORDINATOR_TOOL_DEFINITIONS));

export interface ConversationState {
  version: 2;
  messages: ChatMessage[];
  userMessages: Array<[id: string, text: string]>;
  nextUserMessage: number;
  /** Memory hash last shown to the model, so unchanged memory is not repeated every turn. */
  shownMemoryHash: string | null;
  /** summary.md hash the transcript's summary block was written from. */
  shownSummaryHash: string | null;
  /** Bumped whenever the transcript is rebuilt (compaction or trim): a new cache prefix. */
  epoch: number;
  /** Prompt tokens of the latest model request, as the API counted them. */
  lastPromptTokens: number | null;
  /** lastPromptTokens / estimateMessages of that request, to correct the estimate. */
  tokensPerEstimate: number | null;
  compactions: number;
}

export function emptyConversation(): ConversationState {
  return {
    version: 2,
    messages: [],
    userMessages: [],
    nextUserMessage: 1,
    shownMemoryHash: null,
    shownSummaryHash: null,
    epoch: 0,
    lastPromptTokens: null,
    tokensPerEstimate: null,
    compactions: 0,
  };
}

/** Reads a saved transcript; version 1 (before compaction) gains the new fields. */
export function migrateConversation(saved: unknown): ConversationState {
  const value = saved as
    | (Omit<Partial<ConversationState>, "version"> & { version?: number })
    | null;
  if (!value || (value.version !== 1 && value.version !== 2)) return emptyConversation();
  return { ...emptyConversation(), ...value, version: 2 } as ConversationState;
}

export interface TurnSink {
  item(item: ProviderTimelineItem): void;
}

export interface TurnResult {
  status: "completed" | "failed" | "canceled";
  error?: string;
  usage: {
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
    cacheWriteTokens: number;
  };
  rounds: number;
  compaction?: CompactionEvent | null;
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
  /** Prompt tokens past which older turns are compacted before the next turn; 0 = never. */
  contextBudget?: number;
  keepRecentTurns?: number;
  summaryModel?: string;
  memoryMaxChars?: number;
  /**
   * The project's batching inbox. A turn the user's own message starts counts as presence and
   * takes along any thread events still held, so the user's turn sees everything at once.
   */
  inbox?: {
    touch(): Promise<void>;
    drain(): Promise<string | null>;
  };
}

export interface CompactionEvent {
  removedMessages: number;
  keptMessages: number;
  memoryChanged: boolean;
  /** Set when the summary model failed and the transcript was trimmed without a summary. */
  error?: string;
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
  /** The strongest trust among the messages that started the current turn. */
  turnTrust: Trust = "relay";
  private readonly options: CoordinatorSessionOptions;

  constructor(options: CoordinatorSessionOptions, state: ConversationState) {
    this.options = options;
    this.state = state;
    this.model = options.model;
    this.mode = options.mode;
  }

  static async load(options: CoordinatorSessionOptions): Promise<CoordinatorSession> {
    const saved = await options.store.readConversation<unknown>(options.conversationId);
    return new CoordinatorSession(options, migrateConversation(saved));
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
      turnTrust: this.turnTrust,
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

  /**
   * The turn's incoming messages, each tagged with its trust. The user's words go in as they are;
   * everything else is escaped, so no text a thread wrote can open or close a message here. A
   * digest the plugin signed is already escaped and keeps its structure; anything that only looks
   * like one is quoted like any other relay text.
   */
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
      const digest = message.trust === "relay" ? readDigest(message.text) : null;
      const attributes = [
        `trust="${message.trust}"`,
        `kind="${escapeXml(digest ? "digest" : message.kind)}"`,
        message.event ? `event="${escapeXml(message.event)}"` : "",
        threadId ? `thread="${threadId}"` : "",
        message.sourceAgentTitle ? `from="${escapeXml(message.sourceAgentTitle)}"` : "",
      ]
        .filter(Boolean)
        .join(" ");
      parts.push(`<message ${attributes}>\n${digest ?? quoteRelay(message.text)}\n</message>`);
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

  /** The prompt size the transcript would make, corrected by what the API last counted. */
  estimatePromptTokens(system: string): number {
    const raw = estimateTokens(system) + estimateMessages(this.state.messages) + TOOLS_ESTIMATE;
    return Math.round(raw * (this.state.tokensPerEstimate ?? 1));
  }

  private overBudget(system: string): boolean {
    const budget = this.options.contextBudget ?? 0;
    if (budget <= 0) return false;
    return Math.max(this.state.lastPromptTokens ?? 0, this.estimatePromptTokens(system)) > budget;
  }

  private startEpoch(messages: ChatMessage[]): void {
    this.state.messages = messages;
    this.state.epoch += 1;
    // The new conversation has not seen memory yet.
    this.state.shownMemoryHash = null;
    this.state.lastPromptTokens = null;
  }

  /**
   * Folds the oldest turns into the rolling summary when the last request was over budget, and
   * falls back to the message cap when compaction is off or found nothing to fold.
   */
  async compactIfNeeded(system: string, signal?: AbortSignal): Promise<CompactionEvent | null> {
    const budget = this.options.contextBudget ?? 0;
    if (budget > 0 && this.overBudget(system)) {
      const split = this.pickSplit(budget);
      if (split) return this.fold(split, signal);
    }
    return this.trimToMessageCap();
  }

  /** Keeps fewer recent turns while they alone would fill most of the budget. */
  private pickSplit(budget: number): CompactionSplit | null {
    let keep = this.options.keepRecentTurns ?? 6;
    let split = splitForCompaction(this.state.messages, keep);
    const ratio = this.state.tokensPerEstimate ?? 1;
    while (split && keep > 1 && estimateMessages(split.recent) * ratio > budget * 0.6) {
      keep -= 1;
      split = splitForCompaction(this.state.messages, keep);
    }
    return split;
  }

  /** Summarizes `older` and starts a new epoch from the summary and `recent`. */
  private async fold(split: CompactionSplit, signal?: AbortSignal): Promise<CompactionEvent> {
    const { older, recent } = split;
    const { store, conversationId } = this.options;
    try {
      const result = await compact({
        llm: this.options.llm,
        model: this.options.summaryModel ?? this.model,
        store,
        older,
        memoryMaxChars: this.options.memoryMaxChars ?? 3000,
        signal,
      });
      await store.archiveMessages(conversationId, older);
      this.startEpoch(withSummary(recent, result.summary));
      this.state.shownSummaryHash = (await store.readSummary()).hash;
      this.state.compactions += 1;
      await store.appendMetric({
        at: new Date().toISOString(),
        conversationId,
        kind: "compaction",
        epoch: this.state.epoch,
        promptTokens: promptTokens(result.usage),
        outputTokens: result.usage?.output_tokens ?? 0,
        cachedTokens: result.usage?.cache_read_input_tokens ?? 0,
        messages: older.length,
        ...(result.memoryChanged ? { note: "memory updated" } : {}),
      });
      return {
        removedMessages: older.length,
        keptMessages: recent.length,
        memoryChanged: result.memoryChanged,
      };
    } catch (error) {
      if (signal?.aborted) throw error;
      // Without a new summary the old turns are still archived; the model keeps the newest ones.
      await store.archiveMessages(conversationId, older);
      const summary = summaryOf(this.state.messages);
      this.startEpoch(summary ? withSummary(recent, summary) : recent);
      return {
        removedMessages: older.length,
        keptMessages: recent.length,
        memoryChanged: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private async trimToMessageCap(): Promise<CompactionEvent | null> {
    if (this.state.messages.length <= this.options.maxTranscriptMessages) return null;
    const kept = trimForNewEpoch(this.state.messages, KEEP_ON_RESET);
    const removed = this.state.messages.length - kept.length;
    await this.options.store.archiveMessages(
      this.options.conversationId,
      this.state.messages.slice(0, removed),
    );
    const summary = summaryOf(this.state.messages);
    this.startEpoch(summary && summaryOf(kept) === null ? withSummary(kept, summary) : kept);
    return { removedMessages: removed, keptMessages: kept.length, memoryChanged: false };
  }

  /** A summary the user edited in the context tab replaces the one at the transcript's head. */
  private async refreshSummary(): Promise<void> {
    if (summaryOf(this.state.messages) === null) return;
    const summary = await this.options.store.readSummary();
    if (summary.hash === this.state.shownSummaryHash) return;
    this.state.messages = withSummary(this.state.messages, summary.content);
    this.state.shownSummaryHash = summary.hash;
  }

  async runTurn(input: {
    promptText: string;
    turnId: string;
    sink: TurnSink;
    signal: AbortSignal;
  }): Promise<TurnResult> {
    const usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0 };
    const { sink, signal, turnId } = input;
    const system = renderSystemPrompt(await this.options.store.readInstructions());
    let itemCounter = 0;
    const nextId = (prefix: string) => `${turnId}-${prefix}${++itemCounter}`;
    const compaction = await this.compactIfNeeded(system, signal).catch((error) => {
      if (signal.aborted) return null;
      throw error;
    });
    if (compaction?.error) {
      sink.item({
        type: "notification",
        id: nextId("n"),
        level: "warning",
        message: `Context summary failed, older turns were trimmed: ${compaction.error}`,
      });
    }
    await this.refreshSummary();
    const parsed = parseIncoming(input.promptText);
    this.turnTrust = strongestTrust(parsed.map((message) => message.trust));
    let incoming = await this.renderIncoming(parsed);
    if (this.turnTrust === "principal" && this.options.inbox) {
      await this.options.inbox.touch().catch(() => undefined);
      const held = await this.options.inbox.drain().catch(() => null);
      if (held) incoming += `\n\n<message trust="relay" kind="digest">\n${held}\n</message>`;
    }
    const context = await this.renderContext();
    this.state.messages.push({
      role: "user",
      content: [{ type: "text", text: `${context}\n\n${incoming}` }],
    });
    await this.save();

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
      await this.recordRequest(system, response);
      const next = await this.applyResponse(response, sink, nextId);
      await this.save();
      if (next === "done") return { status: "completed", usage, rounds: round, compaction };
    }
    sink.item({
      type: "notification",
      id: nextId("n"),
      level: "warning",
      message: `Stopped after ${MAX_ROUNDS} model rounds in one turn`,
    });
    return { status: "completed", usage, rounds: MAX_ROUNDS, compaction };
  }

  /** Keeps the API's count of this request: the budget check and the benchmark read it. */
  private async recordRequest(system: string, response: LlmResponse): Promise<void> {
    const counted = promptTokens(response.usage);
    if (counted <= 0) return;
    const estimate = this.estimatePromptTokensRaw(system);
    this.state.lastPromptTokens = counted;
    if (estimate > 0) this.state.tokensPerEstimate = counted / estimate;
    await this.options.store.appendMetric({
      at: new Date().toISOString(),
      conversationId: this.options.conversationId,
      kind: "turn",
      epoch: this.state.epoch,
      promptTokens: counted,
      outputTokens: response.usage?.output_tokens ?? 0,
      cachedTokens: response.usage?.cache_read_input_tokens ?? 0,
      messages: this.state.messages.length,
    });
  }

  private estimatePromptTokensRaw(system: string): number {
    return estimateTokens(system) + estimateMessages(this.state.messages) + TOOLS_ESTIMATE;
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
  usage.cacheWriteTokens += response.usage?.cache_creation_input_tokens ?? 0;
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
