import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Markdown, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { saveInstructions, saveMemory, saveSummary, type ContextStats } from "../shared/ui-rpc.js";
import { queryKeys, useProjectContext } from "./data.js";

function useStyles(theme: PluginTheme) {
  return useMemo(
    () => ({
      root: { flex: 1, backgroundColor: theme.colors.surface0 },
      content: { padding: 12, gap: 12, paddingBottom: 32 },
      card: {
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        overflow: "hidden" as const,
      },
      cardHeader: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
        paddingHorizontal: 12,
        paddingVertical: 10,
      },
      cardTitleBox: { flex: 1, minWidth: 0 },
      cardTitle: { color: theme.colors.foreground, fontSize: 13, fontWeight: "600" as const },
      cardHint: { color: theme.colors.foregroundMuted, fontSize: 12, marginTop: 2 },
      body: {
        paddingHorizontal: 12,
        paddingBottom: 12,
      },
      empty: { color: theme.colors.foregroundMuted, fontSize: 12, fontStyle: "italic" as const },
      editor: {
        minHeight: 160,
        maxHeight: 420,
        padding: 10,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        color: theme.colors.foreground,
        fontSize: 13,
        lineHeight: 19,
        textAlignVertical: "top" as const,
      },
      actions: {
        flexDirection: "row" as const,
        justifyContent: "flex-end" as const,
        gap: 8,
        marginTop: 8,
      },
      button: {
        paddingHorizontal: 12,
        height: 28,
        borderRadius: 6,
        justifyContent: "center" as const,
        backgroundColor: theme.colors.surface2,
      },
      primary: {
        paddingHorizontal: 12,
        height: 28,
        borderRadius: 6,
        justifyContent: "center" as const,
        backgroundColor: theme.colors.accent,
      },
      buttonText: { color: theme.colors.foreground, fontSize: 12 },
      primaryText: {
        color: theme.colors.accentForeground,
        fontSize: 12,
        fontWeight: "600" as const,
      },
      path: { color: theme.colors.foregroundMuted, fontSize: 11, paddingHorizontal: 4 },
      stats: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 6,
        paddingHorizontal: 12,
        paddingBottom: 12,
      },
      stat: {
        paddingHorizontal: 8,
        paddingVertical: 4,
        borderRadius: 6,
        backgroundColor: theme.colors.surface2,
      },
      statText: { color: theme.colors.foregroundMuted, fontSize: 11 },
      error: { color: theme.colors.statusDanger, fontSize: 12, padding: 12 },
    }),
    [theme],
  );
}

type Styles = ReturnType<typeof useStyles>;

function formatTokens(value: number): string {
  return value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value);
}

/** How big the coordinator's context is now and how often it was compacted. */
function StatChips({ stats, styles }: { stats: ContextStats; styles: Styles }) {
  const chips = [
    stats.lastPromptTokens !== null
      ? `上一轮输入 ${formatTokens(stats.lastPromptTokens)} token`
      : null,
    stats.recentAveragePromptTokens !== null
      ? `近 20 次平均 ${formatTokens(stats.recentAveragePromptTokens)}`
      : null,
    `压缩 ${stats.compactions} 次`,
    stats.handoffs > 0 ? `换新 ${stats.handoffs} 次` : null,
  ].filter((chip): chip is string => chip !== null);
  return (
    <View style={styles.stats} testID="coordinator-context-stats">
      {chips.map((chip) => (
        <View key={chip} style={styles.stat}>
          <Text style={styles.statText}>{chip}</Text>
        </View>
      ))}
    </View>
  );
}

function EditableDoc({
  title,
  hint,
  icon,
  content,
  emptyText,
  theme,
  styles,
  onSave,
  testID,
  stats,
}: {
  title: string;
  hint: string;
  icon: string;
  content: string;
  emptyText: string;
  theme: PluginTheme;
  styles: Styles;
  /** Resolves to an error message to show, or null when saved. */
  onSave(content: string): Promise<string | null>;
  testID: string;
  /** Context-size numbers shown under the document. */
  stats?: ContextStats;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const edit = useCallback(() => {
    setProblem(null);
    setDraft(content);
  }, [content]);
  const cancel = useCallback(() => setDraft(null), []);
  const save = useCallback(async () => {
    if (draft === null) return;
    setSaving(true);
    const error = await onSave(draft);
    setSaving(false);
    setProblem(error);
    if (!error) setDraft(null);
  }, [draft, onSave]);

  return (
    <View style={styles.card} testID={testID}>
      <View style={styles.cardHeader}>
        <Icon name={icon} size={16} color={theme.colors.foregroundMuted} />
        <View style={styles.cardTitleBox}>
          <Text style={styles.cardTitle}>{title}</Text>
          <Text style={styles.cardHint}>{hint}</Text>
        </View>
        {draft === null ? (
          <Pressable accessibilityRole="button" accessibilityLabel={`编辑${title}`} onPress={edit}>
            <Icon name="Pencil" size={14} color={theme.colors.foregroundMuted} />
          </Pressable>
        ) : null}
      </View>
      <View style={styles.body}>
        {draft === null && content.trim() ? <Markdown>{content}</Markdown> : null}
        {draft === null && !content.trim() ? <Text style={styles.empty}>{emptyText}</Text> : null}
        {draft === null ? null : (
          <>
            <TextInput
              style={styles.editor}
              value={draft}
              onChangeText={setDraft}
              multiline
              autoFocus
              accessibilityLabel={title}
            />
            {problem ? <Text style={styles.error}>{problem}</Text> : null}
            <View style={styles.actions}>
              <Pressable accessibilityRole="button" style={styles.button} onPress={cancel}>
                <Text style={styles.buttonText}>取消</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                style={styles.primary}
                disabled={saving}
                onPress={save}
              >
                <Text style={styles.primaryText}>{saving ? "保存中…" : "保存"}</Text>
              </Pressable>
            </View>
          </>
        )}
      </View>
      {stats ? <StatChips stats={stats} styles={styles} /> : null}
    </View>
  );
}

/** The project's rules and shared memory: what every thread's brief and the coordinator read. */
export function ContextPanel({ project, theme }: { project: string; theme: PluginTheme }) {
  const styles = useStyles(theme);
  const toast = useToast();
  const queryClient = useQueryClient();
  const context = useProjectContext(project);
  const writeInstructions = useRpc(saveInstructions);
  const writeMemory = useRpc(saveMemory);
  const writeSummary = useRpc(saveSummary);

  const reload = useCallback(
    () => queryClient.invalidateQueries({ queryKey: queryKeys.context(project) }),
    [project, queryClient],
  );

  const onSaveInstructions = useCallback(
    async (content: string) => {
      try {
        await writeInstructions({ project, content });
        await reload();
        toast.show("项目规则已保存，下一轮起生效", { variant: "success" });
        return null;
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    },
    [project, reload, toast, writeInstructions],
  );

  const memoryHash = context.data?.memoryHash ?? "";
  const onSaveMemory = useCallback(
    async (content: string) => {
      try {
        const result = await writeMemory({ project, content, baseHash: memoryHash });
        await reload();
        if (!result.ok) {
          return "记忆在你编辑时被总管或讨论串改过了。已载入最新内容，请在它的基础上重新修改。";
        }
        toast.show("记忆已保存", { variant: "success" });
        return null;
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    },
    [memoryHash, project, reload, toast, writeMemory],
  );

  const summaryHash = context.data?.summaryHash ?? "";
  const onSaveSummary = useCallback(
    async (content: string) => {
      try {
        const result = await writeSummary({ project, content, baseHash: summaryHash });
        await reload();
        if (!result.ok) {
          return "摘要在你编辑时被总管更新了。已载入最新内容，请在它的基础上重新修改。";
        }
        toast.show("摘要已保存，总管下一轮起按它继续", { variant: "success" });
        return null;
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    },
    [project, reload, summaryHash, toast, writeSummary],
  );

  if (context.isError) return <Text style={styles.error}>{context.error.message}</Text>;
  if (!context.data) return <View style={styles.root} />;

  return (
    <ScrollView style={styles.root} contentContainerStyle={styles.content}>
      <EditableDoc
        title="项目规则"
        hint="告诉总管和每个讨论串在这个项目里怎么做事。"
        icon="ScrollText"
        content={context.data.instructions}
        emptyText="还没有规则。比如：用中文回复；改代码前先开 worktree；不要直接推 main。"
        theme={theme}
        styles={styles}
        onSave={onSaveInstructions}
        testID="coordinator-instructions"
      />
      <EditableDoc
        title="项目记忆"
        hint="总管和讨论串共同维护的长期事实，写入时会检查版本，不会互相覆盖。"
        icon="Brain"
        content={context.data.memory}
        emptyText="还没有记忆。总管学到长期有效的偏好或决定时会写在这里。"
        theme={theme}
        styles={styles}
        onSave={onSaveMemory}
        testID="coordinator-memory"
      />
      <EditableDoc
        title="对话摘要"
        hint="对话变长时，总管把较早的几轮压缩成这份摘要，自己只带着摘要和最近几轮继续。完整对话仍在左边可以上翻。"
        icon="History"
        content={context.data.summary}
        emptyText="还没有摘要。对话超过上下文预算后会自动生成。"
        theme={theme}
        styles={styles}
        onSave={onSaveSummary}
        testID="coordinator-summary"
        stats={context.data.stats}
      />
      {context.data.cwd ? <Text style={styles.path}>项目目录：{context.data.cwd}</Text> : null}
      <Text style={styles.path}>数据目录：{context.data.dir}</Text>
    </ScrollView>
  );
}
