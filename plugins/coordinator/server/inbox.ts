import type { PluginNotifications } from "@getpaseo/plugin/server";
import type { AgentToolContext } from "@getpaseo/plugin/server";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { getDecision, renderDecisionForModel } from "./decisions.js";
import { createPaseoApiTools } from "./paseo-api-tools.js";
import { ProjectStore } from "./project-store.js";
import { loadBoard, type BoardRow } from "./thread-board.js";
import { digestKey, escapeXml, quoteRelay, signBody, verifyBody } from "./trust.js";

/**
 * Batched reports and the user's presence.
 *
 * Every thread event (a turn ended, failed, was canceled, asks permission or posts a decision)
 * goes into the project's inbox instead of waking the coordinator at once. A small policy then
 * decides when to hand the coordinator one digest of everything held:
 *
 *   user present   at once if anything needs the user (permission, decision, a question);
 *                  otherwise when no other thread is still working (the batch settled), or when
 *                  the oldest held event is older than the batch timeout
 *   user away      nothing, until the user comes back or the catch-up interval passes; events
 *                  that need the user send one push notification each
 *
 * Paseo has no presence API, so presence is what the plugin sees of the user: a message to the
 * coordinator, a click on a decision card or a thread, and a heartbeat the project page sends
 * while it is open and visible. No sign of the user for `awayMs` means away.
 */

type PaseoApi = AgentToolContext["paseo"];

export type ThreadEventKind =
  | "finished"
  | "errored"
  | "canceled"
  | "permission-required"
  | "decision"
  | "needs-input";

/** Events that need the user: they are never left waiting for a batch to settle. */
const URGENT: ReadonlySet<ThreadEventKind> = new Set([
  "permission-required",
  "decision",
  "needs-input",
]);

export interface HeldEvent {
  threadId: string;
  title: string;
  threadAgentId: string;
  coordinatorAgentId: string;
  event: ThreadEventKind;
  /** The thread's own words (its final message or the error): relay text, escaped on render. */
  detail: string;
  /** What the user typed straight into the thread this turn, if anything: peer text. */
  peerNote?: string;
  decisionId?: string;
  at: string;
}

export interface InboxState {
  held: HeldEvent[];
  /** Last sign of the user, ISO time; null before the first one. */
  lastActiveAt: string | null;
  lastActiveSource?: string;
  /** Keys of push notifications already sent for the current absence. */
  notified: string[];
  lastFlush?: { at: string; reason: FlushReason; events: number };
}

export function emptyInbox(): InboxState {
  return { held: [], lastActiveAt: null, notified: [] };
}

export interface InboxSettings {
  /** No sign of the user for this long means away. */
  awayMs: number;
  /** A batch waits at most this long for its other threads to settle. */
  batchMs: number;
  /** While away, a catch-up digest goes out once the oldest held event is this old; 0 = never. */
  catchUpMs: number;
}

export type FlushReason =
  | "urgent"
  | "settled"
  | "timeout"
  | "returned"
  | "catch-up"
  /** Folded into a turn the user's own message started. */
  | "user-turn";

export type DeliveryPlan =
  | { action: "hold"; why: string; away: boolean }
  | { action: "flush"; reason: FlushReason; away: boolean };

export function isAway(
  lastActiveAt: string | null,
  now: number,
  settings: Pick<InboxSettings, "awayMs">,
): boolean {
  if (!lastActiveAt) return false;
  return now - Date.parse(lastActiveAt) > settings.awayMs;
}

/** The delivery policy, without side effects. `working` counts other open threads still running. */
export function planDelivery(input: {
  now: number;
  inbox: InboxState;
  working: number;
  settings: InboxSettings;
}): DeliveryPlan {
  const { now, inbox, working, settings } = input;
  const away = isAway(inbox.lastActiveAt, now, settings);
  if (inbox.held.length === 0) return { action: "hold", why: "nothing held", away };
  const oldest = Math.min(...inbox.held.map((event) => Date.parse(event.at)));
  const age = now - oldest;
  if (away) {
    if (settings.catchUpMs > 0 && age >= settings.catchUpMs) {
      return { action: "flush", reason: "catch-up", away };
    }
    return { action: "hold", why: "user away", away };
  }
  if (inbox.held.some((event) => URGENT.has(event.event))) {
    return { action: "flush", reason: "urgent", away };
  }
  if (working === 0) return { action: "flush", reason: "settled", away };
  if (age >= settings.batchMs) return { action: "flush", reason: "timeout", away };
  return { action: "hold", why: `${working} thread(s) still working`, away };
}

// Digest -----------------------------------------------------------------------------------------

/** Report groups, as the user sees them: 完成 / 失败 / 进行中 / 等你处理. */
export type ReportGroup = "finished" | "failed" | "working" | "waiting";

export function groupOf(event: ThreadEventKind): ReportGroup {
  if (event === "finished") return "finished";
  if (event === "errored" || event === "canceled") return "failed";
  return "waiting";
}

const DIGEST_OPEN = /^<coordinator-digest ((?:[a-z-]+="[^"]*" )*)sig="([0-9a-f]{32})">\n/;
const DIGEST_CLOSE = "\n</coordinator-digest>";

/**
 * One message for the coordinator with every held event, newest per thread last. Thread text is
 * escaped (relay), the user's words typed into a thread are marked peer, and the whole body is
 * signed so `readDigest` can tell the plugin's digest from text a thread wrote to look like one.
 */
export function renderDigest(input: {
  events: HeldEvent[];
  stillWorking: Array<{ threadId: string; title: string }>;
  reason: FlushReason;
  away: boolean;
  decisions?: ReadonlyMap<string, string>;
  key?: Buffer;
}): string {
  const counts: Record<ReportGroup, number> = { finished: 0, failed: 0, working: 0, waiting: 0 };
  // One entry per thread: its latest event wins, earlier ones of the same thread are folded in.
  const latest = new Map<string, HeldEvent>();
  for (const event of input.events) latest.set(event.threadId, event);
  for (const event of latest.values()) counts[groupOf(event.event)] += 1;
  counts.working = input.stillWorking.length;

  const blocks: string[] = [
    `<summary finished="${counts.finished}" failed="${counts.failed}" working="${counts.working}" waiting="${counts.waiting}"/>`,
  ];
  for (const event of latest.values()) {
    const attributes = [
      `thread="${escapeXml(event.threadId)}"`,
      `title="${escapeXml(event.title)}"`,
      `event="${event.event}"`,
      `group="${groupOf(event.event)}"`,
      `trust="relay"`,
      `at="${event.at}"`,
    ].join(" ");
    const parts = [quoteRelay(event.detail.trim() || "(no message)")];
    const decision = event.decisionId ? input.decisions?.get(event.decisionId) : undefined;
    if (decision) parts.push(decision);
    if (event.peerNote) {
      parts.push(`<peer-note trust="peer">${quoteRelay(event.peerNote, 1000)}</peer-note>`);
    }
    blocks.push(`<coordinator-event ${attributes}>\n${parts.join("\n")}\n</coordinator-event>`);
  }
  for (const thread of input.stillWorking) {
    blocks.push(
      `<still-working thread="${escapeXml(thread.threadId)}" title="${escapeXml(thread.title)}"/>`,
    );
  }
  const body = blocks.join("\n");
  const attributes = `reason="${input.reason}" away="${input.away}" events="${latest.size}" `;
  const sig = signBody(input.key ?? digestKey(), attributes + body);
  return `<coordinator-digest ${attributes}sig="${sig}">\n${body}${DIGEST_CLOSE}`;
}

/** The digest's body when `text` is a digest this process signed, else null. */
export function readDigest(text: string, key: Buffer = digestKey()): string | null {
  const open = DIGEST_OPEN.exec(text);
  if (!open || !text.endsWith(DIGEST_CLOSE)) return null;
  const body = text.slice(open[0].length, text.length - DIGEST_CLOSE.length);
  return verifyBody(key, open[1]! + body, open[2]!) ? text : null;
}

const AWAY_PUSH_TEXT: Partial<Record<ThreadEventKind, string>> = {
  decision: "需要你做个决定",
  "permission-required": "在等你批准权限",
};

// Router -----------------------------------------------------------------------------------------

export interface InboxRouterOptions {
  home: () => string;
  settings: () => InboxSettings;
  notifications?: PluginNotifications;
  now?: () => number;
}

/** Holds events per project, applies the policy and delivers digests. One per plugin process. */
export class InboxRouter {
  /** The newest Paseo API handle a hook or RPC gave us, for timer-driven delivery. */
  private paseo: PaseoApi | null = null;
  private readonly options: InboxRouterOptions;

  constructor(options: InboxRouterOptions) {
    this.options = options;
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  remember(paseo: PaseoApi): void {
    this.paseo = paseo;
  }

  store(projectKey: string): ProjectStore {
    return new ProjectStore(this.options.home(), projectKey);
  }

  async read(store: ProjectStore): Promise<InboxState> {
    return { ...emptyInbox(), ...(await store.readJson<InboxState>("inbox")) };
  }

  /** Holds one thread event, then delivers whatever the policy says is due. */
  async record(input: { projectKey: string; event: HeldEvent; paseo: PaseoApi }): Promise<void> {
    this.remember(input.paseo);
    const store = this.store(input.projectKey);
    const inbox = await store.updateJson<InboxState>("inbox", (current) => {
      const state = { ...emptyInbox(), ...current };
      return { ...state, held: [...state.held, input.event] };
    });
    if (URGENT.has(input.event.event) && isAway(inbox.lastActiveAt, this.now(), this.settings())) {
      await this.notifyAway(store, input.event);
    }
    await this.evaluate(store, input.paseo, { settledThread: input.event.threadId });
  }

  /** A sign of the user. Coming back after an absence delivers what was held. */
  async touch(input: { projectKey: string; source: string; paseo?: PaseoApi }): Promise<void> {
    if (input.paseo) this.remember(input.paseo);
    const store = this.store(input.projectKey);
    const now = this.now();
    let returned = false;
    const inbox = await store.updateJson<InboxState>("inbox", (current) => {
      const state = { ...emptyInbox(), ...current };
      returned = isAway(state.lastActiveAt, now, this.settings());
      return {
        ...state,
        lastActiveAt: new Date(now).toISOString(),
        lastActiveSource: input.source,
        notified: returned ? [] : state.notified,
      };
    });
    const paseo = input.paseo ?? this.paseo;
    if (returned && inbox.held.length > 0 && paseo) {
      await this.flush(store, paseo, "returned", false);
    } else if (paseo && inbox.held.length > 0) {
      await this.evaluate(store, paseo);
    }
  }

  /** Takes the held events without delivering them: an API coordinator folds them into a turn. */
  async drain(projectKey: string): Promise<{ text: string | null; events: HeldEvent[] }> {
    const store = this.store(projectKey);
    let taken: HeldEvent[] = [];
    await store.updateJson<InboxState>("inbox", (current) => {
      const state = { ...emptyInbox(), ...current };
      taken = state.held;
      return { ...state, held: [] };
    });
    if (taken.length === 0) return { text: null, events: [] };
    return {
      text: renderDigest({
        events: taken,
        stillWorking: [],
        reason: "user-turn",
        away: false,
        decisions: await this.decisionTexts(store, taken),
      }),
      events: taken,
    };
  }

  /** Timer: re-checks every project that holds events (timeouts, catch-ups). */
  async tick(): Promise<void> {
    const paseo = this.paseo;
    if (!paseo) return;
    let keys: string[];
    try {
      keys = await readdir(path.join(this.options.home(), "projects"));
    } catch {
      return;
    }
    for (const key of keys) {
      const store = this.store(key);
      const inbox = await this.read(store).catch(() => emptyInbox());
      if (inbox.held.length > 0) await this.evaluate(store, paseo).catch(() => undefined);
    }
  }

  private settings(): InboxSettings {
    return this.options.settings();
  }

  async evaluate(
    store: ProjectStore,
    paseo: PaseoApi,
    options: { settledThread?: string } = {},
  ): Promise<DeliveryPlan> {
    const inbox = await this.read(store);
    if (inbox.held.length === 0) return { action: "hold", why: "nothing held", away: false };
    const board = await this.board(store, paseo);
    const working = board.filter(
      (row) => row.status === "working" && row.record.id !== options.settledThread,
    ).length;
    const plan = planDelivery({ now: this.now(), inbox, working, settings: this.settings() });
    if (plan.action === "flush") await this.flush(store, paseo, plan.reason, plan.away, board);
    return plan;
  }

  private async board(store: ProjectStore, paseo: PaseoApi): Promise<BoardRow[]> {
    return loadBoard(store, createPaseoApiTools({ paseo, coordinatorAgentId: "", cwd: "" })).catch(
      () => [],
    );
  }

  private async decisionTexts(
    store: ProjectStore,
    events: HeldEvent[],
  ): Promise<Map<string, string>> {
    const texts = new Map<string, string>();
    for (const event of events) {
      if (!event.decisionId || texts.has(event.decisionId)) continue;
      const decision = await getDecision(store, event.decisionId).catch(() => null);
      if (decision) texts.set(decision.id, renderDecisionForModel(decision));
    }
    return texts;
  }

  /** Sends one digest per coordinator that has held events, then clears them. */
  private async flush(
    store: ProjectStore,
    paseo: PaseoApi,
    reason: FlushReason,
    away: boolean,
    board?: BoardRow[],
  ): Promise<void> {
    let taken: HeldEvent[] = [];
    await store.updateJson<InboxState>("inbox", (current) => {
      const state = { ...emptyInbox(), ...current };
      taken = state.held;
      return {
        ...state,
        held: [],
        lastFlush: { at: new Date(this.now()).toISOString(), reason, events: state.held.length },
      };
    });
    if (taken.length === 0) return;
    const rows = board ?? (await this.board(store, paseo));
    const decisions = await this.decisionTexts(store, taken);
    const byCoordinator = new Map<string, HeldEvent[]>();
    for (const event of taken) {
      // A coordinator that handed off is replaced by its successor.
      const target = await store.currentCoordinator(event.coordinatorAgentId);
      byCoordinator.set(target, [...(byCoordinator.get(target) ?? []), event]);
    }
    const reported = new Set(taken.map((event) => event.threadId));
    for (const [coordinatorAgentId, events] of byCoordinator) {
      const stillWorking = rows
        .filter((row) => row.status === "working" && !reported.has(row.record.id))
        .filter(
          (row) =>
            !row.record.coordinatorAgentId ||
            row.record.coordinatorAgentId === events[0]!.coordinatorAgentId,
        )
        .map((row) => ({ threadId: row.record.id, title: row.record.title }));
      const text = renderDigest({ events, stillWorking, reason, away, decisions });
      try {
        // Sent as from the latest thread, so Paseo queues it behind a running turn and marks it as
        // an agent's message: never the user's.
        await paseo.agents.ref(coordinatorAgentId).send(text, {
          sourceAgentId: events.at(-1)!.threadAgentId,
          activeTurnBehavior: "queue",
        });
      } catch (error) {
        // Put them back: the next event or tick retries.
        await store.updateJson<InboxState>("inbox", (current) => {
          const state = { ...emptyInbox(), ...current };
          return { ...state, held: [...events, ...state.held] };
        });
        throw error;
      }
    }
  }

  private async notifyAway(store: ProjectStore, event: HeldEvent): Promise<void> {
    const notifications = this.options.notifications;
    if (!notifications) return;
    const key = `${event.threadId}:${event.event}:${event.decisionId ?? ""}`;
    let fresh = false;
    await store.updateJson<InboxState>("inbox", (current) => {
      const state = { ...emptyInbox(), ...current };
      fresh = !state.notified.includes(key);
      return fresh ? { ...state, notified: [...state.notified, key] } : state;
    });
    if (!fresh) return;
    const what = AWAY_PUSH_TEXT[event.event] ?? "有个问题要问你";
    await notifications
      .send({
        title: `讨论串「${event.title}」${what}`,
        body: event.detail.slice(0, 160) || "打开项目看看",
        key: `coordinator:${store.key}:${key}`,
        open: { type: "agent", agentId: event.threadAgentId },
      })
      .catch(() => undefined);
  }
}
