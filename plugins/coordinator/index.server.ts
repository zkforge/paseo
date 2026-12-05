import type { PluginServerContext } from "@getpaseo/plugin/server";
import { approvesPluginTool, pluginToolInRequest } from "./server/auto-approve.js";
import type { PluginHookAgent } from "@getpaseo/plugin/server";
import { THREAD_LABELS } from "./server/coordinator-tools.js";
import {
  createHostedCoordinatorTools,
  hostedCoordinatorFor,
  hostedThreadOf,
  hostedTurnTrust,
  renderHostedSystemPrompt,
  reportThreadEvent,
} from "./server/hosted-coordinator.js";
import { afterHostedCoordinatorTurn } from "./server/handoff.js";
import { InboxRouter } from "./server/inbox.js";
import type { HostedThreadMetadata } from "./server/paseo-api-tools.js";
import { ProjectStore } from "./server/project-store.js";
import { createCoordinatorProvider } from "./server/provider.js";
import { inboxSettings, resolveSettings } from "./server/settings.js";
import { createThreadTools, threadLabels } from "./server/thread-tools.js";
import {
  handleAnswerDecision,
  handleCreateCoordinator,
  handleGetDecision,
  handlePresencePing,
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
  answerDecision,
  createCoordinator,
  getDecision,
  presencePing,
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

/** How often held events are re-checked for batch timeouts and away catch-ups. */
const INBOX_TICK_MS = 30_000;
const RECORD_WAIT_MS = 250;
const RECORD_WAIT_ATTEMPTS = 40;

type PaseoApi = Parameters<Parameters<PluginServerContext["handle"]>[1]>[1]["paseo"];

/**
 * The thread an agent is, for either kind of coordinator: hosted threads carry it in metadata,
 * threads the API coordinator opened over MCP carry coord.* labels and a record on disk.
 */
async function threadOf(
  agent: PluginHookAgent,
  paseo: PaseoApi,
  home: string,
): Promise<HostedThreadMetadata | null> {
  const hosted = hostedThreadOf(agent.metadata);
  if (hosted) return hosted;
  if (agent.provider === "coordinator" || agent.provider.startsWith("coordinator/")) return null;
  const labels = (await paseo.agents.ref(agent.id).refresh())?.agent.labels ?? {};
  const projectKey = labels[THREAD_LABELS.project];
  const threadId = labels[THREAD_LABELS.thread];
  if (!projectKey || !threadId) return null;
  // create_thread writes the record once create_agent returns; a fast first turn can end first.
  const store = new ProjectStore(home, projectKey);
  let record = await store.getThread(threadId).catch(() => null);
  for (let attempt = 0; !record && attempt < RECORD_WAIT_ATTEMPTS; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, RECORD_WAIT_MS));
    record = await store.getThread(threadId).catch(() => null);
  }
  const coordinatorAgentId = record?.coordinatorAgentId ?? agent.parentAgentId;
  if (!record || !coordinatorAgentId) return null;
  return { projectKey, threadId, coordinatorAgentId, title: record.title };
}

export default function contribute(server: PluginServerContext) {
  const router = new InboxRouter({
    home: () => resolveSettings().home,
    settings: () => inboxSettings(resolveSettings()),
    notifications: server.notifications,
  });
  server.registerProvider(createCoordinatorProvider({ inbox: router }));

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
  server.handle(presencePing, (input, context) => handlePresencePing(router, input, context));
  server.handle(getDecision, handleGetDecision);
  server.handle(answerDecision, (input, context) => handleAnswerDecision(router, input, context));

  // Batch timeouts and away catch-ups need a clock; events and page heartbeats also re-check.
  const tick = setInterval(() => void router.tick().catch(() => undefined), INBOX_TICK_MS);
  tick.unref?.();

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

    // A hosted coordinator whose turn the user started is a sign of the user: deliver what was
    // held while they were away. (The API coordinator does this inside its own turn.)
    server.addHook("agent.turn.before", async ({ agent }, { paseo }) => {
      router.remember(paseo);
      if (hostedThreadOf(agent.metadata)) return;
      if (agent.provider === "coordinator" || agent.provider.startsWith("coordinator/")) return;
      const labels = (await paseo.agents.ref(agent.id).refresh())?.agent.labels ?? {};
      const coordinator = hostedCoordinatorFor({ ...agent, labels, home: resolveSettings().home });
      if (!coordinator) return;
      if ((await hostedTurnTrust(paseo, agent.id).catch(() => "relay")) !== "principal") return;
      await router.touch({ projectKey: coordinator.projectKey, source: "message", paseo });
    }),

    // A thread ended a turn: hand the event to the inbox, which decides when its coordinator
    // hears about it. Covers threads of both kinds of coordinator.
    server.addHook("agent.turn.after", async ({ agent, turnId, outcome }, { paseo }) => {
      router.remember(paseo);
      const settings = resolveSettings();
      const thread = await threadOf(agent, paseo, settings.home);
      if (!thread) {
        // A hosted coordinator: record its context size and hand off to a fresh agent when full.
        if (agent.provider === "coordinator" || agent.provider.startsWith("coordinator/")) return;
        const labels = (await paseo.agents.ref(agent.id).refresh())?.agent.labels ?? {};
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
      await reportThreadEvent({
        router,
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
      router.remember(paseo);
      const thread = await threadOf(agent, paseo, resolveSettings().home);
      if (!thread) return;
      await reportThreadEvent({
        router,
        paseo,
        thread,
        threadAgentId: agent.id,
        event: "permission-required",
        detail: `The thread asks permission for ${request.title ?? request.name}. The user must answer it in the thread.`,
      });
    }),
  ];

  return () => {
    clearInterval(tick);
    for (const remove of removers) remove();
  };
}
