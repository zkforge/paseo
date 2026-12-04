import type { Effort } from "./settings.js";

/**
 * The Claude Messages API, called over HTTP.
 *
 * Paseo plugins may import only host modules, zod and Node built-ins (docs/plugins.md, "Built-in
 * plugins"), so the coordinator speaks to POST /v1/messages with `fetch` instead of bundling the
 * Anthropic SDK. Everything goes through the `LlmClient` interface so tests swap in a scripted
 * model.
 */

export interface TextBlock {
  type: "text";
  text: string;
}
export interface ToolUseBlock {
  type: "tool_use";
  id: string;
  name: string;
  input: Record<string, unknown>;
}
export interface ToolResultBlock {
  type: "tool_result";
  tool_use_id: string;
  content: string;
  is_error?: boolean;
}
/** Thinking and any block kind this file does not name: passed back to the API unchanged. */
export interface OpaqueBlock {
  type: string;
  [key: string]: unknown;
}

export type ContentBlock = TextBlock | ToolUseBlock | ToolResultBlock | OpaqueBlock;

export interface ChatMessage {
  role: "user" | "assistant";
  content: string | ContentBlock[];
}

export interface ToolDefinition {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

export interface LlmRequest {
  model: string;
  system: string;
  messages: ChatMessage[];
  tools: ToolDefinition[];
  /** Omitted: the model's default effort. */
  effort?: Effort;
  /** Defaults to 16000. */
  maxTokens?: number;
  signal?: AbortSignal;
}

export interface LlmResponse {
  content: ContentBlock[];
  stop_reason: string | null;
  usage?: LlmUsage;
  stop_details?: { category?: string | null; explanation?: string } | null;
}

/** Uncached input, cache reads and cache writes add up to the whole prompt the model read. */
export interface LlmUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

/** Every input token of one request, cached or not: the size of the prompt the model read. */
export function promptTokens(usage: LlmUsage | undefined): number {
  return (
    (usage?.input_tokens ?? 0) +
    (usage?.cache_read_input_tokens ?? 0) +
    (usage?.cache_creation_input_tokens ?? 0)
  );
}

export interface LlmClient {
  createMessage(request: LlmRequest): Promise<LlmResponse>;
}

export class LlmApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`Claude API returned HTTP ${status}: ${body.slice(0, 500)}`);
    this.name = "LlmApiError";
  }
}

export function isToolUse(block: ContentBlock): block is ToolUseBlock {
  return block.type === "tool_use";
}

export function isText(block: ContentBlock): block is TextBlock {
  return block.type === "text" && typeof (block as TextBlock).text === "string";
}

const RETRYABLE = new Set([408, 409, 429, 500, 502, 503, 504, 529]);

export function createAnthropicClient(options: {
  apiKey: string;
  baseUrl: string;
  fallbacks: boolean;
  fetchImpl?: typeof fetch;
}): LlmClient {
  const fetchImpl = options.fetchImpl ?? fetch;
  return {
    async createMessage(request) {
      const body: Record<string, unknown> = {
        model: request.model,
        max_tokens: request.maxTokens ?? 16000,
        // Stable first, so the system prompt and tool list stay a cacheable prefix.
        system: [{ type: "text", text: request.system, cache_control: { type: "ephemeral" } }],
        messages: request.messages,
        cache_control: { type: "ephemeral" },
      };
      if (request.tools.length > 0) body.tools = request.tools;
      if (request.effort) body.output_config = { effort: request.effort };
      const headers: Record<string, string> = {
        "content-type": "application/json",
        "x-api-key": options.apiKey,
        "anthropic-version": "2026-10-21",
      };
      if (options.fallbacks) {
        // On a policy decline the API reruns the request on a fallback model it picks per category.
        headers["anthropic-beta"] = "server-side-fallback-2026-07-01";
        body.fallbacks = "default";
      }
      let attempt = 0;
      for (;;) {
        const response = await fetchImpl(`${options.baseUrl}/v1/messages`, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          signal: request.signal,
        });
        if (response.ok) return (await response.json()) as LlmResponse;
        const text = await response.text();
        attempt += 1;
        if (!RETRYABLE.has(response.status) || attempt > 3)
          throw new LlmApiError(response.status, text);
        const retryAfter = Number(response.headers.get("retry-after"));
        const delayMs =
          Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 1000 * 2 ** attempt;
        await new Promise((resolve) => setTimeout(resolve, Math.min(delayMs, 30_000)));
      }
    },
  };
}
