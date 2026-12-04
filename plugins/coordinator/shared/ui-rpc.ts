import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * RPCs the coordinator's screens call. The daemon side lives in `server/ui-handlers.ts`; it reads
 * the same project files the coordinator and its threads write, so the UI and the model always see
 * one board.
 */

export const threadStatusSchema = z.enum([
  "working",
  "waiting_on_you",
  "ready_for_review",
  "resolved",
]);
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
  ready_for_review: z.number(),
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

export const getContext = defineRpc({
  name: "coordinator.context.get",
  input: z.object({ project: z.string() }),
  output: z.object({
    cwd: z.string().nullable(),
    dir: z.string(),
    instructions: z.string(),
    memory: z.string(),
    memoryHash: z.string(),
  }),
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
