import type { ProviderModel } from "@getpaseo/plugin/server/provider";
import os from "node:os";
import path from "node:path";

export const DEFAULT_MODEL = "claude-opus-5-5";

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
  return {
    apiKey: read("ANTHROPIC_API_KEY"),
    baseUrl: (read("ANTHROPIC_BASE_URL") ?? "https://api.anthropic.com").replace(/\/+$/, ""),
    home: read("COORDINATOR_HOME") ?? path.join(os.homedir(), ".paseo-coordinator"),
    effort: effort && EFFORTS.has(effort) ? (effort as Effort) : "high",
    fallbacks: read("COORDINATOR_FALLBACKS") !== "off",
    maxTranscriptMessages: Number.isFinite(maxMessages) && maxMessages >= 20 ? maxMessages : 240,
  };
}
