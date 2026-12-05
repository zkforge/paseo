import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import type {
  ContextStats,
  CoordinatorSummary,
  DecisionCard,
  FileScope,
  ProjectSummary,
  ThreadCounts,
  ThreadRow,
} from "../shared/ui-rpc.js";
import { firstParagraph } from "../shared/text.js";
import { answerDecision, getDecision, listDecisions, type DecisionRecord } from "./decisions.js";
import { diffFile, listChanges, listDirectory, readPreview } from "./files.js";
import { isAway, type InboxRouter } from "./inbox.js";
import { THREAD_LABELS } from "./coordinator-tools.js";
import { COORDINATOR_ROLE, hostedCoordinatorFor } from "./hosted-coordinator.js";
import { ProjectStore, projectKeyFor, type MetricRecord } from "./project-store.js";
import { inboxSettings, resolveSettings } from "./settings.js";
import { deriveThreadStatus, type LiveAgentState } from "./thread-board.js";

/**
 * Daemon side of the coordinator's screens: the project list with its counts, one project's
 * board, the project's rules and memory, and creating a coordinator. Status comes from the same
 * `deriveThreadStatus` the coordinator's own `list_threads` uses.
 */

type PaseoApi = PluginHandlerContext["paseo"];
type AgentSnapshot = Awaited<ReturnType<PaseoApi["agents"]["list"]>>["entries"][number]["agent"];

const API_PROVIDER = "coordinator";

function home(): string {
  return resolveSettings().home;
}

async function listAgents(
  paseo: PaseoApi,
  labels?: Record<string, string>,
): Promise<AgentSnapshot[]> {
  const agents: AgentSnapshot[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 10; page += 1) {
    const result = await paseo.agents.list({
      ...(labels ? { filter: { labels } } : {}),
      page: { limit: 200, ...(cursor ? { cursor } : {}) },
    });
    agents.push(...result.entries.map((entry) => entry.agent));
    if (!result.pageInfo.hasMore || !result.pageInfo.nextCursor) break;
    cursor = result.pageInfo.nextCursor;
  }
  return agents.filter((agent) => !agent.archivedAt);
}

function liveState(agent: AgentSnapshot | undefined): LiveAgentState | null {
  if (!agent) return null;
  return {
    status: agent.status,
    pendingPermissions: agent.pendingPermissions.length,
    ...(agent.lastError ? { lastError: agent.lastError } : {}),
  };
}

/** The project a coordinator agent belongs to, or null when the agent is not a coordinator. */
function coordinatorProject(agent: AgentSnapshot, homeDir: string): string | null {
  if (agent.provider === API_PROVIDER || agent.provider.startsWith(`${API_PROVIDER}/`)) {
    return agent.labels[THREAD_LABELS.project] ?? projectKeyFor(agent.cwd);
  }
  const hosted = hostedCoordinatorFor({
    provider: agent.provider,
    cwd: agent.cwd,
    home: homeDir,
    labels: agent.labels,
  });
  return hosted?.projectKey ?? null;
}

function summarize(agent: AgentSnapshot): CoordinatorSummary {
  return {
    agentId: agent.id,
    provider: agent.provider,
    title: agent.title,
    status: agent.status,
    kind: agent.provider.split("/")[0] === API_PROVIDER ? "api" : "hosted",
  };
}

async function readProjectFile(dir: string): Promise<{ cwd?: string; name?: string } | null> {
  try {
    return JSON.parse(await readFile(path.join(dir, "project.json"), "utf8")) as {
      cwd?: string;
      name?: string;
    };
  } catch {
    return null;
  }
}

async function boardRows(paseo: PaseoApi, store: ProjectStore): Promise<ThreadRow[]> {
  const [records, agents, decisions] = await Promise.all([
    store.listThreads(),
    listAgents(paseo, { [THREAD_LABELS.project]: store.key }).catch(() => []),
    listDecisions(store, { status: "open" }).catch(() => []),
  ]);
  const byId = new Map(agents.map((agent) => [agent.id, agent]));
  const openByThread = new Map(decisions.map((decision) => [decision.threadId, decision]));
  return records.map((record) => {
    const agent = byId.get(record.agentId);
    const decision = openByThread.get(record.id);
    const { status, reason } = deriveThreadStatus(
      record,
      record.resolvedAt ? null : liveState(agent),
      decision,
    );
    const latest = [record.reported?.at, record.lastEvent?.at, agent?.updatedAt, record.updatedAt]
      .filter((value): value is string => Boolean(value))
      .sort()
      .at(-1)!;
    return {
      id: record.id,
      title: record.title,
      goal: record.goal,
      agentId: record.agentId,
      workspaceId: record.workspaceId ?? agent?.workspaceId ?? null,
      provider: record.provider,
      status,
      reason,
      summary: firstParagraph(record.reported?.summary ?? record.lastEvent?.text),
      createdAt: record.createdAt,
      updatedAt: latest,
      decisionId: decision?.id ?? null,
    };
  });
}

function countRows(rows: ThreadRow[]): ThreadCounts {
  const counts: ThreadCounts = { working: 0, waiting_on_you: 0, idle: 0, resolved: 0 };
  for (const row of rows) counts[row.status] += 1;
  return counts;
}

export async function handleListProjects(
  _input: unknown,
  { paseo }: PluginHandlerContext,
): Promise<{ projects: ProjectSummary[] }> {
  const homeDir = home();
  const coordinators = new Map<string, AgentSnapshot[]>();
  for (const agent of await listAgents(paseo)) {
    const key = coordinatorProject(agent, homeDir);
    if (!key) continue;
    coordinators.set(key, [...(coordinators.get(key) ?? []), agent]);
  }
  // A coordinator that handed off to a fresh agent stays as history but is no longer listed.
  for (const [key, agents] of coordinators) {
    const { successors } = await new ProjectStore(homeDir, key).readHandoffs().catch(() => ({
      successors: {} as Record<string, string>,
    }));
    coordinators.set(
      key,
      agents.filter((agent) => !successors[agent.id]),
    );
  }

  let keys: string[] = [];
  try {
    keys = await readdir(path.join(homeDir, "projects"));
  } catch {
    keys = [];
  }
  const allKeys = [...new Set([...keys, ...coordinators.keys()])];

  const projects = await Promise.all(
    allKeys.map(async (key): Promise<ProjectSummary | null> => {
      const store = new ProjectStore(homeDir, key);
      const file = await readProjectFile(store.dir);
      const agents = coordinators.get(key) ?? [];
      const rows = await boardRows(paseo, store);
      // A project with no coordinator left and no thread is leftover state; keep it off the list.
      if (agents.length === 0 && rows.length === 0) return null;
      const cwd = file?.cwd ?? agents[0]?.cwd ?? null;
      const name =
        file?.name ??
        (cwd ? path.basename(cwd) : null) ??
        agents[0]?.labels[THREAD_LABELS.project] ??
        key;
      const activity = [
        ...agents.map((agent) => agent.updatedAt),
        ...rows.map((row) => row.updatedAt),
      ]
        .sort()
        .at(-1);
      return {
        key,
        name,
        cwd,
        coordinators: agents
          .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))
          .map(summarize),
        counts: countRows(rows),
        lastActivityAt: activity ?? null,
      };
    }),
  );
  return {
    projects: projects
      .filter((project): project is ProjectSummary => project !== null)
      .sort((a, b) => (b.lastActivityAt ?? "").localeCompare(a.lastActivityAt ?? "")),
  };
}

export async function handleGetBoard(
  input: { project: string },
  { paseo }: PluginHandlerContext,
): Promise<{ threads: ThreadRow[] }> {
  return { threads: await boardRows(paseo, new ProjectStore(home(), input.project)) };
}

export async function handleSetThreadResolved(input: {
  project: string;
  threadId: string;
  resolved: boolean;
}): Promise<{ ok: boolean }> {
  const store = new ProjectStore(home(), input.project);
  const updated = await store.updateThread(input.threadId, (record) => {
    if (input.resolved) return { ...record, resolvedAt: new Date().toISOString() };
    const { resolvedAt: _resolvedAt, ...rest } = record;
    return rest;
  });
  return { ok: updated !== null };
}

export function contextStats(metrics: readonly MetricRecord[]): ContextStats {
  const turns = metrics.filter((metric) => metric.kind === "turn");
  const recent = turns.slice(-20);
  const compactions = metrics.filter((metric) => metric.kind === "compaction");
  return {
    lastPromptTokens: turns.at(-1)?.promptTokens ?? null,
    recentAveragePromptTokens: recent.length
      ? Math.round(recent.reduce((total, metric) => total + metric.promptTokens, 0) / recent.length)
      : null,
    turns: turns.length,
    compactions: compactions.length,
    handoffs: metrics.filter((metric) => metric.kind === "handoff").length,
    lastCompactedAt: metrics.findLast((metric) => metric.kind !== "turn")?.at ?? null,
  };
}

export async function handleGetContext(input: { project: string }) {
  const store = new ProjectStore(home(), input.project);
  const [file, instructions, memory, summary, metrics] = await Promise.all([
    readProjectFile(store.dir),
    store.readInstructions(),
    store.readMemory(),
    store.readSummary(),
    store.readMetrics(),
  ]);
  return {
    cwd: file?.cwd ?? null,
    dir: store.dir,
    instructions,
    memory: memory.content,
    memoryHash: memory.hash,
    summary: summary.content,
    summaryHash: summary.hash,
    stats: contextStats(metrics),
  };
}

export async function handleSaveSummary(input: {
  project: string;
  content: string;
  baseHash: string;
}) {
  const result = await new ProjectStore(home(), input.project).writeSummary(
    input.content,
    input.baseHash,
  );
  return result.ok
    ? { ok: true as const, hash: result.hash }
    : { ok: false as const, content: result.current.content, hash: result.current.hash };
}

export async function handleSaveInstructions(input: { project: string; content: string }) {
  await new ProjectStore(home(), input.project).writeInstructions(input.content);
  return { ok: true };
}

export async function handleSaveMemory(input: {
  project: string;
  content: string;
  baseHash: string;
}) {
  const result = await new ProjectStore(home(), input.project).writeMemory(
    input.content,
    input.baseHash,
  );
  return result.ok
    ? { ok: true as const, hash: result.hash }
    : { ok: false as const, content: result.current.content, hash: result.current.hash };
}

/** Paseo creates agents from "provider/model"; a bare provider gets its default model. */
async function withDefaultModel(paseo: PaseoApi, provider: string, cwd: string): Promise<string> {
  if (provider.includes("/")) return provider;
  const listed = await paseo.providers.listModels(provider, { cwd });
  if (listed.error) throw new Error(listed.error);
  const models = listed.models ?? [];
  const model = models.find((candidate) => candidate.isDefault) ?? models[0];
  if (!model) throw new Error(`Provider ${provider} lists no models`);
  return `${provider}/${model.id}`;
}

export async function handleCreateCoordinator(
  input: { cwd: string; provider: string },
  { paseo }: PluginHandlerContext,
) {
  const store = ProjectStore.forCwd(home(), input.cwd);
  await store.ensure(input.cwd);
  const api = input.provider.split("/")[0] === API_PROVIDER;
  const handle = await paseo.agents.create({
    cwd: input.cwd,
    config: { provider: await withDefaultModel(paseo, input.provider, input.cwd) },
    title: "总管",
    labels: api ? {} : { [THREAD_LABELS.role]: COORDINATOR_ROLE },
  });
  return { agentId: handle.id, project: store.key };
}

/** The directory a Files request reads: the thread's working directory, or the project's. */
async function fileRoot(paseo: PaseoApi, scope: FileScope): Promise<string> {
  const store = new ProjectStore(home(), scope.project);
  if (scope.threadId) {
    const record = (await store.listThreads()).find((item) => item.id === scope.threadId);
    if (!record) throw new Error(`Unknown thread ${scope.threadId}`);
    const agent = (await paseo.agents.ref(record.agentId).refresh())?.agent;
    if (agent?.cwd) return agent.cwd;
  }
  const cwd = (await readProjectFile(store.dir))?.cwd;
  if (!cwd) throw new Error(`Project ${scope.project} has no directory`);
  return cwd;
}

export async function handleListFiles(
  input: FileScope & { path: string },
  { paseo }: PluginHandlerContext,
) {
  const root = await fileRoot(paseo, input);
  return { root, ...(await listDirectory(root, input.path)) };
}

export async function handleReadFile(
  input: FileScope & { path: string; view: "content" | "diff" },
  { paseo }: PluginHandlerContext,
) {
  const root = await fileRoot(paseo, input);
  return input.view === "diff" ? diffFile(root, input.path) : readPreview(root, input.path);
}

export async function handleListChanges(input: FileScope, { paseo }: PluginHandlerContext) {
  const changes = await listChanges(await fileRoot(paseo, input));
  return changes ? { git: true as const, changes } : { git: false as const };
}

// Presence and decision cards -------------------------------------------------------------------

export async function handlePresencePing(
  router: InboxRouter,
  input: { project: string },
  { paseo }: PluginHandlerContext,
) {
  await router.touch({ projectKey: input.project, source: "page", paseo });
  const inbox = await router.read(router.store(input.project));
  return {
    away: isAway(inbox.lastActiveAt, Date.now(), inboxSettings(resolveSettings())),
    held: inbox.held.length,
  };
}

async function toCard(store: ProjectStore, decision: DecisionRecord): Promise<DecisionCard> {
  const thread = await store.getThread(decision.threadId).catch(() => null);
  return {
    id: decision.id,
    threadId: decision.threadId,
    threadTitle: thread?.title ?? decision.threadId,
    question: decision.question,
    options: decision.options,
    recommended: decision.recommended,
    reason: decision.reason ?? null,
    status: decision.status,
    answer: decision.answer ?? null,
  };
}

export async function handleGetDecision(input: { project: string; id: string }) {
  const store = new ProjectStore(home(), input.project);
  const decision = await getDecision(store, input.id).catch(() => null);
  return { decision: decision ? await toCard(store, decision) : null };
}

/**
 * The user clicked an option. Their choice goes to the thread as the user's own message (no
 * sender agent), because it is: the click came from the person in the app.
 */
export async function handleAnswerDecision(
  router: InboxRouter,
  input: { project: string; id: string; choice: number },
  { paseo }: PluginHandlerContext,
) {
  const store = new ProjectStore(home(), input.project);
  const result = await answerDecision(store, { id: input.id, choice: input.choice, by: "user" });
  if (!result.ok) {
    return {
      ok: false as const,
      reason: result.reason,
      decision: result.decision ? await toCard(store, result.decision) : null,
    };
  }
  await paseo.agents
    .ref(result.decision.threadAgentId)
    .send(result.message, { activeTurnBehavior: "queue" });
  await store.updateThread(result.decision.threadId, (record) => {
    const { reported: _reported, lastEvent: _lastEvent, ...rest } = record;
    return rest;
  });
  await router.touch({ projectKey: input.project, source: "decision", paseo });
  return { ok: true as const, decision: await toCard(store, result.decision) };
}
