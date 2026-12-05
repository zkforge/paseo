/**
 * Long-conversation benchmark for the coordinator's context compaction.
 *
 *   npx tsx plugins/coordinator/bench/long-conversation.ts            # offline estimate
 *   ANTHROPIC_API_KEY=... npx tsx plugins/coordinator/bench/long-conversation.ts --api
 *
 * The same scripted conversation runs through the real CoordinatorSession three times:
 *
 *   none        no context management: the transcript only grows
 *   trim        the earlier behaviour: past 240 messages, keep the newest 40 (no summary)
 *   compaction  this phase: past the token budget, fold older turns into summary.md + memory.md
 *
 * The conversation is 80 turns about one project. Every turn the user asks for something, the
 * coordinator opens or lists threads (real coordinator tools against a fake Paseo), threads report
 * back as relay notifications, and the coordinator answers. The coordinator's replies are scripted
 * so every arm sees the same conversation; only what is sent to the model differs.
 *
 * What is measured: for every model request the coordinator makes, the prompt tokens it carries
 * (system + tools + messages; cached or not — the whole prompt the model reads).
 *   --api      exact counts from POST /v1/messages/count_tokens for the coordinator model, and the
 *              summaries are written by the real summary model (claude-haiku-5-5 by default).
 *   --codex    no API key: real GPT counts through the Codex CLI signed in with a ChatGPT plan.
 *              The summaries come from BENCH_CODEX_MODEL (default gpt-6-luna). Every request is
 *              counted with the offline estimate scaled by a GPT/estimate ratio measured on
 *              calibration texts; every BENCH_SAMPLE_EVERY-th turn one request per arm is measured
 *              directly (Codex input_tokens minus Codex's own fixed overhead).
 *   (default)  an offline estimate (CJK ≈ 1 token/char, other text ≈ 3.5 chars/token) and an
 *              extractive stand-in for the summary model. Use it to check the harness, not to quote.
 *
 * Results go to plugins/coordinator/bench/results/<mode>-<date>.{json,md}.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { estimateTokens, messageText } from "../server/compaction.js";
import { CoordinatorSession } from "../server/coordinator-session.js";
import { COORDINATOR_TOOL_DEFINITIONS } from "../server/coordinator-tools.js";
import {
  createAnthropicClient,
  type LlmClient,
  type LlmRequest,
  type LlmResponse,
} from "../server/llm.js";
import type { PaseoTools } from "../server/paseo-mcp.js";
import { ProjectStore } from "../server/project-store.js";
import { DEFAULT_MODEL, SUMMARY_MODEL } from "../server/settings.js";
import { CodexRunner, codexSummaryClient, serializeRequest } from "./codex.js";

const args = new Set(process.argv.slice(2));
const useApi = args.has("--api");
/** ChatGPT subscription through the Codex CLI: real GPT token counts and summaries, no API key. */
const useCodex = args.has("--codex");
const CODEX_MODEL = process.env.BENCH_CODEX_MODEL ?? "gpt-6-luna";
/** Every this many turns, one request per arm is measured for real through Codex. */
const SAMPLE_EVERY = Number(process.env.BENCH_SAMPLE_EVERY ?? 10);
const TURNS = Number(process.env.BENCH_TURNS ?? 80);
const BUDGET = Number(process.env.BENCH_BUDGET ?? 24_000);
const KEEP_TURNS = Number(process.env.BENCH_KEEP_TURNS ?? 6);
const MODEL = process.env.BENCH_MODEL ?? DEFAULT_MODEL;
const SUMMARY = useCodex
  ? `codex:${CODEX_MODEL}`
  : (process.env.BENCH_SUMMARY_MODEL ?? SUMMARY_MODEL);

// --- A deterministic conversation ----------------------------------------------------------------

function rng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}
const random = rng(20261204);
const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;

const TOPICS = [
  "登录页在 Safari 上白屏",
  "订单导出 CSV 时中文乱码",
  "把 CI 从 CircleCI 迁到 GitHub Actions",
  "首页首屏加载超过 4 秒",
  "支付回调偶发重复入账",
  "升级 React Native 到 0.80",
  "给管理后台加审计日志",
  "清理三个月没动过的 feature flag",
  "接入新的短信服务商",
  "移动端暗色模式配色不一致",
  "数据库慢查询排查",
  "写新员工上手文档",
];
const ASKS = [
  "帮我看一下{t}的问题，先查原因，别急着改代码。",
  "{t}这件事开两个讨论串并行做：一个调研方案，一个先写复现用例。",
  "{t}那边进展怎么样了？有结论的话给我一句话总结。",
  "关于{t}，我决定用第二个方案。以后这类改动都先开 worktree，不要直接改 main。",
  "{t}的结果我看了，再补一下测试覆盖，然后开 PR。",
  "先暂停{t}，把精力放到更紧急的事情上。记住我周五下午不看消息。",
];
const FINDINGS = [
  "复现步骤已确认：在干净环境下按文档操作，第三步必现，日志里有一条未捕获的 Promise 拒绝。",
  "定位到 src/server/handlers/export.ts 第 212 行，编码参数没有透传给写入流，默认走了 latin1。",
  "对比了三个候选方案：A 改动最小但只覆盖主流程；B 需要迁移一张表；C 依赖外部服务的新版本 SDK。",
  "补充了 14 个单元测试和 2 个端到端用例，本地全部通过，CI 上有一个与本次无关的老用例偶发失败。",
  "性能数据：p50 从 1.8s 降到 0.9s，p95 从 4.6s 降到 2.1s，测了 200 次冷启动取中位数。",
  "需要你确认：是否允许把 lodash 升级到 5.x，这会影响 7 个文件的导入方式。",
  "已在分支 fix/{slug} 上提交 3 个 commit，改动 9 个文件，+214 −87 行，PR 描述里列了验证步骤。",
  "上游 issue 里维护者回复说下个小版本会修，临时方案是在配置里关掉实验特性。",
];

function fill(template: string, topic: string): string {
  return template
    .replaceAll("{t}", topic)
    .replaceAll("{slug}", `t${Math.floor(random() * 900 + 100)}`);
}

function threadReport(topic: string): string {
  const lines = Array.from(
    { length: 4 + Math.floor(random() * 5) },
    () => `- ${fill(pick(FINDINGS), topic)}`,
  );
  return `## ${topic}：结果\n${lines.join("\n")}\n\n下一步建议：${fill(pick(FINDINGS), topic)}`;
}

interface ScriptedTurn {
  /** What arrives from Paseo: the user's own message, or a thread's finish notification. */
  prompt: string;
  /** The coordinator's tool calls in its first round, then its final reply. */
  toolCalls: Array<{ name: string; input: Record<string, unknown> }>;
  reply: string;
}

function notification(text: string, agentId: string, index: number): string {
  return `${text}\n\n<paseo-message kind="agent-notification" message-id="n${index}" source-agent-id="${agentId}" event="finished" length="${text.length}"/>`;
}

/**
 * Even turns: the user asks; the coordinator opens one or two threads. Odd turns: those threads
 * report back (one notification each, batched); the coordinator reads the board, answers, and
 * resolves them, as its prompt tells it to once their work is over.
 */
function buildScript(turns: number): ScriptedTurn[] {
  const script: ScriptedTurn[] = [];
  let agents = 0;
  let opened: Array<{ agentId: string }> = [];
  for (let index = 0; index < turns; index += 1) {
    const topic = TOPICS[Math.floor(index / 2) % TOPICS.length]!;
    if (index % 2 === 0) {
      const ask = fill(pick(ASKS), topic);
      const opens = ask.includes("两个") ? 2 : 1;
      opened = Array.from({ length: opens }, () => ({ agentId: `agent-${++agents}` }));
      script.push({
        prompt: ask,
        toolCalls: opened.map((_, n) => ({
          name: "create_thread",
          input: {
            title: `${topic} ${n + 1}`.slice(0, 60),
            goal: `${ask}\n\n目标：${n === 0 ? "查清原因并给出可执行的修复方案" : "写出稳定的复现用例并跑通"}。完成后用一段话汇报结论、改动和遗留问题。`,
            provider: n === 0 ? "claude" : "codex",
            cite_message_ids: [`u${index / 2 + 1}`],
          },
        })),
        reply: `好的，${topic}我开了${opens}个讨论串在做，${opens > 1 ? "一个查原因一个写复现，" : ""}有结果我再汇总给你。`,
      });
    } else {
      script.push({
        prompt: opened
          .map((thread, n) => notification(threadReport(topic), thread.agentId, index * 10 + n))
          .join("\n\n"),
        toolCalls: [
          { name: "list_threads", input: {} },
          ...opened.map((thread) => ({
            name: "resolve_thread",
            // Thread ids are random; the scripted coordinator looks this one up by its agent.
            input: { thread_id: `agent:${thread.agentId}` },
          })),
        ],
        reply: `${topic}有结果了：${fill(pick(FINDINGS), topic)} ${fill(pick(FINDINGS), topic)} 需要你拍板的只有一件事：${fill(FINDINGS[5]!, topic)}`,
      });
    }
  }
  return script;
}

// --- Fake Paseo and scripted coordinator -----------------------------------------------------------

function fakePaseo(): PaseoTools {
  let created = 0;
  return {
    callerAgentId: "coordinator",
    async call(name) {
      switch (name) {
        case "list_models":
          return { models: [{ id: "default", isDefault: true }] };
        case "inspect_provider":
          return { modes: [{ id: "default", colorTier: "moderate" }] };
        case "create_agent":
          created += 1;
          return { agentId: `agent-${created}` };
        case "get_agent_status":
          return { status: "idle", snapshot: { pendingPermissions: [] } };
        default:
          return {};
      }
    },
  };
}

type Counter = (request: LlmRequest) => Promise<number>;

/** The offline estimate, optionally scaled by a ratio measured against a real tokenizer. */
function offlineCounter(ratio = 1): Counter {
  const tools = estimateTokens(JSON.stringify(COORDINATOR_TOOL_DEFINITIONS));
  return async (request) =>
    Math.round(
      ratio *
        (estimateTokens(request.system) +
          tools +
          request.messages.reduce(
            (total, message) => total + estimateTokens(messageText(message)) + 4,
            0,
          )),
    );
}

function apiCounter(apiKey: string, baseUrl: string): Counter {
  return async (request) => {
    for (let attempt = 0; ; attempt += 1) {
      const response = await fetch(`${baseUrl}/v1/messages/count_tokens`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: request.model,
          system: request.system,
          tools: request.tools.length ? request.tools : undefined,
          messages: request.messages,
        }),
      });
      if (response.ok) return ((await response.json()) as { input_tokens: number }).input_tokens;
      if (attempt >= 4 || ![429, 500, 502, 503, 529].includes(response.status)) {
        throw new Error(`count_tokens HTTP ${response.status}: ${await response.text()}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 2000 * (attempt + 1)));
    }
  };
}

/** Stand-in summary model for offline runs: keeps the first line of every user turn. */
function extractiveSummary(request: LlmRequest): string {
  const text = String(request.messages[0]!.content);
  const previous = text.match(/<previous-summary>\n([\s\S]*?)\n<\/previous-summary>/)?.[1] ?? "";
  const removed =
    text.match(/<removed-conversation>\n([\s\S]*?)\n<\/removed-conversation>/)?.[1] ?? "";
  const asks = removed
    .split("\n")
    .filter((line) => line.startsWith("[assistant]"))
    .map((line) => `- ${line.slice(12, 100)}`);
  const kept = previous === "(none)" ? [] : previous.split("\n");
  const summary = [...kept, ...asks].join("\n").slice(-4000);
  return `<summary>\n${summary}\n</summary>\n<memory>UNCHANGED</memory>`;
}

interface RequestRecord {
  arm: string;
  turn: number;
  round: number;
  promptTokens: number;
  messages: number;
  /** Set on sampled requests in --codex runs: the request's text, measured after the arm. */
  sample?: string;
  /** Real GPT input tokens of `sample`, from Codex's usage minus its fixed overhead. */
  measuredTokens?: number;
}

function scriptedCoordinator(input: {
  arm: string;
  script: ScriptedTurn[];
  count: Counter;
  summaryLlm: LlmClient | null;
  records: RequestRecord[];
  store: ProjectStore;
  summaryUsage: { prompt: number; output: number; calls: number };
}): LlmClient & { turn: number } {
  let round = 0;
  const client = {
    turn: 0,
    async createMessage(request: LlmRequest): Promise<LlmResponse> {
      if (request.model === SUMMARY) {
        input.summaryUsage.calls += 1;
        if (input.summaryLlm) {
          const response = await input.summaryLlm.createMessage(request);
          input.summaryUsage.prompt +=
            (response.usage?.input_tokens ?? 0) + (response.usage?.cache_read_input_tokens ?? 0);
          input.summaryUsage.output += response.usage?.output_tokens ?? 0;
          return response;
        }
        input.summaryUsage.prompt += await input.count(request);
        return {
          content: [{ type: "text", text: extractiveSummary(request) }],
          stop_reason: "end_turn",
        };
      }
      const promptTokens = await input.count(request);
      const last = request.messages.at(-1)!;
      const isToolResult =
        Array.isArray(last.content) && last.content.some((block) => block.type === "tool_result");
      round = isToolResult ? round + 1 : 1;
      const sampled = useCodex && round === 1 && client.turn % SAMPLE_EVERY === 0;
      input.records.push({
        arm: input.arm,
        turn: client.turn,
        round,
        promptTokens,
        messages: request.messages.length,
        ...(sampled ? { sample: serializeRequest(request) } : {}),
      });
      const step = input.script[client.turn - 1]!;
      const usage = { input_tokens: promptTokens, output_tokens: 200 };
      if (!isToolResult) {
        const calls = await Promise.all(
          step.toolCalls.map(async (call) => {
            const ref = call.input.thread_id;
            if (typeof ref !== "string" || !ref.startsWith("agent:")) return call;
            const record = await input.store.findThreadByAgent(ref.slice(6));
            return { ...call, input: { thread_id: record?.id ?? ref } };
          }),
        );
        return {
          content: calls.map((call, index) => ({
            type: "tool_use",
            id: `tu_${client.turn}_${index}`,
            name: call.name,
            input: call.input,
          })),
          stop_reason: "tool_use",
          usage,
        };
      }
      return { content: [{ type: "text", text: step.reply }], stop_reason: "end_turn", usage };
    },
  };
  return client;
}

// --- Runner -------------------------------------------------------------------------------------

interface ArmResult {
  arm: string;
  requests: number;
  meanPromptTokens: number;
  meanLast20Turns: number;
  p95PromptTokens: number;
  maxPromptTokens: number;
  totalPromptTokens: number;
  compactions: number;
  summaryPromptTokens: number;
  summaryOutputTokens: number;
  finalMemoryChars: number;
  finalSummaryChars: number;
}

async function runArm(
  arm: "none" | "trim" | "compaction",
  script: ScriptedTurn[],
  count: Counter,
  summaryLlm: LlmClient | null,
) {
  const home = await mkdtemp(path.join(tmpdir(), `coordinator-bench-${arm}-`));
  const store = ProjectStore.forCwd(home, "/work/demo");
  await store.ensure("/work/demo");
  await store.writeInstructions("用中文回复。改代码前先开 worktree，不要直接推 main。\n");
  const records: RequestRecord[] = [];
  const summaryUsage = { prompt: 0, output: 0, calls: 0 };
  const llm = scriptedCoordinator({ arm, script, count, summaryLlm, records, store, summaryUsage });
  const session = await CoordinatorSession.load({
    conversationId: "bench",
    store,
    paseo: fakePaseo(),
    llm,
    cwd: "/work/demo",
    model: MODEL,
    mode: "orchestrate",
    effort: "high",
    maxTranscriptMessages: arm === "trim" ? 240 : 1_000_000,
    contextBudget: arm === "compaction" ? BUDGET : 0,
    keepRecentTurns: KEEP_TURNS,
    summaryModel: SUMMARY,
    memoryMaxChars: 3000,
  });
  for (let index = 0; index < script.length; index += 1) {
    llm.turn = index + 1;
    const result = await session.runTurn({
      promptText: script[index]!.prompt,
      turnId: `t${index + 1}`,
      signal: new AbortController().signal,
      sink: { item: () => {} },
    });
    if (result.status !== "completed") throw new Error(`${arm} turn ${index + 1}: ${result.error}`);
  }
  const sorted = records.map((record) => record.promptTokens).sort((a, b) => a - b);
  const total = sorted.reduce((sum, value) => sum + value, 0);
  const last20 = records.filter((record) => record.turn > script.length - 20);
  const result: ArmResult = {
    arm,
    requests: records.length,
    meanPromptTokens: Math.round(total / records.length),
    meanLast20Turns: Math.round(
      last20.reduce((sum, record) => sum + record.promptTokens, 0) / last20.length,
    ),
    p95PromptTokens: sorted[Math.floor(sorted.length * 0.95)]!,
    maxPromptTokens: sorted.at(-1)!,
    totalPromptTokens: total,
    compactions: session.state.compactions,
    summaryPromptTokens: summaryUsage.prompt,
    summaryOutputTokens: summaryUsage.output,
    finalMemoryChars: (await store.readMemory()).content.length,
    finalSummaryChars: (await store.readSummary()).content.length,
  };
  const summaryText = (await store.readSummary()).content;
  const memoryText = (await store.readMemory()).content;
  await rm(home, { recursive: true, force: true });
  return { result, records, summaryText, memoryText };
}

/** "38.2% lower" or "12.0% higher". */
function pct(part: number, whole: number): string {
  const change = (1 - part / whole) * 100;
  return change >= 0 ? `${change.toFixed(1)}% lower` : `${(-change).toFixed(1)}% higher`;
}

/** Measures the GPT/estimate ratio on two request-shaped texts taken from the script. */
async function calibrate(
  codex: CodexRunner,
  overhead: number,
  script: ScriptedTurn[],
): Promise<number> {
  const texts = [8, 30].map((turns) =>
    script
      .slice(0, turns)
      .map((step) => `${step.prompt}\n${JSON.stringify(step.toolCalls)}\n${step.reply}`)
      .join("\n\n"),
  );
  let real = 0;
  let estimate = 0;
  for (const text of texts) {
    real += await codex.countTokens(text, overhead);
    estimate += estimateTokens(text);
  }
  return real / estimate;
}

/** Markdown rows comparing the directly measured requests of two arms. */
function measuredTable(none: RequestRecord[], compaction: RequestRecord[]): string[] {
  const byTurn = new Map(
    compaction.filter((r) => r.measuredTokens !== undefined).map((r) => [r.turn, r]),
  );
  const pairs = none
    .filter((r) => r.measuredTokens !== undefined && byTurn.has(r.turn))
    .map((r) => [r, byTurn.get(r.turn)!] as const);
  if (pairs.length === 0) return [];
  const mean = (values: number[]) => Math.round(values.reduce((a, b) => a + b, 0) / values.length);
  const noneMean = mean(pairs.map(([a]) => a.measuredTokens!));
  const compactionMean = mean(pairs.map(([, b]) => b.measuredTokens!));
  const late = pairs.filter(([a]) => a.turn > TURNS - 20);
  return [
    "## Directly measured requests (GPT tokens via Codex)",
    "",
    "| turn | none | compaction |",
    "| ---: | ---: | ---: |",
    ...pairs.map(([a, b]) => `| ${a.turn} | ${a.measuredTokens} | ${b.measuredTokens} |`),
    "",
    `Measured mean: none ${noneMean}, compaction ${compactionMean} (${pct(compactionMean, noneMean)}).` +
      (late.length
        ? ` Last 20 turns: none ${mean(late.map(([a]) => a.measuredTokens!))}, compaction ${mean(late.map(([, b]) => b.measuredTokens!))}.`
        : ""),
    "",
  ];
}

interface Setup {
  mode: "api" | "codex" | "offline";
  count: Counter;
  summaryLlm: LlmClient | null;
  codex: CodexRunner | null;
  overhead: number;
  /** One line each for the report header. */
  coordinatorLine: string;
  summaryLine: string;
  countsLine: string;
}

async function setupApi(): Promise<Setup> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error("--api needs ANTHROPIC_API_KEY");
  const baseUrl = (process.env.ANTHROPIC_BASE_URL ?? "https://api.anthropic.com").replace(
    /\/+$/,
    "",
  );
  return {
    mode: "api",
    count: apiCounter(apiKey, baseUrl),
    summaryLlm: createAnthropicClient({ apiKey, baseUrl, fallbacks: false }),
    codex: null,
    overhead: 0,
    coordinatorLine: MODEL,
    summaryLine: SUMMARY,
    countsLine: "POST /v1/messages/count_tokens (exact, whole prompt incl. system and tools)",
  };
}

async function setupCodex(script: ScriptedTurn[]): Promise<Setup> {
  const codex = new CodexRunner(CODEX_MODEL);
  const overhead = await codex.measureOverhead();
  const ratio = await calibrate(codex, overhead, script);
  console.error(`codex overhead ${overhead} tokens; GPT tokens / estimate = ${ratio.toFixed(3)}`);
  return {
    mode: "codex",
    count: offlineCounter(ratio),
    summaryLlm: codexSummaryClient(codex, overhead),
    codex,
    overhead,
    coordinatorLine: "scripted replies, prompt sizes counted in GPT tokens",
    summaryLine: `${CODEX_MODEL} via codex exec (ChatGPT subscription)`,
    countsLine: `GPT tokens. Every request: offline estimate × ${ratio.toFixed(3)}, the GPT/estimate ratio measured through Codex on two calibration texts. Every ${SAMPLE_EVERY}th turn one request per arm is measured directly: Codex input_tokens minus Codex's own fixed overhead of ${overhead} tokens`,
  };
}

function setupOffline(): Setup {
  return {
    mode: "offline",
    count: offlineCounter(),
    summaryLlm: null,
    codex: null,
    overhead: 0,
    coordinatorLine: MODEL,
    summaryLine: "offline extractive stand-in",
    countsLine: "offline estimate (CJK 1/char, other 3.5 chars/token) — not for quoting",
  };
}

/** Real GPT counts for the sampled requests of the two arms the headline compares. */
async function measureSamples(setup: Setup, arms: Array<{ records: RequestRecord[] }>) {
  for (const [index, arm] of arms.entries()) {
    for (const record of arm.records) {
      if (record.sample === undefined) continue;
      if (setup.codex && index !== 1) {
        record.measuredTokens = await setup.codex.countTokens(record.sample, setup.overhead);
        console.error(`measured ${record.arm} turn ${record.turn}: ${record.measuredTokens}`);
      }
      delete record.sample;
    }
  }
}

async function main() {
  const script = buildScript(TURNS);
  let setup = setupOffline();
  if (useApi) setup = await setupApi();
  else if (useCodex) setup = await setupCodex(script);
  const { count, summaryLlm, mode } = setup;

  const arms = [];
  for (const arm of ["none", "trim", "compaction"] as const)
    arms.push(await runArm(arm, script, count, summaryLlm));
  await measureSamples(setup, arms);
  const [none, trim, compaction] = arms.map((arm) => arm.result) as [
    ArmResult,
    ArmResult,
    ArmResult,
  ];

  const measured = setup.codex ? measuredTable(arms[0]!.records, arms[2]!.records) : [];
  const header = [
    `# Coordinator context benchmark (${mode})`,
    "",
    `- Date: ${new Date().toISOString()}`,
    `- Conversation: ${TURNS} turns (${TURNS / 2} user requests, ${TURNS / 2} thread reports), ${none.requests} coordinator model requests per arm`,
    `- Coordinator model: ${setup.coordinatorLine}; summary model: ${setup.summaryLine}`,
    `- Token counts: ${setup.countsLine}`,
    `- Compaction: budget ${BUDGET} tokens, keep ${KEEP_TURNS} recent turns`,
    "",
    "| arm | mean prompt tokens / request | mean, last 20 turns | p95 | max | total prompt tokens | compactions | summary-model tokens in / out |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...[none, trim, compaction].map(
      (arm) =>
        `| ${arm.arm} | ${arm.meanPromptTokens} | ${arm.meanLast20Turns} | ${arm.p95PromptTokens} | ${arm.maxPromptTokens} | ${arm.totalPromptTokens} | ${arm.compactions} | ${arm.summaryPromptTokens} / ${arm.summaryOutputTokens} |`,
    ),
    "",
    `Compaction vs none: mean prompt per request ${pct(compaction.meanPromptTokens, none.meanPromptTokens)}; last 20 turns ${pct(compaction.meanLast20Turns, none.meanLast20Turns)}; total input incl. summary-model calls ${pct(compaction.totalPromptTokens + compaction.summaryPromptTokens, none.totalPromptTokens)}.`,
    `Compaction vs trim (previous behaviour): last 20 turns ${pct(compaction.meanLast20Turns, trim.meanLast20Turns)}, max ${pct(compaction.maxPromptTokens, trim.maxPromptTokens)}. Trim keeps no summary, so what it drops is lost to the model.`,
    "",
    ...measured,
    "## Final summary.md (compaction arm)",
    "",
    "```",
    arms[2]!.summaryText.trim(),
    "```",
    "",
    "## Final memory.md (compaction arm)",
    "",
    "```",
    arms[2]!.memoryText.trim() || "(empty)",
    "```",
  ].join("\n");

  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "results");
  await mkdir(dir, { recursive: true });
  const stamp = new Date().toISOString().slice(0, 10);
  await writeFile(path.join(dir, `${mode}-${stamp}.md`), `${header}\n`);
  await writeFile(
    path.join(dir, `${mode}-${stamp}.json`),
    JSON.stringify(
      {
        mode,
        turns: TURNS,
        budget: BUDGET,
        keepTurns: KEEP_TURNS,
        model: MODEL,
        summaryModel: SUMMARY,
        arms: arms.map((arm) => arm.result),
        requests: arms.flatMap((arm) => arm.records),
      },
      null,
      1,
    ),
  );
  console.log(header);
}

await main();
