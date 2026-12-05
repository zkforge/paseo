import type { PluginTheme } from "@getpaseo/plugin";
import {
  useRpc,
  type PluginTimelineItemProps,
  type PluginTimelineTransformerContribution,
} from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { z } from "zod";
import {
  DECISION_CARD_TOKEN,
  answerDecision,
  getDecision,
  type DecisionCard,
} from "../shared/ui-rpc.js";
import { queryKeys } from "./data.js";

/**
 * A thread's decision card: the question, two to four options with what each leads to, and the
 * one the thread recommends. Shown in the coordinator's chat where the coordinator called
 * show_decision (the tool call carries a `decision-card:<project>/<id>` token), and under the
 * thread's row on the board. Clicking an option answers the thread as the user.
 */

export const DECISION_CARD_KIND = "coordinator-decision";

export const decisionCardSchema = z.object({ project: z.string(), id: z.string() });
type CardRef = z.output<typeof decisionCardSchema>;

const DECISION_POLL_MS = 4_000;

/** Finds the token anywhere in the tool call: its result text, summary or detail. */
export function findDecisionRef(value: unknown): CardRef | null {
  const match = DECISION_CARD_TOKEN.exec(JSON.stringify(value ?? null));
  return match ? { project: match[1]!, id: match[2]! } : null;
}

export const transformDecisionToolCall: PluginTimelineTransformerContribution<"tool_call">["transform"] =
  ({ item }) => {
    if (!/(^|_)(show_decision|answer_decision)$/.test(item.name)) return undefined;
    const ref = findDecisionRef(item);
    if (!ref) return undefined;
    return {
      items: [{ type: "plugin" as const, kind: DECISION_CARD_KIND, version: 1, data: ref }],
    };
  };

function optionBorder(theme: PluginTheme, chosen: boolean, recommended: boolean): string {
  if (chosen) return theme.colors.accent;
  if (recommended) return theme.colors.statusWarning;
  return theme.colors.border;
}

function statusLine(card: DecisionCard): string | null {
  if (card.status === "answered") {
    const relayed = card.answer?.by === "coordinator" ? "（总管按你的话转达）" : "";
    return `已回答${relayed}，选择已发给讨论串`;
  }
  if (card.status === "withdrawn") return "讨论串换了一张新卡片，这张作废了";
  return null;
}

function useStyles(theme: PluginTheme) {
  return useMemo(
    () => ({
      card: {
        gap: 10,
        padding: 12,
        marginVertical: 4,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
      },
      header: { flexDirection: "row" as const, alignItems: "center" as const, gap: 6 },
      from: { color: theme.colors.foregroundMuted, fontSize: 12 },
      question: { color: theme.colors.foreground, fontSize: 14, fontWeight: "600" as const },
      option: (chosen: boolean, recommended: boolean, disabled: boolean) => ({
        gap: 2,
        paddingHorizontal: 10,
        paddingVertical: 8,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: optionBorder(theme, chosen, recommended),
        backgroundColor: chosen ? theme.colors.surface2 : theme.colors.surface0,
        opacity: disabled && !chosen ? 0.55 : 1,
      }),
      optionTop: { flexDirection: "row" as const, alignItems: "center" as const, gap: 6 },
      label: { flex: 1, color: theme.colors.foreground, fontSize: 13, fontWeight: "500" as const },
      tag: { color: theme.colors.statusWarning, fontSize: 11, fontWeight: "600" as const },
      chosenTag: { color: theme.colors.accent, fontSize: 11, fontWeight: "600" as const },
      consequence: { color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 17 },
      reason: { color: theme.colors.foregroundMuted, fontSize: 12, fontStyle: "italic" as const },
      status: { color: theme.colors.foregroundMuted, fontSize: 12 },
      error: { color: theme.colors.statusDanger, fontSize: 12 },
    }),
    [theme],
  );
}

type Styles = ReturnType<typeof useStyles>;

function OptionButton({
  card,
  index,
  styles,
  busy,
  onChoose,
}: {
  card: DecisionCard;
  index: number;
  styles: Styles;
  busy: boolean;
  onChoose(index: number): void;
}) {
  const option = card.options[index]!;
  const open = card.status === "open";
  const chosen = card.answer?.choice === index;
  const recommended = card.recommended === index;
  const press = useCallback(() => onChoose(index), [index, onChoose]);
  const a11y = useMemo(() => ({ disabled: !open || busy, selected: chosen }), [open, busy, chosen]);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={a11y}
      accessibilityLabel={`${option.label}${recommended ? "（推荐）" : ""}`}
      disabled={!open || busy}
      onPress={press}
      style={styles.option(chosen, recommended && open, !open)}
      testID={`coordinator-decision-option-${index}`}
    >
      <View style={styles.optionTop}>
        <Text style={styles.label}>{option.label}</Text>
        {chosen ? <Text style={styles.chosenTag}>已选</Text> : null}
        {recommended && !chosen ? <Text style={styles.tag}>推荐</Text> : null}
      </View>
      <Text style={styles.consequence}>{option.consequence}</Text>
    </Pressable>
  );
}

/** The card for one decision, live: it polls until answered and answers on click. */
export function DecisionCardBody({
  project,
  id,
  theme,
  showThread = true,
}: CardRef & { theme: PluginTheme; showThread?: boolean }) {
  const styles = useStyles(theme);
  const get = useRpc(getDecision);
  const answer = useRpc(answerDecision);
  const client = useQueryClient();
  const key = useMemo(() => ["coordinator", "decision", project, id] as const, [project, id]);
  const query = useQuery({
    queryKey: key,
    queryFn: () => get({ project, id }),
    refetchInterval: (state) =>
      state.state.data?.decision?.status === "open" ? DECISION_POLL_MS : false,
  });
  const mutation = useMutation({
    mutationFn: (choice: number) => answer({ project, id, choice }),
    onSuccess: (result) => {
      if (result.decision) client.setQueryData(key, { decision: result.decision });
      void client.invalidateQueries({ queryKey: queryKeys.board(project) });
      void client.invalidateQueries({ queryKey: queryKeys.projects });
    },
  });
  const choose = useCallback((choice: number) => mutation.mutate(choice), [mutation]);

  const card = query.data?.decision;
  if (query.isPending) return <ActivityIndicator size="small" color={theme.colors.accent} />;
  if (!card) return <Text style={styles.status}>决策卡片 {id} 不存在了</Text>;
  const refused = mutation.data && !mutation.data.ok ? mutation.data.reason : null;
  const statusText = statusLine(card);
  return (
    <View style={styles.card} testID="coordinator-decision-card">
      <View style={styles.header}>
        <Icon name="ListChecks" size={14} color={theme.colors.statusWarning} />
        <Text style={styles.from}>
          {showThread ? `讨论串「${card.threadTitle}」需要你决定` : "需要你决定"}
        </Text>
      </View>
      <Text style={styles.question}>{card.question}</Text>
      {card.options.map((option, index) => (
        <OptionButton
          key={option.label}
          card={card}
          index={index}
          styles={styles}
          busy={mutation.isPending}
          onChoose={choose}
        />
      ))}
      {card.reason && card.status === "open" ? (
        <Text style={styles.reason}>推荐理由：{card.reason}</Text>
      ) : null}
      {statusText ? <Text style={styles.status}>{statusText}</Text> : null}
      {refused ? <Text style={styles.error}>{refused}</Text> : null}
      {mutation.isError ? <Text style={styles.error}>{mutation.error.message}</Text> : null}
    </View>
  );
}

export function DecisionCardView({ item, theme }: PluginTimelineItemProps<CardRef>) {
  return <DecisionCardBody project={item.data.project} id={item.data.id} theme={theme} />;
}
