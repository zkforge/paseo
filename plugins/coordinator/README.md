# Coordinator 总管插件（阶段 1）

基于 [Paseo](https://github.com/getpaseo/paseo)（Apache-2.0，© Mohamed Boudra）二次开发。本目录是新增代码，没有修改 Paseo 的任何上游文件。

一个常驻的项目"总管"：你对它说一句话，它把工作拆成几个并行的**讨论串**（每个讨论串是一个 Claude Code、Codex 等 Agent），讨论串完成、出错或要权限时 Paseo 自动唤醒总管，总管再用一段话向你汇报。

## 怎么接入 Paseo

整个总管是一个 Paseo 插件，不改内核：

| 部分       | 文件                                                  | 接入点                                                                                                                                                                          |
| ---------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 总管大脑   | `server/provider.ts`、`server/coordinator-session.ts` | `server.registerProvider()` 注册 `coordinator` provider，内部是自己的 Claude API 工具循环                                                                                       |
| 总管工具   | `server/coordinator-tools.ts`                         | 通过 `config.mcpServers.paseo`（URL 带 `callerAgentId`）以总管身份调 Paseo 的 `create_workspace`、`create_agent`、`send_agent_prompt`、`get_agent_status`、`get_agent_activity` |
| 唤醒       | 无需代码                                              | 总管以 Agent 身份创建的子 Agent 默认 `notifyOnFinish`，完成通知作为新消息进入总管队列                                                                                           |
| 讨论串工具 | `server/thread-tools.ts`                              | `agent.open.before` 钩子给带 `coord.project` 标签的 Agent 加 `read_memory`、`update_memory`、`report_status`                                                                    |
| 项目存储   | `server/project-store.ts`                             | 自己的目录，默认 `~/.paseo-coordinator/projects/<项目>/`                                                                                                                        |

总管每轮发给模型的内容：系统提示（身份 + 信任规则 + 项目规则）固定在前面，便于缓存；实时看板和变化后的记忆放进本轮新消息里，所以对话记录只追加、不改写。对话超过 `COORDINATOR_MAX_TRANSCRIPT_MESSAGES`（默认 240 条）时从最近的用户轮次重开一段新对话。

## P0 功能对照

| 功能                                      | 实现                                                                                                                                                                            |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 开讨论串，带用户原话、简报、模型/模式选项 | `create_thread(title, goal, provider, mode?, isolation?, cite_message_ids?)`。原话按 id 原样放进 `<cited>` 块；简报带项目规则和记忆；`isolation` 可选 shared / local / worktree |
| 追加消息，附原消息                        | `send_to_thread(thread_id, note, cite_message_ids?, behavior?)`，behavior 为 queue / steer / interrupt                                                                          |
| 读线程、列线程状态                        | `list_threads`、`inspect_thread`。状态四种：working / waiting_on_you / ready_for_review / resolved                                                                              |
| 事件唤醒总管                              | Paseo 的 finish 通知。总管解析 `<paseo-message>` 标记，记到讨论串记录里再交给模型                                                                                               |
| 共享 memory.md，读后写 + 版本号           | `read_memory` 返回内容和哈希；`update_memory(content, base_hash)` 哈希不符就拒绝并返回最新内容。总管和讨论串用同一份                                                            |
| 项目规则                                  | `instructions.md`，每轮进系统提示，开串时写进简报；`update_project_rules` 修改                                                                                                  |
| 消息信任等级                              | 人发的消息标 `trust="principal"`，Agent 消息和通知标 `trust="relay"`，工具结果当数据                                                                                            |
| 讨论串用文字反问                          | 讨论串收尾前调用 `report_status(needs_input, …)`，看板显示 waiting_on_you                                                                                                       |

总管有两个模式。`Orchestrate`（默认）只给讨论串开到 moderate 级别的模式，权限请求会回到你这里；`Autonomous` 可以开任何有人值守的模式。这是 Paseo 的"模式上限"规则决定的：Agent 只能创建不比自己权限高的子 Agent。

## 配置

都从启动 Paseo daemon 的环境变量里读：

| 变量                                  | 默认值                      | 作用                                             |
| ------------------------------------- | --------------------------- | ------------------------------------------------ |
| `ANTHROPIC_API_KEY`                   | 必填                        | Claude API 密钥                                  |
| `ANTHROPIC_BASE_URL`                  | `https://api.anthropic.com` | 改成代理或测试用的模型服务                       |
| `COORDINATOR_HOME`                    | `~/.paseo-coordinator`      | 规则、记忆、讨论串记录、总管对话的存放位置       |
| `COORDINATOR_EFFORT`                  | `high`                      | low / medium / high / xhigh / max                |
| `COORDINATOR_FALLBACKS`               | 开                          | 模型拒答时由 API 自动换模型重跑；设为 `off` 关闭 |
| `COORDINATOR_MAX_TRANSCRIPT_MESSAGES` | `240`                       | 对话超过这个条数就重开一段                       |

模型在 App 里选，默认 `claude-opus-5-5`，可换 `claude-sonnet-5-5`、`claude-haiku-5-5`。

插件只用 Paseo 宿主模块、zod 和 Node 内置模块，所以 Claude API 和 MCP 都是直接用 `fetch` 调的，没有打包 SDK（Paseo 内置插件的导入规则，见 `docs/plugins.md`）。

## 在 Mac 上本地运行

前提：Node 22（仓库 `.tool-versions` 写的是 22.20.0），本机装好并登录了 Claude Code 和 Codex（讨论串要用）。

```bash
cd ~/code/resume/paseo
git checkout feat/coordinator-plugin
npm install
npm run build:server

# 终端 1：开发版 daemon（127.0.0.1:6768，状态在 .dev/paseo-home）
export ANTHROPIC_API_KEY=sk-ant-...
npm run dev:server

# 终端 2：装插件并打开插件开关（插件是不受沙箱限制的代码，只装你信任的）
npm run cli -- plugin install "$(pwd)/plugins/coordinator"
#   编辑 .dev/paseo-home/config.json，在根对象里加 "pluginsEnabled": true，然后：
npm run cli -- reload
npm run cli -- plugin ls          # 应看到 coordinator，状态 running

# 终端 3：Web 客户端
npm run dev:app                    # 打开 http://localhost:8081
```

在 App 里新建 Agent，provider 选 **Coordinator**，工作目录选你的项目，然后说一句话，比如"并行调研 A 和 B，各开一个讨论串，完成后汇总"。你会看到总管开出两个子 Agent，它们跑完后总管自动收到通知并给出汇总。

改了插件代码后：`npm run cli -- plugin reload coordinator`。

## 测试

```bash
# 插件单元测试：信封解析、记忆 CAS、状态推导、模式选择、Claude 请求格式
cd plugins && npx vitest run coordinator

# 端到端：进程内真实 daemon + 本插件 + 假的 claude/codex Agent + 脚本化的模型服务，不花 API 费用
cd packages/server && npx vitest run src/server/plugins/coordinator.e2e.test.ts
```

端到端测试验证的闭环：用户一句话 → 总管并行开出 Claude 和 Codex 两个讨论串（标签和父子关系正确，简报里带用户原话）→ 两个讨论串完成 → Paseo 的完成通知以 relay 消息唤醒总管 → 总管输出汇总；另外验证讨论串通过 MCP 拿到记忆和 report_status 工具、过期哈希的记忆写入被拒绝。

## 还没做（后续阶段）

- 项目页和看板 UI（侧边栏视图 + 嵌入总管聊天）
- 滚动摘要 summary.md 和"总管定期换新"
- 人离开时攒消息、仅需人介入时推送、决策卡片
