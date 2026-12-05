import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import { AgentChat, Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { setThreadResolved, type ThreadRow } from "../shared/ui-rpc.js";
import { useBoard, useRefreshBoard } from "./data.js";
import { FilesPanel } from "./files-panel.js";
import { STATUS_ICON, STATUS_LABEL, providerLabel } from "./status.js";

const THREAD_COMPOSER = { placeholder: "引导此讨论串…" };

function useStyles(theme: PluginTheme) {
  return useMemo(
    () => ({
      root: { flex: 1, backgroundColor: theme.colors.surface0 },
      header: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        paddingHorizontal: 8,
        height: 44,
        borderBottomWidth: 1,
        borderColor: theme.colors.border,
      },
      iconButton: {
        width: 28,
        height: 28,
        borderRadius: 6,
        alignItems: "center" as const,
        justifyContent: "center" as const,
      },
      titleBox: { flex: 1, minWidth: 0 },
      title: { color: theme.colors.foreground, fontSize: 13, fontWeight: "600" as const },
      meta: { color: theme.colors.foregroundMuted, fontSize: 11 },
      pill: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 4,
        paddingHorizontal: 8,
        height: 24,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: theme.colors.border,
      },
      pillText: { color: theme.colors.foreground, fontSize: 12 },
      chat: { flex: 1, minHeight: 0 },
      hidden: { display: "none" as const },
      banner: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
        margin: 12,
        padding: 12,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
      },
      bannerText: { flex: 1, color: theme.colors.foreground, fontSize: 13 },
      switcher: {
        flexDirection: "row" as const,
        gap: 4,
        paddingHorizontal: 12,
        paddingVertical: 6,
        borderBottomWidth: 1,
        borderColor: theme.colors.border,
      },
      switch: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 4,
        paddingHorizontal: 10,
        height: 26,
        borderRadius: 6,
      },
      switchActive: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 4,
        paddingHorizontal: 10,
        height: 26,
        borderRadius: 6,
        backgroundColor: theme.colors.surface2,
      },
      switchText: { color: theme.colors.foregroundMuted, fontSize: 12 },
      switchTextActive: {
        color: theme.colors.foreground,
        fontSize: 12,
        fontWeight: "600" as const,
      },
    }),
    [theme],
  );
}

type Pane = "chat" | "files";
type Styles = ReturnType<typeof useStyles>;

function PaneSwitch({
  value,
  label,
  icon,
  active,
  theme,
  styles,
  onSelect,
}: {
  value: Pane;
  label: string;
  icon: string;
  active: boolean;
  theme: PluginTheme;
  styles: Styles;
  onSelect(value: Pane): void;
}) {
  const a11y = useMemo(() => ({ selected: active }), [active]);
  const press = useCallback(() => onSelect(value), [onSelect, value]);
  return (
    <Pressable
      accessibilityRole="tab"
      accessibilityState={a11y}
      style={active ? styles.switchActive : styles.switch}
      onPress={press}
      testID={`coordinator-thread-pane-${value}`}
    >
      <Icon
        name={icon}
        size={13}
        color={active ? theme.colors.foreground : theme.colors.foregroundMuted}
      />
      <Text style={active ? styles.switchTextActive : styles.switchText}>{label}</Text>
    </Pressable>
  );
}

/** One thread in the side panel: a header with its status and actions over the agent's own chat. */
export function ThreadView({
  project,
  thread,
  theme,
  navigation,
  onBack,
}: {
  project: string;
  thread: ThreadRow;
  theme: PluginTheme;
  navigation: PluginScreenProps["navigation"];
  onBack(): void;
}) {
  const styles = useStyles(theme);
  const toast = useToast();
  const setResolved = useRpc(setThreadResolved);
  const refresh = useRefreshBoard(project);
  const [busy, setBusy] = useState(false);
  // Follow the board so the status changes while the thread is open.
  const board = useBoard(project);
  const row = board.data?.threads.find((item) => item.id === thread.id) ?? thread;
  const resolved = row.status === "resolved";
  const [pane, setPane] = useState<Pane>("chat");
  const fileScope = useMemo(() => ({ project, threadId: thread.id }), [project, thread.id]);

  const toggleResolved = useCallback(async () => {
    setBusy(true);
    try {
      await setResolved({ project, threadId: row.id, resolved: !resolved });
      refresh();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }, [project, refresh, resolved, row.id, setResolved, toast]);

  const openInWorkspace = useCallback(() => {
    navigation?.openAgent({ agentId: row.agentId });
  }, [navigation, row.agentId]);

  return (
    <View style={styles.root} testID="coordinator-thread-view">
      <View style={styles.header}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="返回讨论串列表"
          style={styles.iconButton}
          onPress={onBack}
        >
          <Icon name="ChevronLeft" size={18} color={theme.colors.foreground} />
        </Pressable>
        <View style={styles.titleBox}>
          <Text style={styles.title} numberOfLines={1}>
            {row.title}
          </Text>
          <Text style={styles.meta} numberOfLines={1}>
            {providerLabel(row.provider)} · {STATUS_LABEL[row.status]}
          </Text>
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={resolved ? "重新打开" : "标记为已解决"}
          disabled={busy}
          style={styles.pill}
          onPress={toggleResolved}
        >
          <Icon
            name={resolved ? "RotateCcw" : STATUS_ICON.resolved}
            size={13}
            color={resolved ? theme.colors.foreground : theme.colors.statusSuccess}
          />
          <Text style={styles.pillText}>{resolved ? "重新打开" : "已解决"}</Text>
        </Pressable>
        {navigation ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="在工作区打开（看 Diff、终端）"
            style={styles.iconButton}
            onPress={openInWorkspace}
          >
            <Icon name="SquareArrowOutUpRight" size={15} color={theme.colors.foregroundMuted} />
          </Pressable>
        ) : null}
      </View>
      <View style={styles.switcher} accessibilityRole="tablist">
        <PaneSwitch
          value="chat"
          label="对话"
          icon="MessageSquare"
          active={pane === "chat"}
          theme={theme}
          styles={styles}
          onSelect={setPane}
        />
        <PaneSwitch
          value="files"
          label="文件和改动"
          icon="FolderTree"
          active={pane === "files"}
          theme={theme}
          styles={styles}
          onSelect={setPane}
        />
      </View>
      {pane === "files" ? <FilesPanel scope={fileScope} theme={theme} /> : null}
      {pane === "chat" && resolved ? (
        <View style={styles.banner}>
          <Icon name="CircleCheck" size={16} color={theme.colors.foregroundMuted} />
          <Text style={styles.bannerText}>
            此讨论串已解决。发消息给它不会自动重新打开，点“重新打开”放回看板。
          </Text>
        </View>
      ) : null}
      <View style={pane === "chat" ? styles.chat : styles.hidden}>
        {typeof AgentChat === "function" ? (
          <AgentChat
            key={row.agentId}
            agentId={row.agentId}
            composer={THREAD_COMPOSER}
            testID="coordinator-thread-chat"
          />
        ) : (
          <Text style={styles.meta}>
            这个版本的 Paseo App 不支持内嵌对话，请点右上角在工作区打开。
          </Text>
        )}
      </View>
    </View>
  );
}
