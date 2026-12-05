import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  estimateMessages,
  parseCompactionReply,
  splitForCompaction,
  summaryOf,
  withSummary,
} from "./compaction.js";
import { CoordinatorSession, migrateConversation } from "./coordinator-session.js";
import type { ChatMessage, LlmClient, LlmRequest, LlmResponse } from "./llm.js";
import { ProjectStore } from "./project-store.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempStore(): Promise<ProjectStore> {
  const dir = await mkdtemp(path.join(tmpdir(), "coordinator-compaction-"));
  dirs.push(dir);
  return ProjectStore.forCwd(dir, "/work/project");
}

function turn(index: number): ChatMessage[] {
  return [
    { role: "user", content: [{ type: "text", text: `question ${index}` }] },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "hmm", signature: "s" },
        { type: "tool_use", id: `tu${index}`, name: "list_threads", input: {} },
      ],
    },
    { role: "user", content: [{ type: "tool_result", tool_use_id: `tu${index}`, content: "x" }] },
    { role: "assistant", content: [{ type: "text", text: `answer ${index}` }] },
  ];
}

describe("splitForCompaction", () => {
  test("keeps the newest user turns whole and drops their thinking", () => {
    const messages = [1, 2, 3, 4].flatMap(turn);
    const split = splitForCompaction(messages, 2)!;
    expect(split.older).toHaveLength(8);
    expect(split.recent).toHaveLength(8);
    expect(split.recent[0]).toMatchObject({ content: [{ text: "question 3" }] });
    expect(JSON.stringify(split.recent)).not.toContain("thinking");
  });

  test("nothing to fold when the transcript has no more turns than it keeps", () => {
    expect(splitForCompaction([1, 2].flatMap(turn), 2)).toBeNull();
  });

  test("tool results never count as the start of a turn", () => {
    const split = splitForCompaction([1, 2, 3].flatMap(turn), 1)!;
    expect(split.recent[0]).toMatchObject({ role: "user", content: [{ text: "question 3" }] });
  });
});

describe("summary block", () => {
  test("is added at the head and replaced, not stacked", () => {
    const messages = turn(1);
    const once = withSummary(messages, "first");
    expect(summaryOf(once)).toBe("first");
    const twice = withSummary(once, "second");
    expect(summaryOf(twice)).toBe("second");
    expect((twice[0]!.content as unknown[]).length).toBe(2);
  });

  test("parses the summary model's two sections", () => {
    expect(parseCompactionReply("<summary>\n- a\n</summary>\n<memory>UNCHANGED</memory>")).toEqual({
      summary: "- a",
      memory: null,
    });
    expect(parseCompactionReply("<summary>s</summary><memory>\n## Prefs\n- x\n</memory>")).toEqual({
      summary: "s",
      memory: "## Prefs\n- x\n",
    });
    expect(parseCompactionReply("no tags")).toBeNull();
  });
});

const SUMMARY_MODEL = "claude-haiku-5-5";

/** Main model answers in one round; its usage is the request's estimated size, like the API's. */
function scriptedModel(options: {
  summary?: (request: LlmRequest) => string | Error | Promise<string>;
  onRequest?: (request: LlmRequest) => void;
}): LlmClient & { requests: LlmRequest[] } {
  const requests: LlmRequest[] = [];
  return {
    requests,
    async createMessage(request): Promise<LlmResponse> {
      requests.push(request);
      options.onRequest?.(request);
      if (request.model === SUMMARY_MODEL) {
        const reply =
          (await options.summary?.(request)) ?? "<summary>- s</summary><memory>UNCHANGED</memory>";
        if (reply instanceof Error) throw reply;
        return {
          content: [{ type: "text", text: reply }],
          stop_reason: "end_turn",
          usage: { input_tokens: 500, output_tokens: 100 },
        };
      }
      const size = estimateMessages(request.messages);
      return {
        content: [{ type: "text", text: `reply ${requests.length} ${"·".repeat(400)}` }],
        stop_reason: "end_turn",
        usage: { input_tokens: 100, cache_read_input_tokens: size, output_tokens: 50 },
      };
    },
  };
}

async function session(store: ProjectStore, llm: LlmClient, budget = 1500) {
  return CoordinatorSession.load({
    conversationId: "c1",
    store,
    paseo: null,
    llm,
    cwd: "/work/project",
    model: "claude-opus-5-5",
    mode: "orchestrate",
    effort: "high",
    maxTranscriptMessages: 240,
    contextBudget: budget,
    keepRecentTurns: 2,
    summaryModel: SUMMARY_MODEL,
    memoryMaxChars: 3000,
  });
}

async function run(coordinator: CoordinatorSession, text: string) {
  const items: unknown[] = [];
  const result = await coordinator.runTurn({
    promptText: text,
    turnId: `t-${text}`,
    signal: new AbortController().signal,
    sink: { item: (item) => items.push(item) },
  });
  return { result, items };
}

describe("CoordinatorSession compaction", () => {
  test("over budget: old turns go to summary.md, memory gains a fact, the archive keeps them", async () => {
    const store = await tempStore();
    const llm = scriptedModel({
      summary: () =>
        "<summary>- user asked several questions</summary><memory>## Preferences\n- replies in Chinese\n</memory>",
    });
    const coordinator = await session(store, llm);
    let compacted = 0;
    for (let index = 1; index <= 12; index += 1) {
      const { result } = await run(coordinator, `message ${index} ${"word ".repeat(80)}`);
      if (result.compaction) compacted += 1;
    }
    expect(compacted).toBeGreaterThan(0);
    expect(coordinator.state.compactions).toBe(compacted);
    expect(summaryOf(coordinator.state.messages)).toBe("- user asked several questions");
    expect((await store.readSummary()).content).toBe("- user asked several questions");
    expect((await store.readMemory()).content).toContain("replies in Chinese");

    // The model never sees more than the budget allows plus one turn.
    const mainRequests = llm.requests.filter((request) => request.model !== SUMMARY_MODEL);
    const last = mainRequests.at(-1)!;
    expect(last.messages.length).toBeLessThan(2 * 12);
    // Memory is shown again after a compaction, since the new conversation has not seen it.
    expect(JSON.stringify(last.messages)).toContain("replies in Chinese");

    const archive = await readFile(
      path.join(store.dir, "conversations", "c1.archive.jsonl"),
      "utf8",
    );
    expect(archive).toContain("message 1 ");
    const metrics = await store.readMetrics();
    expect(metrics.filter((metric) => metric.kind === "turn")).toHaveLength(12);
    expect(metrics.filter((metric) => metric.kind === "compaction")).toHaveLength(compacted);
  });

  test("a summary the user edited replaces the one the model reads", async () => {
    const store = await tempStore();
    const llm = scriptedModel({});
    const coordinator = await session(store, llm);
    for (let index = 1; index <= 8; index += 1) {
      await run(coordinator, `message ${index} ${"word ".repeat(80)}`);
    }
    expect(coordinator.state.compactions).toBeGreaterThan(0);
    const current = await store.readSummary();
    await store.writeSummary("- edited by the user", current.hash);
    await run(coordinator, "next");
    const last = llm.requests.findLast((request) => request.model !== SUMMARY_MODEL)!;
    expect(summaryOf(last.messages)).toBe("- edited by the user");
  });

  test("a memory write that loses a race is merged again against the newer memory", async () => {
    const store = await tempStore();
    let calls = 0;
    const llm = scriptedModel({
      summary: async (request) => {
        calls += 1;
        if (calls === 1) {
          // Someone else writes memory while the summary model runs.
          const memory = await store.readMemory();
          await store.writeMemory("- from a thread\n", memory.hash);
          return "<summary>s</summary><memory>- from the summary\n</memory>";
        }
        const seen = String(request.messages[0]!.content);
        return `<summary>s</summary><memory>${seen.includes("from a thread") ? "- from a thread\n- from the summary" : "- lost"}\n</memory>`;
      },
    });
    const coordinator = await session(store, llm);
    for (let index = 1; index <= 8; index += 1) {
      await run(coordinator, `message ${index} ${"word ".repeat(80)}`);
      if (calls >= 2) break;
    }
    expect(calls).toBe(2);
    expect((await store.readMemory()).content).toBe("- from a thread\n- from the summary\n");
  });

  test("when the summary model fails, older turns are trimmed and the user is told", async () => {
    const store = await tempStore();
    const llm = scriptedModel({ summary: () => new Error("overloaded") });
    const coordinator = await session(store, llm);
    let warned = false;
    for (let index = 1; index <= 8; index += 1) {
      const { items } = await run(coordinator, `message ${index} ${"word ".repeat(80)}`);
      if (JSON.stringify(items).includes("Context summary failed")) warned = true;
    }
    expect(warned).toBe(true);
    expect(coordinator.state.messages.length).toBeLessThan(16);
  });

  test("budget 0 never compacts", async () => {
    const store = await tempStore();
    const llm = scriptedModel({});
    const coordinator = await session(store, llm, 0);
    for (let index = 1; index <= 8; index += 1) {
      await run(coordinator, `message ${index} ${"word ".repeat(80)}`);
    }
    expect(coordinator.state.compactions).toBe(0);
    expect(llm.requests.every((request) => request.model !== SUMMARY_MODEL)).toBe(true);
  });

  test("a version 1 transcript loads with the new fields", () => {
    const migrated = migrateConversation({
      version: 1,
      messages: [],
      userMessages: [],
      nextUserMessage: 3,
      shownMemoryHash: "h",
      epoch: 2,
    });
    expect(migrated).toMatchObject({ version: 2, nextUserMessage: 3, epoch: 2, compactions: 0 });
  });
});
