import type { PluginClientContext } from "@getpaseo/plugin/client";
import {
  EVENT_CARD_KIND,
  EventCardView,
  eventCardSchema,
  transformEventToolCall,
  transformEventUserMessage,
} from "./client/event-card.js";
import {
  DECISION_CARD_KIND,
  DecisionCardView,
  decisionCardSchema,
  transformDecisionToolCall,
} from "./client/decision-card.js";
import { ProjectScreen } from "./client/project-screen.js";
import { PROJECT_SCREEN, ProjectsSidebarItem } from "./client/sidebar-item.js";

export default function contribute(client: PluginClientContext) {
  const cleanups = [
    client.addScreen({
      id: PROJECT_SCREEN,
      title: (params) => params.name ?? "项目",
      Component: ProjectScreen,
    }),
    client.addSidebarHeaderItem({
      id: "projects",
      title: "项目",
      Component: ProjectsSidebarItem,
    }),
    // Wake messages in the coordinator's chat render as one-line thread cards.
    client.addTimelineTransformer({
      id: "coordinator-event",
      query: { itemType: "tool_call" },
      transform: transformEventToolCall,
    }),
    client.addTimelineTransformer({
      id: "coordinator-event-text",
      query: { itemType: "user_message" },
      transform: transformEventUserMessage,
    }),
    // show_decision calls in the coordinator's chat render as the thread's decision card.
    client.addTimelineTransformer({
      id: "coordinator-decision",
      query: { itemType: "tool_call" },
      transform: transformDecisionToolCall,
    }),
    client.addTimelineRenderer({
      kind: DECISION_CARD_KIND,
      version: 1,
      schema: decisionCardSchema,
      Component: DecisionCardView,
    }),
    client.addTimelineRenderer({
      kind: EVENT_CARD_KIND,
      version: 1,
      schema: eventCardSchema,
      Component: EventCardView,
    }),
  ];
  return () => {
    for (const cleanup of cleanups) void cleanup();
  };
}
