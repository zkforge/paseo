import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createCoordinatorProvider } from "./server/provider.js";
import { resolveSettings } from "./server/settings.js";
import { createThreadTools, threadLabels } from "./server/thread-tools.js";

export default function contribute(server: PluginServerContext) {
  server.registerProvider(createCoordinatorProvider());

  // Threads the coordinator opened carry coord.* labels: give them the shared-memory tools and
  // report_status. Returning nothing leaves every other agent unchanged.
  const removeHook = server.addHook("agent.open.before", async ({ request }) => {
    const thread = threadLabels(request.labels);
    if (!thread) return;
    const tools = createThreadTools({ home: resolveSettings(request.env).home, ...thread });
    return { ...request, tools: [...request.tools, ...tools] };
  });

  return () => {
    removeHook();
  };
}
