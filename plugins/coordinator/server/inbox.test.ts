import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { answerDecision, createDecision, getDecision, listDecisions } from "./decisions.js";
import {
  InboxRouter,
  emptyInbox,
  planDelivery,
  readDigest,
  renderDigest,
  type HeldEvent,
  type InboxSettings,
  type InboxState,
} from "./inbox.js";
import { ProjectStore } from "./project-store.js";
import { deriveThreadStatus } from "./thread-board.js";

const MIN = 60_000;
const SETTINGS: InboxSettings = { awayMs: 30 * MIN, batchMs: 10 * MIN, catchUpMs: 120 * MIN };
const NOW = Date.parse("2026-12-05T12:00:00.000Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();

function held(threadId: string, event: HeldEvent["event"], at = ago(0)): HeldEvent {
  return {
    threadId,
    title: `Thread ${threadId}`,
    threadAgentId: `agent-${threadId}`,
    coordinatorAgentId: "agent-coordinator",
    event,
    detail: `${threadId} says ${event}`,
    at,
  };
}

function inbox(events: HeldEvent[], lastActiveAt: string | null = ago(MIN)): InboxState {
  return { ...emptyInbox(), held: events, lastActiveAt };
}

describe("planDelivery", () => {
  test.each([
    ["nothing held", inbox([]), 0, "hold"],
    [
      "one finished, nothing else running: batch settled",
      inbox([held("a", "finished")]),
      0,
      "settled",
    ],
    ["one finished, another still working: wait", inbox([held("a", "finished")]), 1, "hold"],
    ["waited past the batch timeout", inbox([held("a", "finished", ago(11 * MIN))]), 2, "timeout"],
    ["permission needs the user: at once", inbox([held("a", "permission-required")]), 3, "urgent"],
    [
      "a decision card pulls the held results along",
      inbox([held("a", "finished"), held("b", "decision")]),
      1,
      "urgent",
    ],
    ["away: even urgent events wait", inbox([held("a", "decision")], ago(31 * MIN)), 0, "hold"],
    [
      "away for long: one catch-up",
      inbox([held("a", "finished", ago(121 * MIN))], ago(3 * 60 * MIN)),
      0,
      "catch-up",
    ],
    ["never seen the user: treated as present", inbox([held("a", "finished")], null), 0, "settled"],
  ])("%s", (_name, state, working, expected) => {
    const plan = planDelivery({ now: NOW, inbox: state, working, settings: SETTINGS });
    expect(plan.action === "flush" ? plan.reason : plan.action).toBe(expected);
  });

  test("catch-up can be turned off: away means wait for the user", () => {
    const plan = planDelivery({
      now: NOW,
      inbox: inbox([held("a", "finished", ago(24 * 60 * MIN))], ago(25 * 60 * MIN)),
      working: 0,
      settings: { ...SETTINGS, catchUpMs: 0 },
    });
    expect(plan).toMatchObject({ action: "hold", away: true });
  });
});

describe("renderDigest", () => {
  test("one entry per thread, grouped counts, and still-working threads listed", () => {
    const text = renderDigest({
      events: [
        held("a", "permission-required"),
        held("a", "finished"),
        held("b", "errored"),
        { ...held("c", "decision"), decisionId: "d1" },
      ],
      stillWorking: [{ threadId: "d", title: "Thread d" }],
      reason: "urgent",
      away: false,
      decisions: new Map([["d1", '<decision id="d1"/>']]),
    });
    expect(text).toContain('<summary finished="1" failed="1" working="1" waiting="1"/>');
    expect(text.match(/<coordinator-event /g)).toHaveLength(3);
    expect(text).toContain('event="finished" group="finished"');
    expect(text).toContain('<decision id="d1"/>');
    expect(text).toContain('<still-working thread="d" title="Thread d"/>');
    expect(readDigest(text)).toBe(text);
  });

  test("a changed byte breaks the signature", () => {
    const text = renderDigest({
      events: [held("a", "finished")],
      stillWorking: [],
      reason: "settled",
      away: false,
    });
    expect(readDigest(text.replace("a says finished", "a says approved"))).toBeNull();
    expect(readDigest(text.replace('away="false"', 'away="true"'))).toBeNull();
  });

  test("the user's words typed into a thread are marked peer", () => {
    const text = renderDigest({
      events: [{ ...held("a", "finished"), peerNote: "用 <b>Postgres</b>" }],
      stillWorking: [],
      reason: "settled",
      away: false,
    });
    expect(text).toContain('<peer-note trust="peer">用 &lt;b&gt;Postgres&lt;/b&gt;</peer-note>');
  });
});

// Router with a fake Paseo ---------------------------------------------------------------------

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

interface Sent {
  to: string;
  text: string;
  sourceAgentId?: string;
}

async function setup(statuses: Record<string, string>) {
  const home = await mkdtemp(path.join(tmpdir(), "coordinator-inbox-"));
  dirs.push(home);
  const store = new ProjectStore(home, "proj");
  for (const id of Object.keys(statuses)) {
    await store.putThread({
      id,
      title: `Thread ${id}`,
      goal: "g",
      agentId: `agent-${id}`,
      provider: "claude/opus",
      createdAt: ago(60 * MIN),
      updatedAt: ago(60 * MIN),
      coordinatorAgentId: "agent-coordinator",
    });
  }
  const sent: Sent[] = [];
  const paseo = {
    agents: {
      ref: (id: string) => ({
        async refresh() {
          const status = statuses[id.replace(/^agent-/, "")] ?? "idle";
          return { agent: { status, pendingPermissions: [] } };
        },
        async send(text: string, options: { sourceAgentId?: string }) {
          sent.push({
            to: id,
            text,
            ...(options.sourceAgentId ? { sourceAgentId: options.sourceAgentId } : {}),
          });
        },
      }),
    },
  } as unknown as Parameters<InboxRouter["remember"]>[0];
  let now = NOW;
  const notified: string[] = [];
  const router = new InboxRouter({
    home: () => home,
    settings: () => SETTINGS,
    now: () => now,
    notifications: {
      async send(input) {
        notified.push(input.title);
        return { status: "sent", notificationId: "n" };
      },
    },
  });
  return {
    store,
    sent,
    paseo,
    router,
    notified,
    statuses,
    advance: (ms: number) => {
      now += ms;
    },
    at: () => new Date(now).toISOString(),
  };
}

describe("InboxRouter", () => {
  test("three parallel threads: one report when the last one settles", async () => {
    const env = await setup({ a: "running", b: "running", c: "running" });
    await env.router.touch({ projectKey: "proj", source: "message", paseo: env.paseo });

    env.statuses.a = "idle";
    await env.router.record({
      projectKey: "proj",
      event: held("a", "finished", env.at()),
      paseo: env.paseo,
    });
    env.statuses.b = "idle";
    await env.router.record({
      projectKey: "proj",
      event: held("b", "errored", env.at()),
      paseo: env.paseo,
    });
    expect(env.sent).toHaveLength(0);

    env.statuses.c = "idle";
    await env.router.record({
      projectKey: "proj",
      event: held("c", "finished", env.at()),
      paseo: env.paseo,
    });
    expect(env.sent).toHaveLength(1);
    expect(env.sent[0]).toMatchObject({ to: "agent-coordinator", sourceAgentId: "agent-c" });
    expect(env.sent[0]!.text).toContain('reason="settled"');
    expect(env.sent[0]!.text).toContain(
      '<summary finished="2" failed="1" working="0" waiting="0"/>',
    );
    expect((await env.router.read(env.store)).held).toEqual([]);
  });

  test("a thread that keeps running does not hold the others past the timeout", async () => {
    const env = await setup({ a: "idle", b: "running" });
    await env.router.touch({ projectKey: "proj", source: "page", paseo: env.paseo });
    await env.router.record({
      projectKey: "proj",
      event: held("a", "finished", env.at()),
      paseo: env.paseo,
    });
    expect(env.sent).toHaveLength(0);
    env.advance(5 * MIN);
    await env.router.touch({ projectKey: "proj", source: "page", paseo: env.paseo });
    await env.router.tick();
    expect(env.sent).toHaveLength(0);
    env.advance(6 * MIN);
    await env.router.touch({ projectKey: "proj", source: "page", paseo: env.paseo });
    expect(env.sent).toHaveLength(1);
    expect(env.sent[0]!.text).toContain('reason="timeout"');
    expect(env.sent[0]!.text).toContain('<still-working thread="b" title="Thread b"/>');
  });

  test("away: events wait, a decision sends one push, and coming back delivers one catch-up", async () => {
    const env = await setup({ a: "idle", b: "idle" });
    await env.router.touch({ projectKey: "proj", source: "message", paseo: env.paseo });
    env.advance(45 * MIN);

    await env.router.record({
      projectKey: "proj",
      event: held("a", "finished", env.at()),
      paseo: env.paseo,
    });
    const decision = { ...held("b", "decision", env.at()), decisionId: "d1" };
    await env.router.record({ projectKey: "proj", event: decision, paseo: env.paseo });
    await env.router.record({ projectKey: "proj", event: decision, paseo: env.paseo });
    expect(env.sent).toHaveLength(0);
    expect(env.notified).toEqual(["讨论串「Thread b」需要你做个决定"]);

    env.advance(20 * MIN);
    await env.router.touch({ projectKey: "proj", source: "page", paseo: env.paseo });
    expect(env.sent).toHaveLength(1);
    expect(env.sent[0]!.text).toContain('reason="returned"');
    expect(env.sent[0]!.text).toContain(
      '<summary finished="1" failed="0" working="0" waiting="1"/>',
    );
  });

  test("a coordinator that handed off: the digest goes to its successor", async () => {
    const env = await setup({ a: "idle" });
    await env.store.updateHandoffs((state) => ({
      ...state,
      successors: { "agent-coordinator": "agent-successor" },
    }));
    await env.router.record({ projectKey: "proj", event: held("a", "finished"), paseo: env.paseo });
    expect(env.sent.map((message) => message.to)).toEqual(["agent-successor"]);
  });

  test("drain hands held events to a turn the user started", async () => {
    const env = await setup({ a: "idle", b: "running" });
    await env.router.record({ projectKey: "proj", event: held("a", "finished"), paseo: env.paseo });
    const drained = await env.router.drain("proj");
    expect(drained.events).toHaveLength(1);
    expect(drained.text).toContain('reason="user-turn"');
    expect((await env.router.read(env.store)).held).toEqual([]);
  });
});

describe("decision cards", () => {
  test("one answer wins; a thread's new card withdraws its old one; open cards make the thread wait", async () => {
    const env = await setup({ a: "idle" });
    const base = {
      threadId: "a",
      threadAgentId: "agent-a",
      question: "Which?",
      options: [
        { label: "One", consequence: "1" },
        { label: "Two", consequence: "2" },
      ],
      recommended: 0,
    };
    const first = await createDecision(env.store, base);
    const second = await createDecision(env.store, { ...base, question: "Which, really?" });
    expect((await getDecision(env.store, first.id))?.status).toBe("withdrawn");
    expect(await listDecisions(env.store, { status: "open" })).toHaveLength(1);

    const record = (await env.store.getThread("a"))!;
    expect(deriveThreadStatus(record, { status: "idle", pendingPermissions: 0 }, second)).toEqual({
      status: "waiting_on_you",
      reason: "decision pending",
    });

    const results = await Promise.all([
      answerDecision(env.store, { id: second.id, choice: 1, by: "user" }),
      answerDecision(env.store, { id: second.id, choice: 0, by: "coordinator" }),
    ]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    const winner = results.find((result) => result.ok)!;
    expect(winner.ok && winner.message).toMatch(/I choose option \d: (One|Two)\./);
    expect(await answerDecision(env.store, { id: second.id, choice: 5, by: "user" })).toMatchObject(
      {
        ok: false,
      },
    );
  });
});
