import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, test, type Page } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import { getE2EDaemonPort } from "../support/helpers/daemon-port";
import { connectNewWorkspaceDaemonClient } from "../support/helpers/new-workspace";
import { approveClientPluginsInUi } from "../support/helpers/plugin-execution-approval";
import { seedWorkspace } from "../support/helpers/seed-client";

// The plugin process inherits the daemon's environment; keep its project files out of $HOME.
process.env.COORDINATOR_HOME ??= mkdtempSync(path.join(tmpdir(), "paseo-coordinator-e2e-"));

const PLUGIN_ID = "coordinator";
const PLUGIN_DIRECTORY = path.resolve(__dirname, "../../../../plugins/coordinator");
const MOCK = { provider: "mock/e2e-fast-stream", mode: "load-test" };

async function mcpAs(agentId: string): Promise<Client> {
  const mcp = new Client({ name: "coordinator-ui-e2e", version: "1" });
  await mcp.connect(
    new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${getE2EDaemonPort()}/mcp/agents?callerAgentId=${agentId}`),
    ),
  );
  return mcp;
}

async function call(mcp: Client, name: string, args: Record<string, unknown>): Promise<string> {
  const result = (await mcp.callTool({ name, arguments: args })) as {
    isError?: boolean;
    content: Array<{ text?: string }>;
  };
  const text = result.content.map((block) => block.text ?? "").join("\n");
  if (result.isError) throw new Error(`${name} failed: ${text}`);
  return text;
}

function side(page: Page) {
  return page.getByTestId("coordinator-project");
}

test.describe("Coordinator project screen", () => {
  test("the sidebar lists the project, the board groups its threads, and a thread opens beside the coordinator", async ({
    page,
  }, testInfo) => {
    test.setTimeout(240_000);
    await page.setViewportSize({ width: 1440, height: 900 });
    const client = await connectNewWorkspaceDaemonClient({ ownProjects: false });
    const previous = await client.getDaemonConfig();
    const workspace = await seedWorkspace({ repoPrefix: "resume-site-" });
    const projectName = path.basename(workspace.repoPath);
    try {
      await client.patchDaemonConfig({ pluginsEnabled: true });
      await client.installDirectoryPlugin(PLUGIN_DIRECTORY);

      // A mock agent made the coordinator by its label; the test calls its tools for it.
      const coordinator = await workspace.client.createAgent({
        provider: "mock",
        model: "e2e-fast-stream",
        modeId: MOCK.mode,
        cwd: workspace.repoPath,
        workspaceId: workspace.workspaceId,
        title: "总管",
        labels: { "coord.role": "coordinator" },
        initialPrompt: "帮我把个人网站改版：首页重写、补测试、调研部署方案。",
      });
      const mcp = await mcpAs(coordinator.id);
      const threads = [
        { title: "重写首页", goal: "Rewrite the landing page copy." },
        { title: "补单元测试", goal: "Add unit tests for the contact form." },
        { title: "调研部署方案", goal: "Compare two hosting options." },
      ];
      const opened: Array<{ threadId: string; agentId: string }> = [];
      for (const thread of threads) {
        opened.push(
          JSON.parse(
            await call(mcp, "create_thread", {
              ...thread,
              provider: MOCK.provider,
              mode: MOCK.mode,
            }),
          ) as { threadId: string; agentId: string },
        );
      }
      await mcp.close();
      for (const thread of opened) await workspace.client.waitForFinish(thread.agentId, 30_000);

      // One thread asks the user a question.
      const asking = await mcpAs(opened[1]!.agentId);
      await call(asking, "report_status", {
        status: "needs_input",
        summary: "表单校验要不要支持国际手机号？等你确认后继续。",
      });
      await asking.close();

      // An uncommitted file, so the Files tab has something in the tree and in the changes.
      writeFileSync(
        path.join(workspace.repoPath, "首页草稿.md"),
        "# 首页草稿\n\n五个模块：\n\n- Hero：一句话介绍\n- 项目\n",
      );

      await gotoAppShell(page);
      await approveClientPluginsInUi(page, [PLUGIN_ID]);

      await test.step("the sidebar row shows the project with its waiting count", async () => {
        const row = page.getByRole("button", { name: projectName, exact: true });
        await expect(row).toBeVisible({ timeout: 30_000 });
        await row.click();
        await expect(side(page)).toBeVisible();
      });

      await test.step("the board groups threads by what they need", async () => {
        await expect(page.getByText("等你处理 · 1")).toBeVisible({ timeout: 15_000 });
        await expect(page.getByText("空闲 · 2")).toBeVisible();
        await expect(page.getByText("在问你问题")).toBeVisible();
        await expect(page.getByTestId("coordinator-chat")).toBeVisible();
        // Wake messages render as thread cards, and summaries skip Markdown headings.
        await expect(page.getByTestId("coordinator-event-card").first()).toBeVisible();
        await expect(page.getByText("讨论串「重写首页」完成了一轮")).toBeVisible();
        await expect(side(page).getByText("## Cycle 1")).toHaveCount(0);
        await page.screenshot({ path: testInfo.outputPath("coordinator-board.png") });
      });

      await test.step("a thread opens in the side panel and can be resolved", async () => {
        await page.getByTestId(`coordinator-thread-${opened[0]!.threadId}`).click();
        await expect(page.getByTestId("coordinator-thread-view")).toBeVisible();
        await expect(page.getByTestId("coordinator-thread-chat")).toBeVisible();
        await page.screenshot({ path: testInfo.outputPath("coordinator-thread.png") });
        // The thread's own working directory, beside its chat.
        await page.getByTestId("coordinator-thread-pane-files").click();
        await expect(page.getByTestId("coordinator-files")).toBeVisible();
        await expect(page.getByTestId("coordinator-file-首页草稿.md")).toBeVisible();
        await page.getByTestId("coordinator-thread-pane-chat").click();
        await page.getByRole("button", { name: "标记为已解决" }).click();
        await expect(page.getByRole("button", { name: "重新打开" })).toBeVisible();
        await page.getByRole("button", { name: "返回讨论串列表" }).click();
        await expect(page.getByText("已解决 · 1")).toBeVisible();
        await expect(page.getByText("空闲 · 1")).toBeVisible();
      });

      await test.step("the context tab edits the project rules", async () => {
        await page.getByTestId("coordinator-tab-context").click();
        await page.getByRole("button", { name: "编辑项目规则" }).click();
        await page
          .getByRole("textbox", { name: "项目规则" })
          .fill("用中文回复，汇报控制在三句话以内。");
        await page.getByRole("button", { name: "保存" }).click();
        await expect(page.getByText("用中文回复，汇报控制在三句话以内。")).toBeVisible();
        await page.screenshot({ path: testInfo.outputPath("coordinator-context.png") });
      });

      await test.step("the context tab shows and edits the rolling summary", async () => {
        await expect(page.getByTestId("coordinator-summary")).toBeVisible();
        await expect(page.getByTestId("coordinator-context-stats")).toContainText("压缩 0 次");
        await page.getByRole("button", { name: "编辑对话摘要" }).click();
        await page
          .getByRole("textbox", { name: "对话摘要" })
          .fill(
            "- 用户要做个人主页，已开两个讨论串：首页草稿、配色方案\n- 首页草稿已完成，待用户确认",
          );
        await page.getByRole("button", { name: "保存" }).click();
        await expect(page.getByText("首页草稿已完成，待用户确认")).toBeVisible();
        await page.getByTestId("coordinator-summary").scrollIntoViewIfNeeded();
        await page.screenshot({ path: testInfo.outputPath("coordinator-summary.png") });
      });

      await test.step("the files tab browses the project and previews changes", async () => {
        await page.getByTestId("coordinator-tab-files").click();
        await expect(page.getByTestId("coordinator-file-首页草稿.md")).toBeVisible();
        await page.getByTestId("coordinator-file-首页草稿.md").click();
        await expect(page.getByTestId("coordinator-file-preview")).toBeVisible();
        await expect(side(page).getByText("五个模块")).toBeVisible();
        await page.screenshot({ path: testInfo.outputPath("coordinator-files-preview.png") });
        await page.getByRole("button", { name: "返回文件列表" }).click();
        await page.getByTestId("coordinator-files-changes").click();
        await page.getByTestId("coordinator-change-首页草稿.md").click();
        await expect(side(page).getByText("+- Hero：一句话介绍")).toBeVisible();
        await page.screenshot({ path: testInfo.outputPath("coordinator-files-diff.png") });
        await page.getByRole("button", { name: "返回文件列表" }).click();
        await page.getByTestId("coordinator-tab-threads").click();
      });

      await test.step("a phone shows the coordinator and the board as two tabs", async () => {
        await page.setViewportSize({ width: 390, height: 844 });
        await expect(page.getByTestId("coordinator-tab-coordinator")).toBeVisible();
        await page.screenshot({ path: testInfo.outputPath("coordinator-phone-chat.png") });
        await page.getByTestId("coordinator-tab-board").click();
        await expect(page.getByText("等你处理 · 1")).toBeVisible();
        await page.screenshot({ path: testInfo.outputPath("coordinator-phone-board.png") });
      });

      await test.step("a thread's decision card waits on the board and a click answers it", async () => {
        await page.setViewportSize({ width: 1440, height: 900 });
        const deciding = await mcpAs(opened[2]!.agentId);
        await call(deciding, "request_decision", {
          question: "部署到哪里？",
          options: [
            { label: "Vercel", consequence: "免费额度够用，自动预览每个 PR。" },
            { label: "自己的服务器", consequence: "要配 Nginx 和证书，但完全可控。" },
          ],
          recommended: 0,
          reason: "个人网站流量小，省心优先。",
        });
        await deciding.close();
        // The thread ends a turn with the card open; the inbox reports it to the coordinator.
        await workspace.client.sendMessage(opened[2]!.agentId, "等用户选部署方案。");
        await workspace.client.waitForFinish(opened[2]!.agentId, 30_000);

        await expect(page.getByText("需要你做个决定").first()).toBeVisible({ timeout: 15_000 });
        const card = side(page).getByTestId("coordinator-decision-card");
        await expect(card).toBeVisible();
        await expect(card.getByText("推荐", { exact: true })).toBeVisible();
        await expect(page.getByTestId("coordinator-digest-header").first()).toBeVisible();
        await page.screenshot({ path: testInfo.outputPath("coordinator-decision.png") });

        // The choice goes to the thread as the user's message; the card leaves the board.
        await card.getByTestId("coordinator-decision-option-1").click();
        await expect(side(page).getByTestId("coordinator-decision-card")).toHaveCount(0, {
          timeout: 15_000,
        });
        await page.screenshot({ path: testInfo.outputPath("coordinator-decision-answered.png") });
      });
    } finally {
      await client.removePlugin(PLUGIN_ID).catch(() => undefined);
      await client
        .patchDaemonConfig({ pluginsEnabled: previous.config.pluginsEnabled ?? false })
        .catch(() => undefined);
      await client.close().catch(() => undefined);
      await workspace.cleanup();
    }
  });
});
