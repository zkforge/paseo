import type { AgentToolContext } from "@getpaseo/plugin/server";
import type { PaseoTools } from "./paseo-mcp.js";
import { PaseoToolError } from "./paseo-mcp.js";

type PaseoApi = AgentToolContext["paseo"];
type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

/** Metadata key on a thread opened by a coordinator that runs on an existing agent. */
export const HOSTED_THREAD_METADATA = "coordinator.thread";

export interface HostedThreadMetadata {
  projectKey: string;
  threadId: string;
  coordinatorAgentId: string;
  title: string;
}

/**
 * The Paseo tools the coordinator tools need, served from the plugin's Paseo API instead of the
 * agent-scoped MCP server.
 *
 * A coordinator that runs on an existing agent (Claude Code, Codex, …) calls the coordinator tools
 * as plugin agent tools, so the plugin acts for it here: children are created with that agent as
 * their parent and carry {@link HOSTED_THREAD_METADATA}, which is how the plugin's turn and
 * permission hooks know whom to wake. Paseo itself only sends finish notifications for children
 * created over MCP, so the hooks in `hosted-coordinator.ts` stand in for them.
 *
 * Results use the same shapes as the MCP tools, so `coordinator-tools.ts` reads both alike.
 */
export function createPaseoApiTools(input: {
  paseo: PaseoApi;
  coordinatorAgentId: string;
  cwd: string;
}): PaseoTools {
  const { paseo, coordinatorAgentId } = input;

  const handlers: Record<string, (args: Record<string, unknown>) => Promise<unknown>> = {
    async list_models(args) {
      const result = await paseo.providers.listModels(String(args.provider), { cwd: input.cwd });
      if (result.error) throw new Error(result.error);
      return { models: result.models ?? [] };
    },

    async inspect_provider(args) {
      const result = await paseo.providers.listModes(String(args.provider), {
        cwd: String(args.cwd ?? input.cwd),
      });
      if (result.error) throw new Error(result.error);
      return { modes: result.modes ?? [] };
    },

    async create_workspace(args) {
      const path = String(args.path ?? input.cwd);
      const title = typeof args.title === "string" ? args.title : undefined;
      const workspace = await paseo.workspaces.create({
        source:
          args.isolation === "worktree"
            ? { kind: "worktree", cwd: path, action: "branch-off" }
            : { kind: "directory", path },
        callerAgentId: coordinatorAgentId,
        ...(title ? { title } : {}),
      });
      return { workspaceId: workspace.id };
    },

    async create_agent(args) {
      const labels = (args.labels ?? {}) as Record<string, string>;
      const settings = (args.settings ?? {}) as { modeId?: string };
      const title = String(args.title ?? "Thread");
      const threadId = labels["coord.thread"] ?? "";
      const metadata: Record<string, JsonValue> = {
        [HOSTED_THREAD_METADATA]: {
          projectKey: labels["coord.project"] ?? "",
          threadId,
          coordinatorAgentId,
          title,
        } satisfies HostedThreadMetadata,
      };
      const options = {
        config: {
          provider: String(args.provider),
          ...(settings.modeId ? { modeId: settings.modeId } : {}),
        },
        parent: coordinatorAgentId,
        title,
        prompt: String(args.initialPrompt ?? ""),
        labels,
        metadata,
      };
      const workspaceId = typeof args.workspaceId === "string" ? args.workspaceId : undefined;
      const handle = workspaceId
        ? await paseo.workspaces.ref(workspaceId).agents.create(options)
        : await paseo.agents.create({ ...options, cwd: input.cwd });
      const snapshot = handle.current() ?? (await handle.refresh())?.agent ?? null;
      return {
        agentId: handle.id,
        ...(snapshot?.workspaceId ? { workspaceId: snapshot.workspaceId } : {}),
      };
    },

    async send_agent_prompt(args) {
      const behavior = args.activeTurnBehavior;
      await paseo.agents.ref(String(args.agentId)).send(String(args.prompt), {
        sourceAgentId: coordinatorAgentId,
        ...(behavior === "queue" || behavior === "steer" || behavior === "interrupt"
          ? { activeTurnBehavior: behavior }
          : {}),
      });
      return { ok: true };
    },

    async get_agent_status(args) {
      const result = await paseo.agents.ref(String(args.agentId)).refresh();
      if (!result) throw new Error(`Agent ${String(args.agentId)} not found`);
      const agent = result.agent;
      return {
        status: agent.status,
        snapshot: {
          pendingPermissions: agent.pendingPermissions,
          ...(agent.lastError ? { lastError: agent.lastError } : {}),
        },
      };
    },

    async get_agent_activity(args) {
      const limit = typeof args.limit === "number" ? args.limit : 15;
      const page = await paseo.agents
        .ref(String(args.agentId))
        .timeline.refetch({ direction: "tail", limit });
      return { content: page.entries.map(({ item }) => describeItem(item)).join("\n") };
    },
  };

  return {
    callerAgentId: coordinatorAgentId,
    async call(name, args) {
      const handler = handlers[name];
      if (!handler) throw new PaseoToolError(name, "not available to a hosted coordinator");
      try {
        return await handler(args);
      } catch (error) {
        if (error instanceof PaseoToolError) throw error;
        throw new PaseoToolError(name, error instanceof Error ? error.message : String(error));
      }
    },
  };
}

interface TimelineItemLike {
  type: string;
  text?: unknown;
  message?: unknown;
  name?: unknown;
}

/** One line per timeline item, the way `get_agent_activity` reads to the model. */
export function describeItem(item: TimelineItemLike): string {
  if (typeof item.text === "string") return `${item.type}: ${item.text}`;
  if (typeof item.message === "string") return `${item.type}: ${item.message}`;
  if (typeof item.name === "string") return `${item.type}: ${item.name}`;
  return item.type;
}
