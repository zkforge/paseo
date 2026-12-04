import type { PaseoTools } from "./paseo-mcp.js";
import type { ProjectStore, ThreadRecord, ThreadStatus } from "./project-store.js";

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
}

/**
 * Four states from Paseo's lifecycle plus what the thread reported:
 *   working          the agent is running
 *   waiting_on_you   a permission waits, the agent errored, or it said it needs input
 *   ready_for_review it finished a turn and nobody resolved it yet
 *   resolved         someone marked it done
 */
export function deriveThreadStatus(
  record: ThreadRecord,
  live: LiveAgentState | null,
): { status: ThreadStatus; reason: string } {
  if (record.resolvedAt) return { status: "resolved", reason: "resolved" };
  const waiting = waitingReason(record, live);
  if (waiting) return { status: "waiting_on_you", reason: waiting };
  if (live && (live.status === "running" || live.status === "initializing")) {
    return { status: "working", reason: "agent running" };
  }
  if (!live && !record.lastEvent && !record.reported) {
    return { status: "working", reason: "no status yet" };
  }
  return {
    status: "ready_for_review",
    reason: record.reported ? "reported done" : "turn finished",
  };
}

/** Why the thread needs the user, or null when it does not. */
function waitingReason(record: ThreadRecord, live: LiveAgentState | null): string | null {
  if (live && live.pendingPermissions > 0) return "permission requested";
  const running = live?.status === "running" || live?.status === "initializing";
  if (running) return null;
  if (live?.status === "error" || record.lastEvent?.event === "errored") {
    return live?.lastError ?? "agent errored";
  }
  if (record.lastEvent?.event === "permission-required") return "permission requested";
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
  const records = await store.listThreads();
  return Promise.all(
    records.map(async (record) => {
      const live = record.resolvedAt ? null : await readLive(paseo, record.agentId);
      const { status, reason } = deriveThreadStatus(record, live);
      return { record, live, status, reason };
    }),
  );
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** The board as the model sees it at the top of each turn. */
export function renderBoard(rows: BoardRow[]): string {
  const open = rows.filter((row) => row.status !== "resolved");
  if (open.length === 0) {
    const resolved = rows.length - open.length;
    return resolved > 0 ? `(no open threads; ${resolved} resolved)` : "(no threads yet)";
  }
  const lines = open.map((row) => {
    const summary = row.record.reported?.summary ?? row.record.lastEvent?.text ?? "";
    const tail = summary ? ` — ${oneLine(summary, 160)}` : "";
    return `- [${row.record.id}] ${row.record.title} (${row.record.provider}) · ${row.status} (${row.reason})${tail}`;
  });
  const resolved = rows.length - open.length;
  if (resolved > 0) lines.push(`(${resolved} resolved thread(s) hidden)`);
  return lines.join("\n");
}
