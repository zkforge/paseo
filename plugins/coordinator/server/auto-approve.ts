import { COORDINATOR_TOOL_DEFINITIONS, THREAD_LABELS } from "./coordinator-tools.js";
import { COORDINATOR_ROLE, hostedThreadOf } from "./hosted-coordinator.js";
import { THREAD_TOOL_NAMES } from "./thread-tools.js";

/** The fields of a Paseo permission request this module reads. */
interface PermissionRequest {
  name: string;
  description?: string | null;
  metadata?: Readonly<Record<string, unknown>> | null;
}

/** The server name Paseo gives its own MCP server, which carries the plugin's agent tools. */
const PASEO_MCP_SERVER = "paseo";
/** Codex asks `Allow the paseo MCP server to run tool "report_status"?` before an MCP call. */
const CODEX_TOOL_PATTERN = /run tool "([^"]+)"/;

const COORDINATOR_TOOL_NAMES: ReadonlySet<string> = new Set(
  COORDINATOR_TOOL_DEFINITIONS.map((tool) => tool.name),
);

/**
 * The plugin tool a Codex MCP approval asks about, or null when the request is anything else.
 * Only Paseo's own MCP server counts: another server's tool of the same name still asks the user.
 */
export function pluginToolInRequest(request: PermissionRequest): string | null {
  if (request.name !== "CodexMcpElicitation") return null;
  if (request.metadata?.serverName !== PASEO_MCP_SERVER) return null;
  return CODEX_TOOL_PATTERN.exec(request.description ?? "")?.[1] ?? null;
}

/**
 * Whether the plugin approves this call without asking the user: a thread calling its own
 * thread tools, or a coordinator calling the coordinator tools. These tools only touch the
 * project's files under the plugin's data folder and the threads the coordinator opened, which
 * the user already asked for by talking to the coordinator.
 */
export function approvesPluginTool(input: {
  tool: string;
  labels: Readonly<Record<string, string>>;
  metadata: Readonly<Record<string, unknown>>;
}): boolean {
  if (input.labels[THREAD_LABELS.role] === COORDINATOR_ROLE) {
    return COORDINATOR_TOOL_NAMES.has(input.tool);
  }
  const isThread = Boolean(input.labels[THREAD_LABELS.project]) || hostedThreadOf(input.metadata);
  return Boolean(isThread) && THREAD_TOOL_NAMES.has(input.tool);
}
