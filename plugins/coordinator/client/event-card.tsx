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
 * The plugin wakes a coordinator with a `<coordinator-digest>`: the thread events it held for one
 * batched report (older builds sent one `<coordinator-event>` per thread). In the coordinator's
 * chat those read as raw markup, so this transformer draws them as a card: the batch's counts per
 * group, then one line per thread with what happened and its first sentence.
 */

export const EVENT_CARD_KIND = "coordinator-event";

const digestSchema = z.object({
  reason: z.string(),
  away: z.boolean(),
  finished: z.number(),
  failed: z.number(),
  working: z.number(),
  waiting: z.number(),
});

export const eventCardSchema = z.object({
  digest: digestSchema.nullable().optional(),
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
  /<coordinator-event thread="([^"]*)" title="([^"]*)" event="([^"]*)"[^>]*>\n?([\s\S]*?)<\/coordinator-event>/g;
const DIGEST_PATTERN = /^<coordinator-digest reason="([a-z-]+)" away="(true|false)"/;
const SUMMARY_PATTERN =
  /<summary finished="(\d+)" failed="(\d+)" working="(\d+)" waiting="(\d+)"\/>/;

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function unescape(value: string): string {
  return value
    .replace(/&#(\d+);/g, (_match, code: string) => String.fromCharCode(Number(code)))
    .replace(/&(amp|lt|gt|quot|apos);/g, (_match, name: string) => ENTITIES[name] ?? "");
}

/** The thread's own words: the body up to any nested decision or peer note. */
function eventBody(raw: string | undefined): string {
  const body = (raw ?? "").split(/\n<(?:decision|peer-note)[\s>]/)[0] ?? "";
  return body.trim() === "(no message)" ? "" : unescape(body);
}

export function parseEvents(text: string): EventCard["events"] {
  const start = text.trimStart();
  if (!start.startsWith("<coordinator-event") && !start.startsWith("<coordinator-digest")) {
    return [];
  }
  return [...text.matchAll(EVENT_PATTERN)].map((match) => ({
    thread: unescape(match[1] ?? ""),
    title: unescape(match[2] ?? ""),
    event: match[3] ?? "",
    summary: firstParagraph(eventBody(match[4]), 200),
  }));
}

export function parseDigest(text: string): NonNullable<EventCard["digest"]> | null {
  const head = DIGEST_PATTERN.exec(text.trimStart());
  if (!head) return null;
  const counts = SUMMARY_PATTERN.exec(text);
  return {
    reason: head[1]!,
    away: head[2] === "true",
    finished: Number(counts?.[1] ?? 0),
    failed: Number(counts?.[2] ?? 0),
    working: Number(counts?.[3] ?? 0),
    waiting: Number(counts?.[4] ?? 0),
  };
}

function eventCard(text: string | undefined) {
  const events = text ? parseEvents(text) : [];
  if (events.length === 0) return undefined;
  const digest = (text ? parseDigest(text) : null) ?? null;
  return {
    items: [
      { type: "plugin" as const, kind: EVENT_CARD_KIND, version: 1, data: { digest, events } },
    ],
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
  finished: { label: "完成了一轮", icon: "CirclePause" },
  errored: { label: "出错了", icon: "CircleX" },
  canceled: { label: "被取消了", icon: "CircleSlash" },
  "permission-required": { label: "在等你批准权限", icon: "ShieldAlert" },
  decision: { label: "需要你做个决定", icon: "ListChecks" },
  "needs-input": { label: "在问你问题", icon: "MessageCircleQuestion" },
};

const REASON_TEXT: Record<string, string> = {
  urgent: "有事等你处理",
  settled: "这一批都落定了",
  timeout: "等了一阵，先汇报已完成的",
  returned: "你离开期间的汇总",
  "catch-up": "你还没回来，先汇总一次",
  "user-turn": "随你的消息一起送达",
};

function digestLine(digest: NonNullable<EventCard["digest"]>): string {
  const groups = [
    ["完成", digest.finished],
    ["失败", digest.failed],
    ["进行中", digest.working],
    ["等你处理", digest.waiting],
  ]
    .filter(([, count]) => Number(count) > 0)
    .map(([label, count]) => `${label} ${count}`)
    .join(" · ");
  return `批量汇报（${REASON_TEXT[digest.reason] ?? digest.reason}）${groups ? `：${groups}` : ""}`;
}

function eventColor(theme: PluginTheme, event: string): string {
  if (event === "errored") return theme.colors.statusDanger;
  if (event === "permission-required" || event === "decision" || event === "needs-input") {
    return theme.colors.statusWarning;
  }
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
      digest: { color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: "600" as const },
    }),
    [theme],
  );
  const digest = item.data.digest;
  return (
    <View style={styles.root} testID="coordinator-event-card">
      {digest ? (
        <Text style={styles.digest} testID="coordinator-digest-header">
          {digestLine(digest)}
        </Text>
      ) : null}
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
