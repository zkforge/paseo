import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { ToolDefinition } from "./llm.js";
import type { PaseoTools } from "./paseo-mcp.js";
import type { ProjectStore, ThreadRecord } from "./project-store.js";
import { renderThreadBrief, type CitedMessage } from "./prompts.js";
import { loadBoard, renderBoard } from "./thread-board.js";

export const THREAD_LABELS = {
  project: "coord.project",
  thread: "coord.thread",
  role: "coord.role",
} as const;

export type CoordinatorMode = "orchestrate" | "autonomous";

/** What a tool call can reach. One per coordinator session. */
export interface ToolContext {
  store: ProjectStore;
  paseo: PaseoTools | null;
  cwd: string;
  mode: CoordinatorMode;
  /** The user's messages by the id the model sees (u1, u2, …), for verbatim citation. */
  userMessages: ReadonlyMap<string, string>;
  /**
   * Looks up a citation id `userMessages` does not hold. A coordinator on an existing agent has no
   * u-ids; it cites "latest", which this reads from its own timeline.
   */
  resolveCitation?: (id: string) => Promise<string | undefined>;
  /** The highest child mode rank Paseo allows this coordinator, when lower than its mode's cap. */
  modeCeiling?: number;
}

export interface ToolOutcome {
  /** What goes back to the model. */
  content: string;
  isError?: boolean;
  /** One line for the timeline row. */
  summary: string;
}

interface CoordinatorTool<Schema extends z.ZodType> {
  name: string;
  description: string;
  input: Schema;
  run(input: z.output<Schema>, context: ToolContext): Promise<ToolOutcome>;
}

/** A tool with its input type erased, so tools of different shapes share one registry. */
export interface RegisteredTool {
  name: string;
  description: string;
  input: z.ZodType;
  run(input: unknown, context: ToolContext): Promise<ToolOutcome>;
}

function defineTool<Schema extends z.ZodType>(tool: CoordinatorTool<Schema>): RegisteredTool {
  return {
    name: tool.name,
    description: tool.description,
    input: tool.input,
    // `runCoordinatorTool` parses with `tool.input` before calling, so the input has this type.
    run: (input, context) => tool.run(input as z.output<Schema>, context),
  };
}

function requirePaseo(context: ToolContext): PaseoTools {
  if (!context.paseo) {
    throw new Error(
      "Paseo tools are unavailable: the daemon did not give this session its MCP server",
    );
  }
  return context.paseo;
}

function newThreadId(): string {
  return `t${Date.now().toString(36).slice(-4)}${randomBytes(2).toString("hex")}`;
}

async function citeMessages(
  ids: readonly string[] | undefined,
  context: ToolContext,
): Promise<CitedMessage[]> {
  const cited: CitedMessage[] = [];
  for (const id of ids ?? []) {
    const text = context.userMessages.get(id) ?? (await context.resolveCitation?.(id));
    if (text === undefined) throw new Error(`Unknown user message id: ${id}`);
    cited.push({ id, text });
  }
  return cited;
}

export const MODE_RANK: Record<string, number> = {
  planning: 1,
  safe: 2,
  moderate: 3,
  dangerous: 4,
};

interface ProviderModeSummary {
  id: string;
  colorTier?: string;
  isUnattended?: boolean;
}

/**
 * Paseo lets an agent create children only within its own mode ceiling. The coordinator's
 * "orchestrate" mode is moderate, so it picks the most capable child mode up to moderate;
 * "autonomous" is unattended and may pick any attended mode.
 */
export function pickChildMode(
  modes: readonly ProviderModeSummary[],
  coordinatorMode: CoordinatorMode,
  limit?: number,
): string | undefined {
  const cap = coordinatorMode === "autonomous" ? MODE_RANK.dangerous! : MODE_RANK.moderate!;
  const ceiling = limit === undefined ? cap : Math.min(cap, limit);
  const candidates = modes
    .filter((mode) => mode.isUnattended !== true)
    .map((mode) => ({ id: mode.id, rank: MODE_RANK[mode.colorTier ?? ""] ?? 0 }))
    .filter((mode) => mode.rank > 0 && mode.rank <= ceiling)
    .sort((a, b) => b.rank - a.rank);
  return candidates[0]?.id;
}

async function resolveProviderModel(paseo: PaseoTools, provider: string): Promise<string> {
  if (provider.includes("/")) return provider;
  const listed = (await paseo.call("list_models", { provider })) as {
    models?: Array<{ id: string; isDefault?: boolean }>;
  };
  const models = listed.models ?? [];
  const model = models.find((candidate) => candidate.isDefault) ?? models[0];
  if (!model) throw new Error(`Provider ${provider} lists no models`);
  return `${provider}/${model.id}`;
}

async function resolveMode(
  paseo: PaseoTools,
  provider: string,
  context: ToolContext,
): Promise<string | undefined> {
  const inspected = (await paseo.call("inspect_provider", { provider, cwd: context.cwd })) as {
    modes?: ProviderModeSummary[] | null;
  };
  return pickChildMode(inspected.modes ?? [], context.mode, context.modeCeiling);
}

const createThread = defineTool({
  name: "create_thread",
  description:
    "Open a thread: a separate agent that works on one goal in parallel. You are notified when it finishes, errors or needs permission. Returns the thread id.",
  input: z.object({
    title: z.string().min(1).max(60).describe("Short title, <= 60 characters."),
    goal: z
      .string()
      .min(1)
      .describe("What the thread must achieve and what to report back. Self-contained."),
    provider: z
      .string()
      .min(1)
      .describe(
        'Agent provider, optionally with a model: "claude", "codex", "claude/opus", "codex/gpt-5.4".',
      ),
    mode: z
      .string()
      .optional()
      .describe("Provider mode id. Omit to use the most capable mode the coordinator may grant."),
    isolation: z
      .enum(["shared", "local", "worktree"])
      .optional()
      .describe(
        "shared (default): work in the coordinator's workspace. local: its own workspace on the same directory. worktree: its own git worktree and branch, for code changes that must not collide.",
      ),
    cite_message_ids: z
      .array(z.string())
      .optional()
      .describe("Ids of the user's messages (u1, u2, …) to copy verbatim into the brief."),
  }),
  async run(input, context) {
    const paseo = requirePaseo(context);
    const threadId = newThreadId();
    const cited = await citeMessages(input.cite_message_ids, context);
    const providerModel = await resolveProviderModel(paseo, input.provider);
    const providerId = providerModel.split("/")[0]!;
    const modeId = input.mode ?? (await resolveMode(paseo, providerId, context));

    let workspaceId: string | undefined;
    const isolation = input.isolation ?? "shared";
    if (isolation !== "shared") {
      const workspace = (await paseo.call("create_workspace", {
        isolation,
        path: context.cwd,
        title: input.title,
      })) as { workspaceId: string };
      workspaceId = workspace.workspaceId;
    }

    const brief = renderThreadBrief({
      threadId,
      goal: input.goal,
      cited,
      rules: await context.store.readInstructions(),
      memory: await context.store.readMemory(),
    });
    const created = (await paseo.call("create_agent", {
      title: input.title,
      provider: providerModel,
      initialPrompt: brief,
      labels: {
        [THREAD_LABELS.project]: context.store.key,
        [THREAD_LABELS.thread]: threadId,
        [THREAD_LABELS.role]: "thread",
      },
      ...(modeId ? { settings: { modeId } } : {}),
      ...(workspaceId ? { workspaceId } : {}),
    })) as { agentId: string; workspaceId?: string };

    const now = new Date().toISOString();
    const record: ThreadRecord = {
      id: threadId,
      title: input.title,
      goal: input.goal,
      agentId: created.agentId,
      provider: providerModel,
      createdAt: now,
      updatedAt: now,
      ...((workspaceId ?? created.workspaceId)
        ? { workspaceId: workspaceId ?? created.workspaceId }
        : {}),
    };
    await context.store.putThread(record);
    return {
      content: JSON.stringify({
        threadId,
        agentId: created.agentId,
        provider: providerModel,
        mode: modeId ?? null,
        note: "Opened. You will be notified when it finishes; do not poll.",
      }),
      summary: `Opened ${threadId} · ${input.title} (${providerModel})`,
    };
  },
});

async function requireThread(context: ToolContext, threadId: string): Promise<ThreadRecord> {
  const record = await context.store.getThread(threadId);
  if (!record) throw new Error(`Unknown thread: ${threadId}`);
  return record;
}

const sendToThread = defineTool({
  name: "send_to_thread",
  description:
    "Send a follow-up to a thread. Cite the user's messages instead of paraphrasing them. Default behavior queue waits for the thread's current turn to end.",
  input: z.object({
    thread_id: z.string(),
    note: z.string().min(1).describe("Your message to the thread."),
    cite_message_ids: z.array(z.string()).optional(),
    behavior: z.enum(["queue", "steer", "interrupt"]).optional(),
  }),
  async run(input, context) {
    const paseo = requirePaseo(context);
    const record = await requireThread(context, input.thread_id);
    const cited = await citeMessages(input.cite_message_ids, context);
    const prompt = [
      ...cited.map(
        (message) => `<cited author="user" id="${message.id}">\n${message.text}\n</cited>`,
      ),
      input.note,
    ].join("\n\n");
    await paseo.call("send_agent_prompt", {
      agentId: record.agentId,
      prompt,
      activeTurnBehavior: input.behavior ?? "queue",
    });
    await context.store.updateThread(record.id, (current) => {
      const { reported: _reported, lastEvent: _lastEvent, ...rest } = current;
      return { ...rest, resolvedAt: undefined };
    });
    return { content: "Sent.", summary: `Sent to ${record.id}` };
  },
});

const listThreads = defineTool({
  name: "list_threads",
  description: "List this project's threads with their live status.",
  input: z.object({}),
  async run(_input, context) {
    const rows = await loadBoard(context.store, context.paseo);
    return { content: renderBoard(rows), summary: `${rows.length} thread(s)` };
  },
});

const inspectThread = defineTool({
  name: "inspect_thread",
  description: "Read a thread's goal, reported status and recent activity.",
  input: z.object({
    thread_id: z.string(),
    limit: z
      .number()
      .int()
      .min(1)
      .max(50)
      .optional()
      .describe("Recent activity entries, default 15."),
  }),
  async run(input, context) {
    const record = await requireThread(context, input.thread_id);
    let activity = "(activity unavailable)";
    if (context.paseo) {
      const result = (await context.paseo.call("get_agent_activity", {
        agentId: record.agentId,
        limit: input.limit ?? 15,
      })) as { content?: string };
      activity = result.content ?? activity;
    }
    return {
      content: JSON.stringify({ record, activity }),
      summary: `Inspected ${record.id}`,
    };
  },
});

const resolveThread = defineTool({
  name: "resolve_thread",
  description:
    "Mark a thread resolved once the user accepted its result. It leaves the board; its agent is not archived.",
  input: z.object({ thread_id: z.string() }),
  async run(input, context) {
    const record = await requireThread(context, input.thread_id);
    await context.store.updateThread(record.id, (current) => ({
      ...current,
      resolvedAt: new Date().toISOString(),
    }));
    return { content: "Resolved.", summary: `Resolved ${record.id}` };
  },
});

const readMemory = defineTool({
  name: "read_memory",
  description: "Read the project's shared memory and its hash. Threads share the same memory.",
  input: z.object({}),
  async run(_input, context) {
    const memory = await context.store.readMemory();
    return { content: JSON.stringify(memory), summary: `Read memory (${memory.hash})` };
  },
});

const updateMemory = defineTool({
  name: "update_memory",
  description:
    "Replace the project's shared memory. base_hash must be the hash you last read; if someone wrote since, the write is refused with the current content so you can merge and retry.",
  input: z.object({
    content: z.string().describe("The whole new memory.md, in Markdown."),
    base_hash: z.string(),
  }),
  async run(input, context) {
    const result = await context.store.writeMemory(input.content, input.base_hash);
    if (!result.ok) {
      return {
        content: JSON.stringify({
          refused: "memory changed since you read it",
          current: result.current,
        }),
        isError: true,
        summary: "Memory write refused (stale hash)",
      };
    }
    return {
      content: JSON.stringify({ hash: result.hash }),
      summary: `Memory updated (${result.hash})`,
    };
  },
});

const updateRules = defineTool({
  name: "update_project_rules",
  description:
    "Replace the project's standing rules (instructions.md). Only when the user asks to change a rule.",
  input: z.object({ content: z.string() }),
  async run(input, context) {
    await context.store.writeInstructions(input.content);
    return { content: "Saved.", summary: "Project rules updated" };
  },
});

export const COORDINATOR_TOOLS: readonly RegisteredTool[] = [
  createThread,
  sendToThread,
  listThreads,
  inspectThread,
  resolveThread,
  readMemory,
  updateMemory,
  updateRules,
];

function toInputSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _ignored, ...json } = z.toJSONSchema(schema) as Record<string, unknown>;
  return json;
}

export const COORDINATOR_TOOL_DEFINITIONS: ToolDefinition[] = COORDINATOR_TOOLS.map((tool) => ({
  name: tool.name,
  description: tool.description,
  input_schema: toInputSchema(tool.input),
}));

export async function runCoordinatorTool(
  name: string,
  rawInput: unknown,
  context: ToolContext,
): Promise<ToolOutcome> {
  const tool = COORDINATOR_TOOLS.find((candidate) => candidate.name === name);
  if (!tool)
    return { content: `Unknown tool: ${name}`, isError: true, summary: `Unknown tool ${name}` };
  const parsed = tool.input.safeParse(rawInput ?? {});
  if (!parsed.success) {
    return {
      content: `Invalid input: ${parsed.error.message}`,
      isError: true,
      summary: `${name}: invalid input`,
    };
  }
  try {
    return await tool.run(parsed.data, context);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { content: message, isError: true, summary: `${name} failed: ${message.slice(0, 120)}` };
  }
}
