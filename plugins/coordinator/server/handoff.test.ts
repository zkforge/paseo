import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  afterHostedCoordinatorTurn,
  contextTokensOf,
  nextHandoffStep,
  saveHandoffSummary,
} from "./handoff.js";
import { ProjectStore } from "./project-store.js";
import { contextStats } from "./ui-handlers.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempStore(): Promise<ProjectStore> {
  const dir = await mkdtemp(path.join(tmpdir(), "coordinator-handoff-"));
  dirs.push(dir);
  return ProjectStore.forCwd(dir, "/work/project");
}

describe("nextHandoffStep", () => {
  const base = { renewTokens: 100_000, pending: undefined, retired: false };
  test.each([
    ["below the threshold", { ...base, usedTokens: 50_000 }, "none"],
    ["at the threshold", { ...base, usedTokens: 100_000 }, "request"],
    [
      "the hand-off turn ended",
      { ...base, usedTokens: 101_000, pending: { requestedAt: "x", summaryWrittenAt: "y" } },
      "succeed",
    ],
    [
      "ended without writing a summary",
      { ...base, usedTokens: 101_000, pending: { requestedAt: "x" } },
      "succeed",
    ],
    ["already retired", { ...base, usedTokens: 200_000, retired: true }, "none"],
    ["renewal off", { ...base, usedTokens: 200_000, renewTokens: 0 }, "none"],
  ])("%s", (_name, input, kind) => {
    expect(nextHandoffStep(input).kind).toBe(kind);
  });

  test("context size prefers the provider's own window count", () => {
    expect(contextTokensOf({ inputTokens: 10, cachedInputTokens: 90 })).toBe(100);
    expect(contextTokensOf({ inputTokens: 10, contextWindowUsedTokens: 500 })).toBe(500);
    expect(contextTokensOf(undefined)).toBe(0);
  });
});

/** Just enough of the Paseo API for the hand-off: one coordinator agent and agent creation. */
function fakePaseo(usage: { inputTokens: number; cachedInputTokens: number }) {
  const sent: Array<{ agentId: string; text: string }> = [];
  const created: Array<Record<string, unknown>> = [];
  const agent = {
    id: "coord-1",
    provider: "claude",
    model: "opus",
    cwd: "/work/project",
    title: "总管",
    currentModeId: "default",
    labels: { "coord.role": "coordinator" },
    lastUsage: usage,
  };
  const paseo = {
    agents: {
      ref: (agentId: string) => ({
        refresh: async () => ({ agent: { ...agent, id: agentId } }),
        send: async (text: string) => {
          sent.push({ agentId, text });
        },
        timeline: { refetch: async () => ({ entries: [] }) },
      }),
      create: async (options: Record<string, unknown>) => {
        created.push(options);
        const id = `coord-${created.length + 1}`;
        return {
          id,
          send: async (text: string) => {
            sent.push({ agentId: id, text });
          },
        };
      },
    },
  };
  return { paseo: paseo as never, sent, created };
}

describe("afterHostedCoordinatorTurn", () => {
  test("asks for a hand-off past the threshold, then starts a successor with the summary", async () => {
    const store = await tempStore();
    const memory = await store.readMemory();
    await store.writeMemory("- prefers Chinese\n", memory.hash);
    const { paseo, sent, created } = fakePaseo({ inputTokens: 2_000, cachedInputTokens: 130_000 });

    // Turn ends over the threshold: the coordinator is asked to write a hand-off.
    expect(
      await afterHostedCoordinatorTurn({ paseo, store, agentId: "coord-1", renewTokens: 120_000 }),
    ).toBeNull();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain('event="handoff"');

    // Its hand-off turn calls write_handoff, then ends: a successor takes over.
    await saveHandoffSummary(store, "coord-1", "- user wants A and B researched");
    const successor = await afterHostedCoordinatorTurn({
      paseo,
      store,
      agentId: "coord-1",
      renewTokens: 120_000,
    });
    expect(successor).toBe("coord-2");
    expect(created[0]).toMatchObject({
      cwd: "/work/project",
      config: { provider: "claude/opus", modeId: "default" },
      labels: { "coord.role": "coordinator" },
    });
    const brief = sent.find((message) => message.agentId === "coord-2")!.text;
    expect(brief).toContain("user wants A and B researched");
    expect(brief).toContain("prefers Chinese");
    expect(brief).toContain("(no threads yet)");

    // Wake-ups for threads of the old coordinator now go to the successor.
    expect(await store.currentCoordinator("coord-1")).toBe("coord-2");
    // The retired agent never hands off again.
    expect(
      await afterHostedCoordinatorTurn({ paseo, store, agentId: "coord-1", renewTokens: 120_000 }),
    ).toBeNull();
    expect(created).toHaveLength(1);

    // The successor's takeover turn never asks for another hand-off, even when it is large.
    expect(
      await afterHostedCoordinatorTurn({ paseo, store, agentId: "coord-2", renewTokens: 1 }),
    ).toBeNull();
    expect(sent.filter((message) => message.agentId === "coord-2")).toHaveLength(1);

    const stats = contextStats(await store.readMetrics());
    expect(stats).toMatchObject({ turns: 4, handoffs: 1 });
  });
});
