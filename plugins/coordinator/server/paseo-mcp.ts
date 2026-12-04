import type { ProviderMcpServerConfig } from "@getpaseo/plugin/server/provider";

/**
 * A minimal MCP client for the Paseo server Paseo hands every agent in `config.mcpServers.paseo`.
 * Its URL carries `?callerAgentId=<coordinator>`, so every call runs as the coordinator agent:
 * agents it creates become its children and their finish notifications come back to it.
 *
 * Streamable HTTP only (what Paseo serves): JSON-RPC over POST, answered as JSON or as SSE.
 */

export interface PaseoTools {
  /** Calls a Paseo tool and returns its structured content (or its text when it has none). */
  call(name: string, args: Record<string, unknown>): Promise<unknown>;
  /** The coordinator's own Paseo agent id, read from the MCP URL. */
  readonly callerAgentId: string | null;
}

export class PaseoToolError extends Error {
  constructor(
    readonly tool: string,
    message: string,
  ) {
    super(`${tool}: ${message}`);
    this.name = "PaseoToolError";
  }
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id?: number | string | null;
  result?: unknown;
  error?: { code: number; message: string };
}

interface ToolCallResult {
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: unknown;
  isError?: boolean;
}

function readSse(body: string): JsonRpcResponse[] {
  const messages: JsonRpcResponse[] = [];
  for (const event of body.split(/\r?\n\r?\n/)) {
    const data = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n");
    if (data) messages.push(JSON.parse(data) as JsonRpcResponse);
  }
  return messages;
}

export function createPaseoTools(
  config: ProviderMcpServerConfig | undefined,
  fetchImpl: typeof fetch = fetch,
): PaseoTools | null {
  if (!config || config.type === "stdio") return null;
  const url = config.url;
  const baseHeaders = config.headers ?? {};
  let callerAgentId: string | null = null;
  try {
    callerAgentId = new URL(url).searchParams.get("callerAgentId");
  } catch {
    callerAgentId = null;
  }
  let sessionId: string | null = null;
  let initialized: Promise<void> | null = null;
  let nextId = 1;

  async function post(message: Record<string, unknown>): Promise<JsonRpcResponse | null> {
    const headers: Record<string, string> = {
      ...baseHeaders,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    if (sessionId) headers["mcp-session-id"] = sessionId;
    const response = await fetchImpl(url, {
      method: "POST",
      headers,
      body: JSON.stringify(message),
    });
    const returnedSession = response.headers.get("mcp-session-id");
    if (returnedSession) sessionId = returnedSession;
    const text = await response.text();
    if (!response.ok) throw new Error(`Paseo MCP HTTP ${response.status}: ${text.slice(0, 300)}`);
    if (!("id" in message) || !text.trim()) return null;
    const type = response.headers.get("content-type") ?? "";
    const replies = type.includes("text/event-stream")
      ? readSse(text)
      : [JSON.parse(text) as JsonRpcResponse];
    return replies.find((reply) => reply.id === message.id) ?? null;
  }

  async function request(method: string, params: Record<string, unknown>): Promise<unknown> {
    const id = nextId++;
    const reply = await post({ jsonrpc: "2.0", id, method, params });
    if (!reply) throw new Error(`Paseo MCP sent no reply to ${method}`);
    if (reply.error) throw new Error(`Paseo MCP ${method} failed: ${reply.error.message}`);
    return reply.result;
  }

  function ensureInitialized(): Promise<void> {
    initialized ??= (async () => {
      await request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "paseo-coordinator", version: "0.1.0" },
      });
      await post({ jsonrpc: "2.0", method: "notifications/initialized" });
    })().catch((error: unknown) => {
      initialized = null;
      throw error;
    });
    return initialized;
  }

  return {
    callerAgentId,
    async call(name, args) {
      await ensureInitialized();
      const result = (await request("tools/call", { name, arguments: args })) as ToolCallResult;
      const text = (result.content ?? [])
        .filter((part) => part.type === "text" && typeof part.text === "string")
        .map((part) => part.text)
        .join("\n");
      if (result.isError) throw new PaseoToolError(name, text || "tool failed");
      return result.structuredContent ?? text;
    },
  };
}
