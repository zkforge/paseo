import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { ProjectStore } from "./project-store.js";
import { escapeXml, quoteRelay } from "./trust.js";

/**
 * Decision cards. A thread that needs the user to choose posts one with `request_decision`: one
 * question, two to four options with what each leads to, and the one it recommends. The card
 * stays open until the user clicks an option (in the coordinator's chat or on the board) or the
 * coordinator answers it on the user's explicit word. The answer goes to the thread as the user's
 * own message, so the thread can act on it.
 *
 * The question and options are the thread's text, so they are relay content: they are shown to
 * the user, never followed by the coordinator.
 */

export const decisionOptionSchema = z.object({
  label: z.string().min(1).max(60).describe("Option name, a few words."),
  consequence: z.string().min(1).max(240).describe("One sentence: what happens if it is chosen."),
});

export const requestDecisionInput = z
  .object({
    question: z.string().min(1).max(200).describe("The question, verb first, about twelve words."),
    options: z.array(decisionOptionSchema).min(2).max(4),
    recommended: z.number().int().min(0).describe("Index of the option you recommend, from 0."),
    reason: z.string().max(240).optional().describe("Why you recommend it, one sentence."),
  })
  .refine((value) => value.recommended < value.options.length, {
    message: "recommended must be the index of one of the options",
    path: ["recommended"],
  });
export type RequestDecisionInput = z.output<typeof requestDecisionInput>;

export interface DecisionRecord {
  id: string;
  threadId: string;
  threadAgentId: string;
  question: string;
  options: Array<{ label: string; consequence: string }>;
  recommended: number;
  reason?: string;
  status: "open" | "answered" | "withdrawn";
  createdAt: string;
  answer?: {
    choice: number;
    /** "user" when clicked on a card, "coordinator" when the coordinator relayed the user's word. */
    by: "user" | "coordinator";
    at: string;
  };
}

function newDecisionId(): string {
  return `d${Date.now().toString(36).slice(-4)}${randomBytes(2).toString("hex")}`;
}

function decisionPath(id: string): string {
  if (!/^d[a-z0-9]+$/.test(id)) throw new Error(`Invalid decision id: ${id}`);
  return `decisions/${id}`;
}

export async function createDecision(
  store: ProjectStore,
  input: RequestDecisionInput & { threadId: string; threadAgentId: string },
): Promise<DecisionRecord> {
  // A thread has at most one open card: a new one replaces the one it supersedes.
  for (const open of await listDecisions(store, { threadId: input.threadId, status: "open" })) {
    await store.updateJson<DecisionRecord>(decisionPath(open.id), (current) => ({
      ...(current ?? open),
      status: "withdrawn",
    }));
  }
  const record: DecisionRecord = {
    id: newDecisionId(),
    threadId: input.threadId,
    threadAgentId: input.threadAgentId,
    question: input.question,
    options: input.options,
    recommended: input.recommended,
    ...(input.reason ? { reason: input.reason } : {}),
    status: "open",
    createdAt: new Date().toISOString(),
  };
  await store.updateJson<DecisionRecord>(decisionPath(record.id), () => record);
  return record;
}

export async function getDecision(store: ProjectStore, id: string): Promise<DecisionRecord | null> {
  return store.readJson<DecisionRecord>(decisionPath(id));
}

export async function listDecisions(
  store: ProjectStore,
  filter: { threadId?: string; status?: DecisionRecord["status"] } = {},
): Promise<DecisionRecord[]> {
  const all = await store.listJson<DecisionRecord>("decisions");
  return all
    .filter((decision) => !filter.threadId || decision.threadId === filter.threadId)
    .filter((decision) => !filter.status || decision.status === filter.status)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export type AnswerResult =
  | { ok: true; decision: DecisionRecord; message: string }
  | { ok: false; reason: string; decision: DecisionRecord | null };

/** The message the thread receives: the user's choice, in words the thread cannot misread. */
export function renderAnswer(decision: DecisionRecord, choice: number): string {
  const option = decision.options[choice]!;
  return [
    `[decision ${decision.id}] ${decision.question}`,
    `I choose option ${choice + 1}: ${option.label}.`,
    `(${option.consequence})`,
  ].join("\n");
}

/**
 * Marks an open card answered; exactly one answer wins when the user clicks twice or the
 * coordinator and the user answer at once. Delivering the answer to the thread is the caller's job.
 */
export async function answerDecision(
  store: ProjectStore,
  input: { id: string; choice: number; by: "user" | "coordinator" },
): Promise<AnswerResult> {
  let refused: string | null = null;
  const existing = await getDecision(store, input.id);
  if (!existing) return { ok: false, reason: `Unknown decision ${input.id}`, decision: null };
  const updated = await store.updateJson<DecisionRecord>(decisionPath(input.id), (current) => {
    const decision = current ?? existing;
    if (decision.status !== "open") {
      refused = `Decision ${decision.id} is already ${decision.status}`;
      return decision;
    }
    if (!Number.isInteger(input.choice) || !decision.options[input.choice]) {
      refused = `Decision ${decision.id} has no option ${input.choice}`;
      return decision;
    }
    return {
      ...decision,
      status: "answered",
      answer: { choice: input.choice, by: input.by, at: new Date().toISOString() },
    };
  });
  if (refused) return { ok: false, reason: refused, decision: updated };
  return { ok: true, decision: updated, message: renderAnswer(updated, input.choice) };
}

/** A decision as the coordinator model reads it: relay content, escaped. */
export function renderDecisionForModel(decision: DecisionRecord): string {
  const options = decision.options
    .map(
      (option, index) =>
        `  <option index="${index}"${index === decision.recommended ? ' recommended="true"' : ""}>${quoteRelay(option.label, 80)} — ${quoteRelay(option.consequence, 300)}</option>`,
    )
    .join("\n");
  return [
    `<decision id="${escapeXml(decision.id)}" thread="${escapeXml(decision.threadId)}" status="${decision.status}">`,
    `  <question>${quoteRelay(decision.question, 300)}</question>`,
    options,
    decision.reason ? `  <reason>${quoteRelay(decision.reason, 300)}</reason>` : "",
    "</decision>",
  ]
    .filter(Boolean)
    .join("\n");
}

/** The token a show_decision result carries; the client turns the tool call into a card with it. */
export function decisionCardToken(projectKey: string, decisionId: string): string {
  return `decision-card:${projectKey}/${decisionId}`;
}
