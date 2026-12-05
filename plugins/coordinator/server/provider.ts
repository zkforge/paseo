import {
  negotiateProviderCapabilities,
  requireProviderCapabilities,
  type ProviderConfigState,
  type ProviderConnection,
  type ProviderContent,
  type ProviderEvent,
  type ProviderInput,
  type ProviderMode,
  type ProviderPersistence,
  type ProviderRegistration,
  type ProviderSessionConfig,
} from "@getpaseo/plugin/server/provider";
import { CoordinatorSession, newConversationId } from "./coordinator-session.js";
import type { CoordinatorMode } from "./coordinator-tools.js";
import type { InboxRouter } from "./inbox.js";
import { createAnthropicClient, type LlmClient } from "./llm.js";
import { createPaseoTools } from "./paseo-mcp.js";
import { ProjectStore } from "./project-store.js";
import {
  COORDINATOR_MODELS,
  DEFAULT_MODEL,
  resolveSettings,
  type CoordinatorSettings,
} from "./settings.js";

export const COORDINATOR_PROVIDER_ID = "coordinator";

const CAPABILITIES = [
  "prompt.message",
  "session.configure",
  "session.metrics",
  "session.persistence",
] as const;

const MODES: ProviderMode[] = [
  {
    id: "orchestrate",
    label: "Orchestrate",
    description: "Threads run in attended modes up to moderate; permission prompts reach you",
    colorTier: "moderate",
  },
  {
    id: "autonomous",
    label: "Autonomous",
    description: "Threads may run in any attended mode",
    colorTier: "dangerous",
    isUnattended: true,
  },
];

const DEFAULT_MODE: CoordinatorMode = "orchestrate";

function toMode(value: string | undefined): CoordinatorMode {
  return value === "autonomous" ? "autonomous" : DEFAULT_MODE;
}

interface PersistedHandle {
  conversationId: string;
  projectKey: string;
}

function readHandle(persistence: ProviderPersistence | undefined): PersistedHandle | null {
  const data = persistence?.data as Partial<PersistedHandle> | null | undefined;
  if (!data || typeof data.conversationId !== "string" || typeof data.projectKey !== "string") {
    return null;
  }
  return { conversationId: data.conversationId, projectKey: data.projectKey };
}

interface LiveSession {
  coordinator: CoordinatorSession;
  config: ProviderSessionConfig;
  persistence: ProviderPersistence;
  turn: number;
  active: AbortController | null;
  /** Prompts run one at a time, in arrival order. */
  queue: Promise<void>;
  totals: { turns: number; inputTokens: number; outputTokens: number };
}

/** Text of a prompt part; attachments that carry text (pasted text, notes) keep it. */
function promptPartText(part: ProviderContent): string {
  if (part.type === "text") return part.text;
  if ("text" in part && typeof part.text === "string") return part.text;
  return "";
}

export interface CoordinatorProviderOptions {
  /** Replaces the Claude API client, for tests. */
  createLlm?(settings: CoordinatorSettings): LlmClient;
  /** The plugin's batching inbox; without one, the coordinator takes no part in batching. */
  inbox?: InboxRouter;
}

export function createCoordinatorProvider(
  options: CoordinatorProviderOptions = {},
): ProviderRegistration {
  return {
    id: COORDINATOR_PROVIDER_ID,
    label: "Coordinator",
    description: "A persistent project coordinator that opens threads and reports back",
    icon: "icon.svg",
    async status() {
      if (options.createLlm) return { available: true };
      const settings = resolveSettings();
      return settings.apiKey
        ? { available: true }
        : {
            available: false,
            diagnostic:
              "Set ANTHROPIC_API_KEY in the environment the Paseo daemon starts with, then restart the daemon.",
          };
    },
    async connect(request) {
      if (!request.versions.includes(1)) throw new Error("Provider protocol version 1 is required");
      return createConnection(
        negotiateProviderCapabilities(request.capabilities, CAPABILITIES),
        options,
      );
    },
  };
}

function inboxFor(router: InboxRouter, projectKey: string) {
  return {
    touch: () => router.touch({ projectKey, source: "message" }),
    drain: async () => (await router.drain(projectKey)).text,
  };
}

function createConnection(
  capabilities: readonly string[],
  options: CoordinatorProviderOptions,
): ProviderConnection {
  const listeners = new Set<(event: ProviderEvent) => void>();
  const sessions = new Map<string, LiveSession>();
  let closed = false;
  const emit = (event: ProviderEvent) => {
    if (closed) return;
    for (const listener of listeners) listener(event);
  };

  function llmFor(settings: CoordinatorSettings): LlmClient {
    if (options.createLlm) return options.createLlm(settings);
    if (!settings.apiKey) {
      throw new Error("ANTHROPIC_API_KEY is not set for the coordinator");
    }
    return createAnthropicClient({
      apiKey: settings.apiKey,
      baseUrl: settings.baseUrl,
      fallbacks: settings.fallbacks,
    });
  }

  function configState(live: LiveSession): ProviderConfigState {
    return {
      model: live.coordinator.model,
      mode: live.coordinator.mode,
      models: COORDINATOR_MODELS,
      modes: MODES,
      thinkingOptions: [],
    };
  }

  async function openSession(
    input: Extract<ProviderInput, { type: "session.open" }>,
  ): Promise<void> {
    const settings = resolveSettings(input.config.env);
    const handle = readHandle(input.persistence);
    const store = handle
      ? new ProjectStore(settings.home, handle.projectKey)
      : ProjectStore.forCwd(settings.home, input.config.cwd);
    await store.ensure(input.config.cwd);
    const conversationId = handle?.conversationId ?? newConversationId();
    const coordinator = await CoordinatorSession.load({
      conversationId,
      store,
      paseo: createPaseoTools(input.config.mcpServers.paseo),
      llm: llmFor(settings),
      cwd: input.config.cwd,
      model: input.config.model ?? DEFAULT_MODEL,
      mode: toMode(input.config.mode),
      effort: settings.effort,
      maxTranscriptMessages: settings.maxTranscriptMessages,
      contextBudget: settings.contextBudget,
      keepRecentTurns: settings.keepRecentTurns,
      summaryModel: settings.summaryModel,
      memoryMaxChars: settings.memoryMaxChars,
      ...(options.inbox ? { inbox: inboxFor(options.inbox, store.key) } : {}),
    });
    const persistence: ProviderPersistence = {
      version: 1,
      data: { conversationId, projectKey: store.key },
    };
    const live: LiveSession = {
      coordinator,
      config: input.config,
      persistence,
      turn: coordinator.state.messages.length,
      active: null,
      queue: Promise.resolve(),
      totals: { turns: 0, inputTokens: 0, outputTokens: 0 },
    };
    sessions.set(input.sessionId, live);
    emit({
      type: "session.opened",
      requestId: input.requestId,
      sessionId: input.sessionId,
      capabilities,
      restoration: "core",
      persistence,
      title: input.config.title,
      cwd: input.config.cwd,
    });
    emit({ type: "session.config", sessionId: input.sessionId, config: configState(live) });
    emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
  }

  async function runPrompt(
    sessionId: string,
    live: LiveSession,
    input: Extract<ProviderInput, { type: "session.prompt" }>,
  ): Promise<void> {
    const prompt = input.prompt;
    if (prompt.input.type !== "message") {
      emit({
        type: "session.prompt_result",
        sessionId,
        clientMessageId: prompt.clientMessageId,
        result: { type: "failed", error: { message: "The coordinator has no commands" } },
      });
      return;
    }
    const text = prompt.input.content.map(promptPartText).filter(Boolean).join("\n");
    live.turn += 1;
    const turnId = `turn-${Date.now().toString(36)}-${live.turn}`;
    emit({
      type: "timeline.item",
      sessionId,
      item: {
        type: "user_message",
        id: `${turnId}-u`,
        text,
        clientMessageId: prompt.clientMessageId,
      },
    });
    emit({
      type: "session.prompt_result",
      sessionId,
      clientMessageId: prompt.clientMessageId,
      result: { type: "turn", turnId },
    });
    emit({ type: "session.turn", sessionId, turnId, state: "started" });
    const controller = new AbortController();
    live.active = controller;
    let result: Awaited<ReturnType<CoordinatorSession["runTurn"]>>;
    try {
      result = await live.coordinator.runTurn({
        promptText: text,
        turnId,
        signal: controller.signal,
        sink: { item: (item) => emit({ type: "timeline.item", sessionId, item }) },
      });
    } catch (error) {
      result = {
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
        usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0 },
        rounds: 0,
      };
    } finally {
      live.active = null;
    }
    live.totals.turns += 1;
    live.totals.inputTokens += result.usage.inputTokens;
    live.totals.outputTokens += result.usage.outputTokens;
    emit({
      type: "session.usage",
      sessionId,
      turnId,
      usage: {
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
        cachedInputTokens: result.usage.cachedInputTokens,
      },
    });
    if (result.status === "failed") {
      emit({
        type: "session.turn",
        sessionId,
        turnId,
        state: "failed",
        error: { message: result.error ?? "Coordinator turn failed" },
      });
      return;
    }
    if (result.status === "canceled") {
      emit({ type: "session.turn", sessionId, turnId, state: "canceled" });
      return;
    }
    emit({
      type: "session.turn",
      sessionId,
      turnId,
      state: "completed",
      metrics: [
        { label: "Model", value: live.coordinator.model },
        { label: "Rounds", value: String(result.rounds) },
        ...(live.coordinator.state.lastPromptTokens
          ? [{ label: "Context", value: `${live.coordinator.state.lastPromptTokens} tokens` }]
          : []),
        ...(result.compaction && !result.compaction.error
          ? [
              {
                label: "Compacted",
                value: `${result.compaction.removedMessages} older messages into the summary`,
              },
            ]
          : []),
      ],
    });
    if (capabilities.includes("session.metrics")) {
      emit({
        type: "session.metrics",
        sessionId,
        metrics: [
          { label: "Turns", value: String(live.totals.turns) },
          {
            label: "Tokens in / out",
            value: `${live.totals.inputTokens} / ${live.totals.outputTokens}`,
          },
          { label: "Compactions", value: String(live.coordinator.state.compactions) },
        ],
      });
    }
  }

  function requireSession(sessionId: string): LiveSession {
    const live = sessions.get(sessionId);
    if (!live) throw new Error(`Unknown session: ${sessionId}`);
    return live;
  }

  async function dispatch(input: ProviderInput): Promise<void> {
    switch (input.type) {
      case "catalog":
        emit({
          type: "catalog",
          requestId: input.requestId,
          catalog: {
            models: COORDINATOR_MODELS,
            modes: MODES,
            defaultModel: DEFAULT_MODEL,
            defaultMode: DEFAULT_MODE,
          },
        });
        return;
      case "sessions":
        emit({ type: "sessions", requestId: input.requestId, sessions: [] });
        return;
      case "session.open":
        try {
          await openSession(input);
        } catch (error) {
          emit({
            type: "request.failed",
            requestId: input.requestId,
            error: { message: error instanceof Error ? error.message : String(error) },
          });
        }
        return;
      case "session.prompt": {
        const live = requireSession(input.sessionId);
        live.queue = live.queue.then(() => runPrompt(input.sessionId, live, input));
        return;
      }
      case "session.configure": {
        const live = requireSession(input.sessionId);
        if (input.changes.model !== undefined) {
          live.coordinator.model = input.changes.model ?? DEFAULT_MODEL;
        }
        if (input.changes.mode !== undefined) {
          live.coordinator.mode = toMode(input.changes.mode ?? undefined);
        }
        emit({ type: "session.config", sessionId: input.sessionId, config: configState(live) });
        emit({ type: "request.completed", requestId: input.requestId });
        return;
      }
      case "session.interrupt":
        sessions.get(input.sessionId)?.active?.abort();
        emit({ type: "request.completed", requestId: input.requestId });
        return;
      case "session.close":
        sessions.get(input.sessionId)?.active?.abort();
        sessions.delete(input.sessionId);
        emit({ type: "session.closed", sessionId: input.sessionId });
        emit({ type: "request.completed", requestId: input.requestId });
        return;
      default:
        if ("requestId" in input) emit({ type: "request.completed", requestId: input.requestId });
    }
  }

  return {
    version: 1,
    capabilities,
    async send(input) {
      if (closed) throw new Error("Provider connection is closed");
      if (input.type === "session.open" && sessions.has(input.sessionId)) {
        throw new Error(`Session already exists: ${input.sessionId}`);
      }
      if ("sessionId" in input && input.type !== "session.open" && !sessions.has(input.sessionId)) {
        throw new Error(`Unknown session: ${input.sessionId}`);
      }
      requireProviderCapabilities(capabilities, input);
      queueMicrotask(() => {
        if (!closed) void dispatch(input);
      });
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const live of sessions.values()) live.active?.abort();
      sessions.clear();
      listeners.clear();
    },
  };
}
