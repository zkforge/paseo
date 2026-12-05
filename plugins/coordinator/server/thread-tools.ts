import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { z } from "zod";
import { THREAD_LABELS } from "./coordinator-tools.js";
import { createDecision, requestDecisionInput } from "./decisions.js";
import { ProjectStore, reportedStatusSchema } from "./project-store.js";

/** The names createThreadTools uses; report_status only when the agent is a thread. */
export const THREAD_TOOL_NAMES: ReadonlySet<string> = new Set([
  "read_memory",
  "update_memory",
  "report_status",
  "request_decision",
]);

/**
 * Tools every thread agent gets through `agent.open.before`. Definitions stay in the plugin
 * process; the labels of the agent being opened are bound here, so each tool knows its project
 * and thread without trusting the model to name them.
 */
export function createThreadTools(input: {
  home: string;
  projectKey: string;
  threadId: string | undefined;
}): AgentToolDefinition[] {
  const store = new ProjectStore(input.home, input.projectKey);

  const readMemory = defineAgentTool({
    name: "read_memory",
    description: "Read the project's shared memory (memory.md) and its hash.",
    input: z.object({}),
    async execute() {
      const memory = await store.readMemory();
      return { text: JSON.stringify(memory), structuredContent: memory };
    },
  });

  const updateMemory = defineAgentTool({
    name: "update_memory",
    description:
      "Replace the project's shared memory. base_hash must be the hash read_memory returned; if memory changed since, the write is refused with the current content so you can merge and retry.",
    input: z.object({
      content: z.string().describe("The whole new memory.md, in Markdown."),
      base_hash: z.string(),
    }),
    async execute({ content, base_hash }) {
      const result = await store.writeMemory(content, base_hash);
      if (!result.ok) {
        return {
          text: JSON.stringify({
            refused: "memory changed since you read it",
            current: result.current,
          }),
          structuredContent: result,
          isError: true,
        };
      }
      return { text: JSON.stringify({ hash: result.hash }), structuredContent: result };
    },
  });

  const tools: AgentToolDefinition[] = [readMemory, updateMemory];
  const threadId = input.threadId;
  if (threadId) {
    tools.push(
      defineAgentTool({
        name: "report_status",
        description:
          "Tell the coordinator where this thread stands. Call it before your final message: done, needs_input (the user must answer or decide something) or blocked.",
        input: z.object({
          status: reportedStatusSchema,
          summary: z.string().min(1).describe("One sentence: the result, or what you need."),
        }),
        async execute({ status, summary }) {
          const updated = await store.updateThread(threadId, (record) => ({
            ...record,
            reported: { status, summary, at: new Date().toISOString() },
          }));
          if (!updated) return { text: `Unknown thread ${threadId}`, isError: true };
          return { text: "Recorded." };
        },
      }),
      defineAgentTool({
        name: "request_decision",
        description:
          "Ask the user to choose between 2 to 4 options when the choice changes the goal or cannot be undone. Give each option one sentence on what happens if it is chosen, and recommend one. The user gets a card with buttons; their choice comes back to you as their own message. After calling this, end your turn and do not act on any option.",
        input: requestDecisionInput,
        async execute(decision, { agent }) {
          const record = await store.getThread(threadId);
          if (!record) return { text: `Unknown thread ${threadId}`, isError: true };
          const created = await createDecision(store, {
            ...decision,
            threadId,
            threadAgentId: agent.id,
          });
          await store.updateThread(threadId, (current) => ({
            ...current,
            reported: {
              status: "needs_input",
              summary: decision.question,
              at: new Date().toISOString(),
            },
          }));
          return {
            text: `Posted decision ${created.id}. End your turn now; the user's choice arrives as a message.`,
          };
        },
      }),
    );
  }
  return tools;
}

export function threadLabels(labels: Readonly<Record<string, string>>): {
  projectKey: string;
  threadId: string | undefined;
} | null {
  const projectKey = labels[THREAD_LABELS.project];
  if (!projectKey) return null;
  return { projectKey, threadId: labels[THREAD_LABELS.thread] };
}
