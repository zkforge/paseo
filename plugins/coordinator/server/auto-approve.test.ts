import { describe, expect, test } from "vitest";
import { approvesPluginTool, pluginToolInRequest } from "./auto-approve.js";

function codexApproval(server: string, tool: string) {
  return {
    name: "CodexMcpElicitation",
    description: `Allow the ${server} MCP server to run tool "${tool}"?`,
    metadata: { serverName: server },
  };
}

describe("plugin tool approvals", () => {
  test("reads the tool from a Codex approval on Paseo's MCP server only", () => {
    expect(pluginToolInRequest(codexApproval("paseo", "report_status"))).toBe("report_status");
    expect(pluginToolInRequest(codexApproval("github", "report_status"))).toBeNull();
    expect(
      pluginToolInRequest({ name: "Bash", description: 'run tool "report_status"', metadata: {} }),
    ).toBeNull();
  });

  test("a thread may call its own tools, not the coordinator's", () => {
    const labels = { "coord.project": "demo", "coord.thread": "t1" };
    expect(approvesPluginTool({ tool: "report_status", labels, metadata: {} })).toBe(true);
    expect(approvesPluginTool({ tool: "create_thread", labels, metadata: {} })).toBe(false);
  });

  test("a coordinator may call the coordinator tools, and other agents ask the user", () => {
    const labels = { "coord.role": "coordinator" };
    expect(approvesPluginTool({ tool: "create_thread", labels, metadata: {} })).toBe(true);
    expect(approvesPluginTool({ tool: "speak", labels, metadata: {} })).toBe(false);
    expect(approvesPluginTool({ tool: "report_status", labels: {}, metadata: {} })).toBe(false);
  });
});
