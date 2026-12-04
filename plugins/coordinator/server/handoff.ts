import type { AgentToolContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { createPaseoApiTools } from "./paseo-api-tools.js";
import type { ProjectStore } from "./project-store.js";
import { loadBoard, renderBoard } from "./thread-board.js";

/**
 * Renewal for a coordinator that runs on an existing agent (Claude Code, Codex, …).
 *
 * The plugin cannot rewrite such an agent's context, so it replaces the agent instead:
 *
 *   1. After a turn whose context passed `renewTokens`, the plugin asks the coordinator, with a
 *      `<coordinator-event event="handoff">` message, to save lasting facts with update_memory and
 *      write a hand-off summary with write_handoff.
 *   2. When that turn ends, the plugin starts a fresh agent with the same provider, model, mode
 *      and labels. Its first message is the summary, memory and live board; the open hook gives it
 *      the coordinator prompt and tools as usual.
 *   3. coordinators.json maps the old agent to the new one: thread wake-ups follow the map and the
 *      project screen shows only the newest coordinator. The old agent is not archived (Paseo would
 *      archive the threads it parented with it); its chat stays readable as history.
 */

type PaseoApi = AgentToolContext["paseo"];

export const HANDOFF_EVENT = "handoff";

export function renderHandoffRequest(usedTokens: number): string {
  return [
    `<coordinator-event event="${HANDOFF_EVENT}" context-tokens="${usedTokens}">`,
    "Your context is getting long, so a fresh coordinator session will take over after this turn. Do not message the user about it. In this turn:",
    "1. If you learned lasting facts that memory does not hold yet (the user's preferences, decisions, where things live), save them with read_memory and update_memory.",
    "2. Call write_handoff with a summary your successor can work from: what the user asked for and why, decisions, every open thread (id, title, what you are waiting for), results already reported, open questions and promises. Terse bullet points in the user's language.",
    "Then end your turn with no message.",
    "</coordinator-event>",
  ].join("\n");
}

export function renderHandoffBrief(input: {
  summary: string;
  memory: string;
  board: string;
}): string {
  return [
    `<coordinator-event event="takeover">`,
    "You are taking over as this project's coordinator from an earlier session whose context grew too long. The user sees one continuous coordinator, so do not mention the switch. Below are your predecessor's summary, project memory and the live thread board. Read them, then end your turn with no message; carry on when the next message arrives.",
    "</coordinator-event>",
    `<conversation-summary>\n${input.summary.trim() || "(none)"}\n</conversation-summary>`,
    `<memory>\n${input.memory.trim() || "(empty)"}\n</memory>`,
    `<board>\n${input.board}\n</board>`,
  ].join("\n\n");
}

/** The tool a hosted coordinator calls in its hand-off turn. */
export const writeHandoffInput = z.object({
  summary: z
    .string()
    .min(1)
    .describe("Everything your successor needs to continue, as terse bullet points."),
});

export async function saveHandoffSummary(
  store: ProjectStore,
  agentId: string,
  summary: string,
): Promise<void> {
  // The summary is the coordinator's own full rewrite, so the newest one wins.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const current = await store.readSummary();
    if ((await store.writeSummary(`${summary.trim()}\n`, current.hash)).ok) break;
  }
  await store.updateHandoffs((state) => ({
    ...state,
    pending: {
      ...state.pending,
      [agentId]: {
        requestedAt: state.pending[agentId]?.requestedAt ?? new Date().toISOString(),
        summaryWrittenAt: new Date().toISOString(),
      },
    },
  }));
}

/** Prompt tokens of a hosted agent's latest request, as its provider reported them. */
export function contextTokensOf(
  usage:
    | {
        inputTokens?: number;
        cachedInputTokens?: number;
        contextWindowUsedTokens?: number;
      }
    | null
    | undefined,
): number {
  if (!usage) return 0;
  if (usage.contextWindowUsedTokens) return usage.contextWindowUsedTokens;
  return (usage.inputTokens ?? 0) + (usage.cachedInputTokens ?? 0);
}

export type HandoffStep =
  | { kind: "none" }
  | { kind: "request"; usedTokens: number }
  | { kind: "succeed" };

/** What to do after a hosted coordinator's turn. Pure, so the policy is testable. */
export function nextHandoffStep(input: {
  usedTokens: number;
  renewTokens: number;
  pending: { requestedAt: string; summaryWrittenAt?: string } | undefined;
  retired: boolean;
  /** The turn that just ended was this successor's takeover turn. */
  takingOver?: boolean;
}): HandoffStep {
  if (input.retired || input.takingOver || input.renewTokens <= 0) return { kind: "none" };
  // The turn that answered the hand-off request has ended, summary written or not: take over.
  if (input.pending) return { kind: "succeed" };
  if (input.usedTokens >= input.renewTokens) {
    return { kind: "request", usedTokens: input.usedTokens };
  }
  return { kind: "none" };
}

/**
 * Runs after every turn of a hosted coordinator: records its context size and drives the two
 * hand-off steps. Returns the successor's id when one was started.
 */
export async function afterHostedCoordinatorTurn(input: {
  paseo: PaseoApi;
  store: ProjectStore;
  agentId: string;
  renewTokens: number;
}): Promise<string | null> {
  const { paseo, store, agentId } = input;
  const snapshot = (await paseo.agents.ref(agentId).refresh())?.agent;
  if (!snapshot) return null;
  const usedTokens = contextTokensOf(snapshot.lastUsage);
  if (usedTokens > 0) {
    await store.appendMetric({
      at: new Date().toISOString(),
      conversationId: agentId,
      kind: "turn",
      epoch: 0,
      promptTokens: usedTokens,
      outputTokens: snapshot.lastUsage?.outputTokens ?? 0,
      cachedTokens: snapshot.lastUsage?.cachedInputTokens ?? 0,
      note: snapshot.provider,
    });
  }
  const handoffs = await store.readHandoffs();
  const takingOver = Boolean(handoffs.takingOver?.[agentId]);
  if (takingOver) {
    await store.updateHandoffs((state) => {
      const { [agentId]: _done, ...rest } = state.takingOver ?? {};
      return { ...state, takingOver: rest };
    });
  }
  const step = nextHandoffStep({
    usedTokens,
    renewTokens: input.renewTokens,
    pending: handoffs.pending[agentId],
    retired: Boolean(handoffs.successors[agentId]),
    takingOver,
  });
  if (step.kind === "request") {
    await store.updateHandoffs((state) => ({
      ...state,
      pending: { ...state.pending, [agentId]: { requestedAt: new Date().toISOString() } },
    }));
    await paseo.agents
      .ref(agentId)
      .send(renderHandoffRequest(step.usedTokens), { activeTurnBehavior: "queue" });
    return null;
  }
  if (step.kind !== "succeed") return null;

  const [summary, memory, rows] = await Promise.all([
    store.readSummary(),
    store.readMemory(),
    loadBoard(
      store,
      createPaseoApiTools({ paseo, coordinatorAgentId: agentId, cwd: snapshot.cwd }),
    ),
  ]);
  const provider = snapshot.model ? `${snapshot.provider}/${snapshot.model}` : snapshot.provider;
  // Created idle, so the map and the takeover mark exist before its first turn can end.
  const successor = await paseo.agents.create({
    cwd: snapshot.cwd,
    config: {
      provider,
      ...(snapshot.currentModeId ? { modeId: snapshot.currentModeId } : {}),
    },
    ...(snapshot.title ? { title: snapshot.title } : {}),
    labels: snapshot.labels,
  });
  await store.updateHandoffs((state) => {
    const { [agentId]: _done, ...pending } = state.pending;
    return {
      successors: { ...state.successors, [agentId]: successor.id },
      pending,
      takingOver: { ...state.takingOver, [successor.id]: true },
    };
  });
  await successor.send(
    renderHandoffBrief({
      summary: summary.content,
      memory: memory.content,
      board: renderBoard(rows),
    }),
  );
  await store.appendMetric({
    at: new Date().toISOString(),
    conversationId: agentId,
    kind: "handoff",
    epoch: 0,
    promptTokens: usedTokens,
    outputTokens: 0,
    cachedTokens: 0,
    note: `successor ${successor.id}`,
  });
  return successor.id;
}
