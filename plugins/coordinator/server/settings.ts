import type { ProviderModel } from "@getpaseo/plugin/server/provider";
import os from "node:os";
import path from "node:path";

export const DEFAULT_MODEL = "claude-opus-5-5";
/** Cheap and fast: writes the rolling summary when the transcript is compacted. */
export const SUMMARY_MODEL = "claude-haiku-5-5";

export const COORDINATOR_MODELS: ProviderModel[] = [
  { id: "claude-opus-5-5", label: "Claude Opus 5.5", isDefault: true },
  { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
  { id: "claude-haiku-5-5", label: "Claude Haiku 5.5" },
];

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

/** Everything the coordinator reads from its environment, resolved once per session. */
export interface CoordinatorSettings {
  apiKey: string | undefined;
  baseUrl: string;
  /** Stores per-project rules, memory, thread records and the coordinator transcript. */
  home: string;
  effort: Effort;
  /** Server-side refusal fallbacks (`fallbacks: "default"`). Off with COORDINATOR_FALLBACKS=off. */
  fallbacks: boolean;
  /** Start a fresh model conversation once the transcript holds this many messages. */
  maxTranscriptMessages: number;
  /**
   * Prompt size, in tokens, past which the oldest turns are folded into the rolling summary
   * before the next turn. `0` turns compaction off.
   */
  contextBudget: number;
  /** User turns kept verbatim after a compaction. */
  keepRecentTurns: number;
  /** The cheap model that writes the rolling summary and picks out lasting memory. */
  summaryModel: string;
  /** memory.md is asked to stay under this many characters. */
  memoryMaxChars: number;
  /**
   * A coordinator on an existing agent hands off to a fresh agent once its context holds this many
   * tokens. `0` turns the hand-off off.
   */
  renewTokens: number;
  /** No message, click or open project page for this many minutes means the user is away. */
  awayMinutes: number;
  /** A batched report waits at most this long for the batch's other threads to settle. */
  batchMinutes: number;
  /** While the user is away, one catch-up digest after this many minutes; 0 = only on return. */
  catchUpMinutes: number;
}

const EFFORTS: ReadonlySet<string> = new Set<Effort>(["low", "medium", "high", "xhigh", "max"]);

/** `env` is the session's env from Paseo; it wins over the plugin process env. */
export function resolveSettings(env: Readonly<Record<string, string>> = {}): CoordinatorSettings {
  const read = (key: string): string | undefined => {
    const value = env[key] ?? process.env[key];
    return value && value.trim() ? value.trim() : undefined;
  };
  const effort = read("COORDINATOR_EFFORT");
  const maxMessages = Number(read("COORDINATOR_MAX_TRANSCRIPT_MESSAGES") ?? "240");
  const count = (key: string, fallback: number, min = 0): number => {
    const value = Number(read(key) ?? fallback);
    return Number.isFinite(value) && value >= min ? Math.floor(value) : fallback;
  };
  return {
    apiKey: read("ANTHROPIC_API_KEY"),
    baseUrl: (read("ANTHROPIC_BASE_URL") ?? "https://api.anthropic.com").replace(/\/+$/, ""),
    home: read("COORDINATOR_HOME") ?? path.join(os.homedir(), ".paseo-coordinator"),
    effort: effort && EFFORTS.has(effort) ? (effort as Effort) : "high",
    fallbacks: read("COORDINATOR_FALLBACKS") !== "off",
    maxTranscriptMessages: Number.isFinite(maxMessages) && maxMessages >= 20 ? maxMessages : 240,
    contextBudget: count("COORDINATOR_CONTEXT_BUDGET", 24_000),
    keepRecentTurns: count("COORDINATOR_KEEP_TURNS", 6, 1),
    summaryModel: read("COORDINATOR_SUMMARY_MODEL") ?? SUMMARY_MODEL,
    memoryMaxChars: count("COORDINATOR_MEMORY_MAX_CHARS", 3000, 500),
    renewTokens: count("COORDINATOR_RENEW_TOKENS", 120_000),
    awayMinutes: count("COORDINATOR_AWAY_MINUTES", 30, 1),
    batchMinutes: count("COORDINATOR_BATCH_MINUTES", 10),
    catchUpMinutes: count("COORDINATOR_CATCHUP_MINUTES", 120),
  };
}

export function inboxSettings(settings: CoordinatorSettings) {
  return {
    awayMs: settings.awayMinutes * 60_000,
    batchMs: settings.batchMinutes * 60_000,
    catchUpMs: settings.catchUpMinutes * 60_000,
  };
}
