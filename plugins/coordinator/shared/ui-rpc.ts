import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * RPCs the coordinator's screens call. The daemon side lives in `server/ui-handlers.ts`; it reads
 * the same project files the coordinator and its threads write, so the UI and the model always see
 * one board.
 */

export const threadStatusSchema = z.enum(["working", "waiting_on_you", "idle", "resolved"]);
export type ThreadStatus = z.infer<typeof threadStatusSchema>;

const coordinatorSchema = z.object({
  agentId: z.string(),
  provider: z.string(),
  title: z.string().nullable(),
  status: z.string(),
  /** Whether it runs on the plugin's own Claude API loop or on an existing agent. */
  kind: z.enum(["api", "hosted"]),
});
export type CoordinatorSummary = z.infer<typeof coordinatorSchema>;

const countsSchema = z.object({
  working: z.number(),
  waiting_on_you: z.number(),
  idle: z.number(),
  resolved: z.number(),
});
export type ThreadCounts = z.infer<typeof countsSchema>;

const projectSchema = z.object({
  key: z.string(),
  name: z.string(),
  cwd: z.string().nullable(),
  coordinators: z.array(coordinatorSchema),
  counts: countsSchema,
  /** ISO time of the newest thread or coordinator activity, for ordering. */
  lastActivityAt: z.string().nullable(),
});
export type ProjectSummary = z.infer<typeof projectSchema>;

export const listProjects = defineRpc({
  name: "coordinator.projects.list",
  input: z.object({}),
  output: z.object({ projects: z.array(projectSchema) }),
});

const threadRowSchema = z.object({
  id: z.string(),
  title: z.string(),
  goal: z.string(),
  agentId: z.string(),
  workspaceId: z.string().nullable(),
  provider: z.string(),
  status: threadStatusSchema,
  /** Why the row has its status, in a few words. */
  reason: z.string(),
  /** The latest thing the thread said about itself, one paragraph at most. */
  summary: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** The thread's open decision card, if any. */
  decisionId: z.string().nullable(),
});
export type ThreadRow = z.infer<typeof threadRowSchema>;

export const getBoard = defineRpc({
  name: "coordinator.board.get",
  input: z.object({ project: z.string() }),
  output: z.object({ threads: z.array(threadRowSchema) }),
});

export const setThreadResolved = defineRpc({
  name: "coordinator.thread.set-resolved",
  input: z.object({ project: z.string(), threadId: z.string(), resolved: z.boolean() }),
  output: z.object({ ok: z.boolean() }),
});

const contextStatsSchema = z.object({
  /** Prompt tokens of the coordinator's latest model request. */
  lastPromptTokens: z.number().nullable(),
  /** Mean prompt tokens over the latest 20 requests. */
  recentAveragePromptTokens: z.number().nullable(),
  turns: z.number(),
  compactions: z.number(),
  handoffs: z.number(),
  lastCompactedAt: z.string().nullable(),
});
export type ContextStats = z.infer<typeof contextStatsSchema>;

export const getContext = defineRpc({
  name: "coordinator.context.get",
  input: z.object({ project: z.string() }),
  output: z.object({
    cwd: z.string().nullable(),
    dir: z.string(),
    instructions: z.string(),
    memory: z.string(),
    memoryHash: z.string(),
    /** The rolling summary of the coordinator's older turns (summary.md). */
    summary: z.string(),
    summaryHash: z.string(),
    stats: contextStatsSchema,
  }),
});

export const saveSummary = defineRpc({
  name: "coordinator.context.save-summary",
  input: z.object({ project: z.string(), content: z.string(), baseHash: z.string() }),
  output: z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), hash: z.string() }),
    z.object({ ok: z.literal(false), content: z.string(), hash: z.string() }),
  ]),
});

export const saveInstructions = defineRpc({
  name: "coordinator.context.save-instructions",
  input: z.object({ project: z.string(), content: z.string() }),
  output: z.object({ ok: z.boolean() }),
});

export const saveMemory = defineRpc({
  name: "coordinator.context.save-memory",
  input: z.object({ project: z.string(), content: z.string(), baseHash: z.string() }),
  output: z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), hash: z.string() }),
    z.object({ ok: z.literal(false), content: z.string(), hash: z.string() }),
  ]),
});

export const createCoordinator = defineRpc({
  name: "coordinator.create",
  input: z.object({
    cwd: z.string().min(1),
    /** "coordinator" runs the plugin's Claude API loop; any other provider becomes a hosted one. */
    provider: z.string().min(1),
  }),
  output: z.object({ agentId: z.string(), project: z.string() }),
});

/**
 * Files under a project's directory, or under one thread's working directory when `threadId` is
 * set (a thread in a worktree sees its own checkout). Paths are relative to that root, with `/`.
 */
const fileScopeSchema = z.object({
  project: z.string(),
  threadId: z.string().optional(),
});
export type FileScope = z.infer<typeof fileScopeSchema>;

const fileEntrySchema = z.object({
  name: z.string(),
  path: z.string(),
  kind: z.enum(["dir", "file"]),
  size: z.number().optional(),
});
export type FileEntry = z.infer<typeof fileEntrySchema>;

export const listFiles = defineRpc({
  name: "coordinator.files.list",
  input: fileScopeSchema.extend({ path: z.string() }),
  output: z.object({
    root: z.string(),
    entries: z.array(fileEntrySchema),
    truncated: z.boolean(),
  }),
});

export const readFile = defineRpc({
  name: "coordinator.files.read",
  input: fileScopeSchema.extend({ path: z.string(), view: z.enum(["content", "diff"]) }),
  output: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("text"), text: z.string(), truncated: z.boolean() }),
    z.object({ kind: z.literal("binary"), size: z.number() }),
    z.object({ kind: z.literal("missing") }),
  ]),
});

const changeSchema = z.object({
  path: z.string(),
  /** Two-letter `git status --porcelain` code, such as " M", "A ", "??". */
  code: z.string(),
});
export type FileChange = z.infer<typeof changeSchema>;

export const listChanges = defineRpc({
  name: "coordinator.files.changes",
  input: fileScopeSchema,
  output: z.discriminatedUnion("git", [
    z.object({ git: z.literal(true), changes: z.array(changeSchema) }),
    z.object({ git: z.literal(false) }),
  ]),
});

/** The project page is open and visible: the user is here (see server/inbox.ts). */
export const presencePing = defineRpc({
  name: "coordinator.presence.ping",
  input: z.object({ project: z.string() }),
  output: z.object({ away: z.boolean(), held: z.number() }),
});

const decisionSchema = z.object({
  id: z.string(),
  threadId: z.string(),
  threadTitle: z.string(),
  question: z.string(),
  options: z.array(z.object({ label: z.string(), consequence: z.string() })),
  recommended: z.number(),
  reason: z.string().nullable(),
  status: z.enum(["open", "answered", "withdrawn"]),
  answer: z
    .object({ choice: z.number(), by: z.enum(["user", "coordinator"]), at: z.string() })
    .nullable(),
});
export type DecisionCard = z.infer<typeof decisionSchema>;

export const getDecision = defineRpc({
  name: "coordinator.decision.get",
  input: z.object({ project: z.string(), id: z.string() }),
  output: z.object({ decision: decisionSchema.nullable() }),
});

export const answerDecision = defineRpc({
  name: "coordinator.decision.answer",
  input: z.object({ project: z.string(), id: z.string(), choice: z.number().int().min(0) }),
  output: z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), decision: decisionSchema }),
    z.object({ ok: z.literal(false), reason: z.string(), decision: decisionSchema.nullable() }),
  ]),
});

/** What a show_decision tool call carries, so the client can draw the card. */
export const DECISION_CARD_TOKEN = /decision-card:([a-zA-Z0-9_-]+)\/(d[a-z0-9]+)/;
