import type { PluginTheme } from "@getpaseo/plugin";
import { useAgent } from "@getpaseo/plugin/client";
import { Icon, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { useCallback, useMemo, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import type { ThreadRow, ThreadStatus } from "../shared/ui-rpc.js";
import { useBoard } from "./data.js";
import { DecisionCardBody } from "./decision-card.js";
import { STATUS_ICON, STATUS_LABEL, STATUS_ORDER, relativeTime, statusColor } from "./status.js";

function useStyles(theme: PluginTheme) {
  return useMemo(
    () => ({
      root: { flex: 1, backgroundColor: theme.colors.surface0 },
      searchBar: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
        marginHorizontal: 12,
        marginTop: 12,
        marginBottom: 4,
        paddingHorizontal: 10,
        height: 32,
        borderRadius: 8,
        backgroundColor: theme.colors.surface2,
      },
      searchInput: { flex: 1, color: theme.colors.foreground, fontSize: 13, paddingVertical: 0 },
      group: { paddingTop: 12 },
      groupHeader: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 4,
        paddingHorizontal: 16,
        paddingVertical: 4,
      },
      groupTitle: { color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: "500" as const },
      rowStyle: ({ pressed }: { pressed: boolean }) => ({
        flexDirection: "row" as const,
        gap: 10,
        paddingHorizontal: 16,
        paddingVertical: 8,
        backgroundColor: pressed ? theme.colors.surface2 : "transparent",
      }),
      rowIcon: { width: 16, paddingTop: 2, alignItems: "center" as const },
      rowBody: { flex: 1, minWidth: 0, gap: 2 },
      rowTop: { flexDirection: "row" as const, alignItems: "baseline" as const, gap: 8 },
      title: { flex: 1, color: theme.colors.foreground, fontSize: 13, fontWeight: "500" as const },
      time: { color: theme.colors.foregroundMuted, fontSize: 11 },
      summary: { color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 17 },
      reason: { fontSize: 11, color: theme.colors.statusWarning },
      decision: { paddingLeft: 42, paddingRight: 16, paddingBottom: 8 },
      list: { flex: 1 },
      listContent: { paddingBottom: 24 },
      empty: {
        color: theme.colors.foregroundMuted,
        fontSize: 13,
        lineHeight: 19,
        padding: 16,
      },
    }),
    [theme],
  );
}

type Styles = ReturnType<typeof useStyles>;

/** The client's live agent state wins over the last poll, except for a resolved thread. */
function liveStatus(
  polled: ThreadStatus,
  live: { running: boolean; permission: boolean } | null,
): ThreadStatus {
  if (polled === "resolved" || !live) return polled;
  if (live.permission) return "waiting_on_you";
  if (live.running) return "working";
  return polled;
}

/** The row's icon, from the agent's live state when the client has it. */
function RowIcon({ row, theme }: { row: ThreadRow; theme: PluginTheme }) {
  const running = useAgent(row.agentId, (agent) => ({
    running: agent.status === "running" || agent.status === "initializing",
    permission: agent.attentionReason === "permission",
  }));
  const status = liveStatus(row.status, running);
  if (status === "working") return <ActivityIndicator size="small" color={theme.colors.accent} />;
  return <Icon name={STATUS_ICON[status]} size={14} color={statusColor(theme, status)} />;
}

const REASON_LABEL: Record<string, string> = {
  "permission requested": "等你批准权限",
  "agent errored": "出错了",
  "reported needs_input": "在问你问题",
  "reported blocked": "卡住了",
  "decision pending": "需要你做个决定",
};

function ThreadListRow({
  project,
  row,
  theme,
  styles,
  onOpen,
}: {
  project: string;
  row: ThreadRow;
  theme: PluginTheme;
  styles: Styles;
  onOpen(row: ThreadRow): void;
}) {
  const press = useCallback(() => onOpen(row), [onOpen, row]);
  const reason = row.status === "waiting_on_you" ? (REASON_LABEL[row.reason] ?? row.reason) : null;
  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${row.title}，${STATUS_LABEL[row.status]}`}
        style={styles.rowStyle}
        onPress={press}
        testID={`coordinator-thread-${row.id}`}
      >
        <View style={styles.rowIcon}>
          <RowIcon row={row} theme={theme} />
        </View>
        <View style={styles.rowBody}>
          <View style={styles.rowTop}>
            <Text style={styles.title} numberOfLines={1}>
              {row.title}
            </Text>
            <Text style={styles.time}>{relativeTime(row.updatedAt)}</Text>
          </View>
          {reason ? (
            <Text style={styles.reason} numberOfLines={1}>
              {reason}
            </Text>
          ) : null}
          <Text style={styles.summary} numberOfLines={2}>
            {row.summary ?? row.goal}
          </Text>
        </View>
      </Pressable>
      {row.decisionId ? (
        <View style={styles.decision}>
          <DecisionCardBody
            project={project}
            id={row.decisionId}
            theme={theme}
            showThread={false}
          />
        </View>
      ) : null}
    </View>
  );
}

function Group({
  project,
  status,
  rows,
  theme,
  styles,
  collapsedByDefault,
  onOpen,
}: {
  project: string;
  status: ThreadStatus;
  rows: ThreadRow[];
  theme: PluginTheme;
  styles: Styles;
  collapsedByDefault: boolean;
  onOpen(row: ThreadRow): void;
}) {
  const [collapsed, setCollapsed] = useState(collapsedByDefault);
  const toggle = useCallback(() => setCollapsed((value) => !value), []);
  if (rows.length === 0) return null;
  return (
    <View style={styles.group}>
      <Pressable accessibilityRole="button" style={styles.groupHeader} onPress={toggle}>
        <Text style={styles.groupTitle}>
          {STATUS_LABEL[status]} · {rows.length}
        </Text>
        <Icon
          name={collapsed ? "ChevronRight" : "ChevronDown"}
          size={12}
          color={theme.colors.foregroundMuted}
        />
      </Pressable>
      {collapsed
        ? null
        : rows.map((row) => (
            <ThreadListRow
              key={row.id}
              project={project}
              row={row}
              theme={theme}
              styles={styles}
              onOpen={onOpen}
            />
          ))}
    </View>
  );
}

export function BoardPanel({
  project,
  theme,
  onOpenThread,
}: {
  project: string;
  theme: PluginTheme;
  onOpenThread(row: ThreadRow): void;
}) {
  const styles = useStyles(theme);
  const board = useBoard(project);
  const [query, setQuery] = useState("");

  const groups = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const rows = (board.data?.threads ?? []).filter(
      (row) =>
        !needle ||
        row.title.toLowerCase().includes(needle) ||
        (row.summary ?? row.goal).toLowerCase().includes(needle),
    );
    rows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return STATUS_ORDER.map((status) => ({
      status,
      rows: rows.filter((row) => row.status === status),
    }));
  }, [board.data, query]);

  return (
    <View style={styles.root}>
      <View style={styles.searchBar}>
        <Icon name="Search" size={14} color={theme.colors.foregroundMuted} />
        <TextInput
          style={styles.searchInput}
          value={query}
          onChangeText={setQuery}
          placeholder="搜索讨论串"
          placeholderTextColor={theme.colors.foregroundMuted}
          accessibilityLabel="搜索讨论串"
        />
      </View>
      <ScrollView style={styles.list} contentContainerStyle={styles.listContent}>
        {board.isPending ? <Text style={styles.empty}>正在读取讨论串…</Text> : null}
        {board.isError ? <Text style={styles.empty}>{board.error.message}</Text> : null}
        {board.data && board.data.threads.length === 0 ? (
          <Text style={styles.empty}>
            还没有讨论串。在左边跟总管说你要做什么，它会把活拆成几个讨论串并行去做，进度都会出现在这里。
          </Text>
        ) : null}
        {groups.map((group) => (
          <Group
            key={group.status}
            project={project}
            status={group.status}
            rows={group.rows}
            theme={theme}
            styles={styles}
            collapsedByDefault={group.status === "resolved"}
            onOpen={onOpenThread}
          />
        ))}
      </ScrollView>
    </View>
  );
}
