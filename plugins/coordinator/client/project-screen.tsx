import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { AgentChat, Icon, ProviderIcon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { ProjectSummary, ThreadRow } from "../shared/ui-rpc.js";
import { BoardPanel } from "./board-panel.js";
import { ContextPanel } from "./context-panel.js";
import { FilesPanel } from "./files-panel.js";
import { usePresence, useProjectList } from "./data.js";
import { NewCoordinator } from "./new-coordinator.js";
import { STATUS_LABEL, providerLabel, relativeTime, statusColor } from "./status.js";
import { ThreadView } from "./thread-view.js";

/**
 * The project page. Wide layouts: the coordinator's conversation in the middle and a side panel
 * on the right with two tabs, the thread board and the project context; opening a thread swaps the
 * board for that thread's own chat, with a way back. Phones: one tab bar switching between the
 * coordinator and the board, and a thread fills the screen.
 */

type SideTab = "threads" | "files" | "context";
type CompactTab = "coordinator" | "board";

const SIDE_PANEL_WIDTH = 420;
const COORDINATOR_COMPOSER = { placeholder: "跟总管说你要做什么…" };

function useStyles(theme: PluginTheme, compact: boolean) {
  return useMemo(
    () => ({
      root: {
        flex: 1,
        flexDirection: (compact ? "column" : "row") as "row" | "column",
        backgroundColor: theme.colors.surface0,
      },
      main: { flex: 1, minWidth: 0, minHeight: 0 },
      side: {
        width: SIDE_PANEL_WIDTH,
        borderLeftWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
      },
      bar: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 4,
        paddingHorizontal: 8,
        height: 44,
        borderBottomWidth: 1,
        borderColor: theme.colors.border,
      },
      tab: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        paddingHorizontal: 10,
        height: 30,
        borderRadius: 8,
      },
      tabActive: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        paddingHorizontal: 10,
        height: 30,
        borderRadius: 8,
        backgroundColor: theme.colors.surface2,
      },
      tabText: { color: theme.colors.foregroundMuted, fontSize: 13 },
      tabTextActive: { color: theme.colors.foreground, fontSize: 13, fontWeight: "600" as const },
      fill: { flex: 1 },
      page: { flex: 1, backgroundColor: theme.colors.surface0 },
      badge: {
        minWidth: 18,
        height: 18,
        paddingHorizontal: 5,
        borderRadius: 9,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        backgroundColor: theme.colors.statusWarning,
      },
      badgeText: { color: theme.colors.surface0, fontSize: 11, fontWeight: "700" as const },
      spacer: { flex: 1 },
      coordinatorChip: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        paddingHorizontal: 8,
        height: 28,
        borderRadius: 6,
      },
      coordinatorText: { color: theme.colors.foreground, fontSize: 13, fontWeight: "600" as const },
      muted: { color: theme.colors.foregroundMuted, fontSize: 12 },
      centered: {
        flex: 1,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        padding: 24,
        gap: 8,
      },
      // Project chooser
      chooser: {
        padding: 20,
        gap: 12,
        maxWidth: 720,
        width: "100%" as const,
        alignSelf: "center" as const,
      },
      heading: { color: theme.colors.foreground, fontSize: 17, fontWeight: "600" as const },
      card: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 12,
        padding: 14,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
      },
      cardBody: { flex: 1, minWidth: 0, gap: 4 },
      cardTitle: { color: theme.colors.foreground, fontSize: 14, fontWeight: "600" as const },
      counts: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 10 },
      count: { flexDirection: "row" as const, alignItems: "center" as const, gap: 4 },
      newButton: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 6,
        height: 36,
        borderRadius: 8,
        borderWidth: 1,
        borderStyle: "dashed" as const,
        borderColor: theme.colors.border,
      },
    }),
    [compact, theme],
  );
}

type Styles = ReturnType<typeof useStyles>;

function TabButton<Value extends string>({
  value,
  label,
  icon,
  active,
  badge,
  styles,
  theme,
  onSelect,
}: {
  value: Value;
  label: string;
  icon: string;
  active: boolean;
  badge?: number;
  styles: Styles;
  theme: PluginTheme;
  onSelect(value: Value): void;
}) {
  const a11y = useMemo(() => ({ selected: active }), [active]);
  const press = useCallback(() => onSelect(value), [onSelect, value]);
  return (
    <Pressable
      accessibilityRole="tab"
      accessibilityState={a11y}
      style={active ? styles.tabActive : styles.tab}
      onPress={press}
      testID={`coordinator-tab-${value}`}
    >
      <Icon
        name={icon}
        size={14}
        color={active ? theme.colors.foreground : theme.colors.foregroundMuted}
      />
      <Text style={active ? styles.tabTextActive : styles.tabText}>{label}</Text>
      {badge ? (
        <View style={styles.badge}>
          <Text style={styles.badgeText}>{badge}</Text>
        </View>
      ) : null}
    </Pressable>
  );
}

function CoordinatorPane({
  project,
  theme,
  styles,
  navigation,
  showHeader,
}: {
  project: ProjectSummary;
  theme: PluginTheme;
  styles: Styles;
  navigation: PluginScreenProps["navigation"];
  showHeader: boolean;
}) {
  const [index, setIndex] = useState(0);
  const coordinator = project.coordinators[index] ?? project.coordinators[0];
  const cycle = useCallback(
    () => setIndex((value) => (value + 1) % Math.max(project.coordinators.length, 1)),
    [project.coordinators.length],
  );
  const openTab = useCallback(() => {
    if (coordinator) navigation?.openAgent({ agentId: coordinator.agentId });
  }, [coordinator, navigation]);

  if (!coordinator) {
    return (
      <View style={styles.centered}>
        <Icon name="Bot" size={24} color={theme.colors.foregroundMuted} />
        <Text style={styles.muted}>这个项目的总管已经归档。右边的讨论串还在，可以继续查看。</Text>
      </View>
    );
  }
  return (
    <View style={styles.main}>
      {showHeader ? (
        <View style={styles.bar}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={
              project.coordinators.length > 1 ? "切换到另一个总管" : `${project.name} 的总管`
            }
            disabled={project.coordinators.length < 2}
            style={styles.coordinatorChip}
            onPress={cycle}
          >
            <ProviderIcon
              provider={coordinator.provider}
              size={15}
              color={theme.colors.foreground}
            />
            <Text style={styles.coordinatorText}>总管</Text>
            <Text style={styles.muted}>· {providerLabel(coordinator.provider)}</Text>
            {project.coordinators.length > 1 ? (
              <Icon name="ChevronsUpDown" size={12} color={theme.colors.foregroundMuted} />
            ) : null}
          </Pressable>
          <View style={styles.spacer} />
          {navigation ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="在标签页打开总管"
              style={styles.coordinatorChip}
              onPress={openTab}
            >
              <Icon name="SquareArrowOutUpRight" size={14} color={theme.colors.foregroundMuted} />
            </Pressable>
          ) : null}
        </View>
      ) : null}
      <View style={styles.main}>
        {typeof AgentChat === "function" ? (
          <AgentChat
            key={coordinator.agentId}
            agentId={coordinator.agentId}
            composer={COORDINATOR_COMPOSER}
            testID="coordinator-chat"
          />
        ) : (
          <View style={styles.centered}>
            <Text style={styles.muted}>这个版本的 Paseo App 不支持内嵌对话。</Text>
          </View>
        )}
      </View>
    </View>
  );
}

function SidePanel({
  project,
  theme,
  styles,
  navigation,
  thread,
  onThread,
}: {
  project: ProjectSummary;
  theme: PluginTheme;
  styles: Styles;
  navigation: PluginScreenProps["navigation"];
  thread: ThreadRow | null;
  onThread(row: ThreadRow | null): void;
}) {
  const [tab, setTab] = useState<SideTab>("threads");
  const back = useCallback(() => onThread(null), [onThread]);
  const fileScope = useMemo(() => ({ project: project.key }), [project.key]);
  if (thread) {
    return (
      <ThreadView
        project={project.key}
        thread={thread}
        theme={theme}
        navigation={navigation}
        onBack={back}
      />
    );
  }
  const waiting = project.counts.waiting_on_you;
  return (
    <View style={styles.fill}>
      <View style={styles.bar} accessibilityRole="tablist">
        <TabButton<SideTab>
          value="threads"
          label="讨论串"
          icon="ListTodo"
          active={tab === "threads"}
          badge={waiting}
          styles={styles}
          theme={theme}
          onSelect={setTab}
        />
        <TabButton<SideTab>
          value="files"
          label="文件"
          icon="FolderTree"
          active={tab === "files"}
          styles={styles}
          theme={theme}
          onSelect={setTab}
        />
        <TabButton<SideTab>
          value="context"
          label="上下文"
          icon="BookOpen"
          active={tab === "context"}
          styles={styles}
          theme={theme}
          onSelect={setTab}
        />
      </View>
      {tab === "threads" ? (
        <BoardPanel project={project.key} theme={theme} onOpenThread={onThread} />
      ) : null}
      {tab === "files" ? <FilesPanel scope={fileScope} theme={theme} /> : null}
      {tab === "context" ? <ContextPanel project={project.key} theme={theme} /> : null}
    </View>
  );
}

function ProjectView({
  project,
  theme,
  compact,
  navigation,
}: {
  project: ProjectSummary;
  theme: PluginTheme;
  compact: boolean;
  navigation: PluginScreenProps["navigation"];
}) {
  const styles = useStyles(theme, compact);
  const [thread, setThread] = useState<ThreadRow | null>(null);
  const [compactTab, setCompactTab] = useState<CompactTab>("coordinator");
  useEffect(() => setThread(null), [project.key]);
  usePresence(project.key);
  const back = useCallback(() => setThread(null), []);

  if (!compact) {
    return (
      <View style={styles.root} testID="coordinator-project">
        <CoordinatorPane
          project={project}
          theme={theme}
          styles={styles}
          navigation={navigation}
          showHeader
        />
        <View style={styles.side}>
          <SidePanel
            project={project}
            theme={theme}
            styles={styles}
            navigation={navigation}
            thread={thread}
            onThread={setThread}
          />
        </View>
      </View>
    );
  }

  // Phone: a thread takes the whole screen; otherwise a tab bar over the coordinator or the board.
  if (thread) {
    return (
      <View style={styles.root} testID="coordinator-project">
        <ThreadView
          project={project.key}
          thread={thread}
          theme={theme}
          navigation={navigation}
          onBack={back}
        />
      </View>
    );
  }
  return (
    <View style={styles.root} testID="coordinator-project">
      <View style={styles.bar} accessibilityRole="tablist">
        <TabButton<CompactTab>
          value="coordinator"
          label="总管"
          icon="Bot"
          active={compactTab === "coordinator"}
          styles={styles}
          theme={theme}
          onSelect={setCompactTab}
        />
        <TabButton<CompactTab>
          value="board"
          label="看板"
          icon="ListTodo"
          active={compactTab === "board"}
          badge={project.counts.waiting_on_you}
          styles={styles}
          theme={theme}
          onSelect={setCompactTab}
        />
      </View>
      {compactTab === "coordinator" ? (
        <CoordinatorPane
          project={project}
          theme={theme}
          styles={styles}
          navigation={navigation}
          showHeader={false}
        />
      ) : (
        <SidePanel
          project={project}
          theme={theme}
          styles={styles}
          navigation={navigation}
          thread={null}
          onThread={setThread}
        />
      )}
    </View>
  );
}

function Dot({ color }: { color: string }) {
  const style = useMemo(
    () => ({ width: 6, height: 6, borderRadius: 3, backgroundColor: color }),
    [color],
  );
  return <View style={style} />;
}

function ProjectCard({
  project,
  theme,
  styles,
  onOpen,
}: {
  project: ProjectSummary;
  theme: PluginTheme;
  styles: Styles;
  onOpen(key: string): void;
}) {
  const coordinator = project.coordinators[0];
  const open = useCallback(() => onOpen(project.key), [onOpen, project.key]);
  const counts = (["waiting_on_you", "working", "idle"] as const).filter(
    (status) => project.counts[status] > 0,
  );
  return (
    <Pressable
      accessibilityRole="button"
      style={styles.card}
      onPress={open}
      testID={`coordinator-project-${project.key}`}
    >
      {coordinator ? (
        <ProviderIcon provider={coordinator.provider} size={18} color={theme.colors.foreground} />
      ) : (
        <Icon name="FolderKanban" size={18} color={theme.colors.foregroundMuted} />
      )}
      <View style={styles.cardBody}>
        <Text style={styles.cardTitle} numberOfLines={1}>
          {project.name}
        </Text>
        <View style={styles.counts}>
          {counts.length === 0 ? <Text style={styles.muted}>没有进行中的讨论串</Text> : null}
          {counts.map((status) => (
            <View key={status} style={styles.count}>
              <Dot color={statusColor(theme, status)} />
              <Text style={styles.muted}>
                {STATUS_LABEL[status]} {project.counts[status]}
              </Text>
            </View>
          ))}
        </View>
      </View>
      <Text style={styles.muted}>{relativeTime(project.lastActivityAt)}</Text>
    </Pressable>
  );
}

export function ProjectScreen({ theme, layout, params, navigation, host }: PluginScreenProps) {
  const styles = useStyles(theme, layout.compact);
  const projects = useProjectList();
  // The sidebar opens a project through params; the chooser on this page picks one locally.
  const [picked, setPicked] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  useEffect(() => {
    setPicked(null);
    setCreating(params.new === "1");
  }, [params.project, params.new]);
  const key = picked ?? params.project ?? null;

  const startCreating = useCallback(() => setCreating(true), []);
  const onCreated = useCallback((project: string) => {
    setCreating(false);
    setPicked(project);
  }, []);

  if (creating) {
    return <NewCoordinator theme={theme} hostId={host.id} onCreated={onCreated} />;
  }
  if (projects.isError) {
    return (
      <View style={styles.centered}>
        <Text style={styles.muted}>{projects.error.message}</Text>
      </View>
    );
  }
  if (!projects.data) {
    return (
      <View style={styles.centered}>
        <Text style={styles.muted}>正在读取项目…</Text>
      </View>
    );
  }

  const current = key ? projects.data.projects.find((project) => project.key === key) : undefined;
  if (current) {
    return (
      <ProjectView
        project={current}
        theme={theme}
        compact={layout.compact}
        navigation={navigation}
      />
    );
  }
  if (key) {
    // Just created: the coordinator is starting and the next poll lists it.
    return (
      <View style={styles.centered}>
        <Text style={styles.muted}>总管正在启动…</Text>
      </View>
    );
  }

  if (projects.data.projects.length === 0) {
    return <NewCoordinator theme={theme} hostId={host.id} onCreated={onCreated} />;
  }
  return (
    <ScrollView style={styles.page}>
      <View style={styles.chooser}>
        <Text style={styles.heading}>项目</Text>
        {projects.data.projects.map((project) => (
          <ProjectCard
            key={project.key}
            project={project}
            theme={theme}
            styles={styles}
            onOpen={setPicked}
          />
        ))}
        <Pressable
          accessibilityRole="button"
          style={styles.newButton}
          onPress={startCreating}
          testID="coordinator-new"
        >
          <Icon name="Plus" size={14} color={theme.colors.foregroundMuted} />
          <Text style={styles.muted}>给另一个项目配总管</Text>
        </Pressable>
      </View>
    </ScrollView>
  );
}
