import { listDecisions, type DecisionRecord } from "./decisions.js";
import type { PaseoTools } from "./paseo-mcp.js";
import type { ProjectStore, ThreadRecord, ThreadStatus } from "./project-store.js";
import { escapeXml, quoteRelay } from "./trust.js";

/** What Paseo reports for a thread's agent, reduced to what the board needs. */
export interface LiveAgentState {
  status: string;
  pendingPermissions: number;
  lastError?: string;
}

export interface BoardRow {
  record: ThreadRecord;
  status: ThreadStatus;
  /** Why the row has its status, in a few words. */
  reason: string;
  live: LiveAgentState | null;
  /** The thread's open decision card, if it posted one the user has not answered. */
  decision?: DecisionRecord;
}

/**
 * Four states from Paseo's lifecycle plus what the thread reported:
 *   waiting_on_you   a permission waits, the agent errored or stopped, or it said it needs input
 *   working          the agent is running
 *   idle             it finished a turn and waits for the next instruction; finishing a turn
 *                    does not end the work, so it stays here until someone resolves it
 *   resolved         the user or the coordinator marked it done; it can be reopened
 */
export function deriveThreadStatus(
  record: ThreadRecord,
  live: LiveAgentState | null,
  openDecision?: Pick<DecisionRecord, "id"> | null,
): { status: ThreadStatus; reason: string } {
  if (record.resolvedAt) return { status: "resolved", reason: "resolved" };
  const running = live?.status === "running" || live?.status === "initializing";
  if (openDecision && !running) return { status: "waiting_on_you", reason: "decision pending" };
  const waiting = waitingReason(record, live);
  if (waiting) return { status: "waiting_on_you", reason: waiting };
  if (live && (live.status === "running" || live.status === "initializing")) {
    return { status: "working", reason: "agent running" };
  }
  if (!live && !record.lastEvent && !record.reported) {
    return { status: "working", reason: "no status yet" };
  }
  return {
    status: "idle",
    reason: record.reported ? "reported done" : "turn finished",
  };
}

/** Thread events that leave the thread waiting on the user. */
const EVENT_WAITING_REASON: Record<string, string> = {
  canceled: "turn canceled",
  "permission-required": "permission requested",
};

/** Why the thread needs the user, or null when it does not. */
function waitingReason(record: ThreadRecord, live: LiveAgentState | null): string | null {
  if (live && live.pendingPermissions > 0) return "permission requested";
  const running = live?.status === "running" || live?.status === "initializing";
  if (running) return null;
  if (live?.status === "error" || record.lastEvent?.event === "errored") {
    return live?.lastError ?? "agent errored";
  }
  if (live?.status === "closed") return "agent stopped";
  const eventReason = EVENT_WAITING_REASON[record.lastEvent?.event ?? ""];
  if (eventReason) return eventReason;
  if (record.reported && record.reported.status !== "done") {
    return `reported ${record.reported.status}`;
  }
  return null;
}

async function readLive(paseo: PaseoTools | null, agentId: string): Promise<LiveAgentState | null> {
  if (!paseo) return null;
  try {
    const result = (await paseo.call("get_agent_status", { agentId })) as {
      status?: string;
      snapshot?: { pendingPermissions?: unknown[]; lastError?: string };
    };
    return {
      status: result.status ?? "unknown",
      pendingPermissions: result.snapshot?.pendingPermissions?.length ?? 0,
      ...(result.snapshot?.lastError ? { lastError: result.snapshot.lastError } : {}),
    };
  } catch {
    return null;
  }
}

export async function loadBoard(
  store: ProjectStore,
  paseo: PaseoTools | null,
): Promise<BoardRow[]> {
  const [records, decisions] = await Promise.all([
    store.listThreads(),
    listDecisions(store, { status: "open" }).catch(() => []),
  ]);
  const openByThread = new Map(decisions.map((decision) => [decision.threadId, decision]));
  return Promise.all(
    records.map(async (record) => {
      const live = record.resolvedAt ? null : await readLive(paseo, record.agentId);
      const decision = openByThread.get(record.id);
      const { status, reason } = deriveThreadStatus(record, live, decision);
      const row: BoardRow = { record, live, status, reason };
      if (decision) row.decision = decision;
      return row;
    }),
  );
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * The board as the model sees it at the top of each turn. Titles, summaries and reasons come from
 * threads (relay), so they are escaped: a thread cannot close the board and write outside it.
 */
export function renderBoard(rows: BoardRow[]): string {
  const open = rows.filter((row) => row.status !== "resolved");
  if (open.length === 0) {
    const resolved = rows.length - open.length;
    return resolved > 0 ? `(no open threads; ${resolved} resolved)` : "(no threads yet)";
  }
  const lines = open.map((row) => {
    const summary = row.record.reported?.summary ?? row.record.lastEvent?.text ?? "";
    const tail = summary ? ` — ${quoteRelay(oneLine(summary, 160))}` : "";
    const decision = row.decision ? ` · open decision ${row.decision.id}` : "";
    return `- [${row.record.id}] ${escapeXml(row.record.title)} (${row.record.provider}) · ${row.status} (${escapeXml(row.reason)})${decision}${tail}`;
  });
  const resolved = rows.length - open.length;
  if (resolved > 0) lines.push(`(${resolved} resolved thread(s) hidden)`);
  return lines.join("\n");
}
