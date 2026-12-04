import type { PluginTheme } from "@getpaseo/plugin";
import type {
  PluginTimelineItemProps,
  PluginTimelineTransformerContribution,
} from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useMemo } from "react";
import { Text, View } from "react-native";
import { z } from "zod";
import { firstParagraph } from "../shared/text.js";

/**
 * The plugin wakes a hosted coordinator with a `<coordinator-event>` message for each thread that
 * finished, failed or asks permission. In the coordinator's chat those read as raw markup, so this
 * transformer draws each one as a one-line card: which thread, what happened, its first sentence.
 */

export const EVENT_CARD_KIND = "coordinator-event";

export const eventCardSchema = z.object({
  events: z.array(
    z.object({
      thread: z.string(),
      title: z.string(),
      event: z.string(),
      summary: z.string().nullable(),
    }),
  ),
});
type EventCard = z.output<typeof eventCardSchema>;

const EVENT_PATTERN =
  /<coordinator-event thread="([^"]*)" title="([^"]*)" event="([^"]*)">\n?([\s\S]*?)<\/coordinator-event>/g;

function unescape(value: string): string {
  return value.replace(/&#(\d+);/g, (_match, code: string) => String.fromCharCode(Number(code)));
}

export function parseEvents(text: string): EventCard["events"] {
  if (!text.trimStart().startsWith("<coordinator-event")) return [];
  return [...text.matchAll(EVENT_PATTERN)].map((match) => ({
    thread: unescape(match[1] ?? ""),
    title: unescape(match[2] ?? ""),
    event: match[3] ?? "",
    summary: firstParagraph(match[4] === "(no message)" ? "" : match[4], 200),
  }));
}

function eventCard(text: string | undefined) {
  const events = text ? parseEvents(text) : [];
  if (events.length === 0) return undefined;
  return {
    items: [{ type: "plugin" as const, kind: EVENT_CARD_KIND, version: 1, data: { events } }],
  };
}

/** A wake message the coordinator received from a thread arrives as an agent-message tool call. */
export const transformEventToolCall: PluginTimelineTransformerContribution<"tool_call">["transform"] =
  ({ item }) =>
    item.agentMessage?.event === "message" ? eventCard(item.agentMessage.text) : undefined;

/** Older hosts, and a wake typed in by hand, carry it as a plain user message. */
export const transformEventUserMessage: PluginTimelineTransformerContribution<"user_message">["transform"] =
  ({ item }) => eventCard(item.text);

const EVENT_TEXT: Record<string, { label: string; icon: string }> = {
  finished: { label: "完成了", icon: "CircleCheck" },
  errored: { label: "出错了", icon: "CircleX" },
  canceled: { label: "被取消了", icon: "CircleSlash" },
  "permission-required": { label: "在等你批准权限", icon: "ShieldAlert" },
};

function eventColor(theme: PluginTheme, event: string): string {
  if (event === "finished") return theme.colors.statusSuccess;
  if (event === "errored") return theme.colors.statusDanger;
  if (event === "permission-required") return theme.colors.statusWarning;
  return theme.colors.foregroundMuted;
}

export function EventCardView({ item, theme }: PluginTimelineItemProps<EventCard>) {
  const styles = useMemo(
    () => ({
      root: { gap: 6, paddingVertical: 4 },
      row: { flexDirection: "row" as const, gap: 8, alignItems: "flex-start" as const },
      icon: { paddingTop: 2 },
      body: { flex: 1, minWidth: 0 },
      title: { color: theme.colors.foreground, fontSize: 13 },
      summary: { color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 17 },
    }),
    [theme],
  );
  return (
    <View style={styles.root} testID="coordinator-event-card">
      {item.data.events.map((event) => {
        const text = EVENT_TEXT[event.event] ?? { label: event.event, icon: "Info" };
        return (
          <View key={`${event.thread}-${event.event}`} style={styles.row}>
            <View style={styles.icon}>
              <Icon name={text.icon} size={14} color={eventColor(theme, event.event)} />
            </View>
            <View style={styles.body}>
              <Text style={styles.title}>
                讨论串「{event.title}」{text.label}
              </Text>
              {event.summary ? (
                <Text style={styles.summary} numberOfLines={2}>
                  {event.summary}
                </Text>
              ) : null}
            </View>
          </View>
        );
      })}
    </View>
  );
}
