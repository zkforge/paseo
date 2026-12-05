import type { PluginServerContext } from "@getpaseo/plugin/server";
import { approvesPluginTool, pluginToolInRequest } from "./server/auto-approve.js";
import {
  createHostedCoordinatorTools,
  hostedCoordinatorFor,
  hostedThreadOf,
  renderHostedSystemPrompt,
  wakeCoordinator,
} from "./server/hosted-coordinator.js";
import { afterHostedCoordinatorTurn } from "./server/handoff.js";
import { ProjectStore } from "./server/project-store.js";
import { createCoordinatorProvider } from "./server/provider.js";
import { resolveSettings } from "./server/settings.js";
import { createThreadTools, threadLabels } from "./server/thread-tools.js";
import {
  handleCreateCoordinator,
  handleGetBoard,
  handleGetContext,
  handleListChanges,
  handleListFiles,
  handleListProjects,
  handleSaveInstructions,
  handleReadFile,
  handleSaveMemory,
  handleSaveSummary,
  handleSetThreadResolved,
} from "./server/ui-handlers.js";
import {
  createCoordinator,
  getBoard,
  getContext,
  listChanges,
  listFiles,
  listProjects,
  readFile,
  saveInstructions,
  saveMemory,
  saveSummary,
  setThreadResolved,
} from "./shared/ui-rpc.js";

const TURN_EVENTS = {
  completed: "finished",
  failed: "errored",
  canceled: "canceled",
} as const;

export default function contribute(server: PluginServerContext) {
  server.registerProvider(createCoordinatorProvider());

  // The project screen, board and context tab (client/).
  server.handle(listProjects, handleListProjects);
  server.handle(getBoard, handleGetBoard);
  server.handle(setThreadResolved, handleSetThreadResolved);
  server.handle(getContext, handleGetContext);
  server.handle(saveInstructions, handleSaveInstructions);
  server.handle(saveMemory, handleSaveMemory);
  server.handle(saveSummary, handleSaveSummary);
  server.handle(createCoordinator, handleCreateCoordinator);
  server.handle(listFiles, handleListFiles);
  server.handle(readFile, handleReadFile);
  server.handle(listChanges, handleListChanges);

  const removers = [
    // An existing agent labelled coord.role=coordinator becomes a coordinator: it gets the
    // coordinator instructions and tools. Threads (coord.* labels) get the shared-memory tools and
    // report_status. Returning nothing leaves every other agent unchanged.
    server.addHook("agent.open.before", async ({ request }) => {
      const home = resolveSettings(request.env).home;
      const coordinator = hostedCoordinatorFor({ ...request, home });
      if (coordinator) {
        const store = new ProjectStore(home, coordinator.projectKey);
        // Records the project's directory so the project list can name it.
        await store.ensure(request.cwd);
        const rules = await store.readInstructions();
        return {
          ...request,
          appendSystemPrompt: [
            ...(request.appendSystemPrompt ?? []),
            renderHostedSystemPrompt(rules),
          ],
          tools: [...request.tools, ...createHostedCoordinatorTools({ home, coordinator })],
        };
      }
      const thread = threadLabels(request.labels);
      if (!thread) return;
      const tools = createThreadTools({ home, ...thread });
      return { ...request, tools: [...request.tools, ...tools] };
    }),

    // Wake a hosted coordinator when one of its threads ends a turn or asks for permission.
    server.addHook("agent.turn.after", async ({ agent, turnId, outcome }, { paseo }) => {
      const thread = hostedThreadOf(agent.metadata);
      if (!thread) {
        // A hosted coordinator: record its context size and hand off to a fresh agent when full.
        if (agent.provider === "coordinator" || agent.provider.startsWith("coordinator/")) return;
        const labels = (await paseo.agents.ref(agent.id).refresh())?.agent.labels ?? {};
        const settings = resolveSettings();
        const coordinator = hostedCoordinatorFor({ ...agent, labels, home: settings.home });
        if (!coordinator) return;
        await afterHostedCoordinatorTurn({
          paseo,
          store: new ProjectStore(settings.home, coordinator.projectKey),
          agentId: agent.id,
          renewTokens: settings.renewTokens,
        });
        return;
      }
      await wakeCoordinator({
        home: resolveSettings().home,
        paseo,
        thread,
        threadAgentId: agent.id,
        event: TURN_EVENTS[outcome.kind],
        detail:
          outcome.kind === "failed" ? `The turn failed: ${outcome.error.message}` : { turnId },
      });
    }),

    server.addHook("agent.permission.before", async ({ agent, request }, { paseo }) => {
      // Codex asks before every MCP call, including the plugin's own tools on Paseo's server.
      // Answer those for threads and coordinators so the user only sees real decisions.
      const tool = pluginToolInRequest(request);
      if (tool) {
        const handle = paseo.agents.ref(agent.id);
        const labels = (await handle.refresh())?.agent.labels ?? {};
        if (approvesPluginTool({ tool, labels, metadata: agent.metadata })) {
          await handle.respondToPermission({
            requestId: request.id,
            response: { behavior: "allow" },
          });
          return;
        }
      }
      const thread = hostedThreadOf(agent.metadata);
      if (!thread) return;
      await wakeCoordinator({
        home: resolveSettings().home,
        paseo,
        thread,
        threadAgentId: agent.id,
        event: "permission-required",
        detail: `The thread asks permission for ${request.title ?? request.name}. The user must answer it in the thread.`,
      });
    }),
  ];

  return () => {
    for (const remove of removers) remove();
  };
}
