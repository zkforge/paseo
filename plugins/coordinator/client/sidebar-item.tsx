import type { PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow, SidebarSeparator } from "@getpaseo/plugin/client/ui";
import type { PluginTheme } from "@getpaseo/plugin";
import { useCallback, useMemo } from "react";
import { Text, View } from "react-native";
import type { ProjectSummary } from "../shared/ui-rpc.js";
import { useProjectList } from "./data.js";

export const PROJECT_SCREEN = "project";

function RowBadge({
  waiting,
  working,
  theme,
}: {
  waiting: number;
  working: number;
  theme: PluginTheme;
}) {
  const styles = useMemo(
    () => ({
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
      working: { color: theme.colors.foregroundMuted, fontSize: 11 },
    }),
    [theme],
  );
  if (waiting > 0) {
    return (
      <View accessibilityLabel={`${waiting} 个讨论串等你处理`} style={styles.badge}>
        <Text style={styles.badgeText}>{waiting}</Text>
      </View>
    );
  }
  if (working > 0) return <Text style={styles.working}>{working} 进行中</Text>;
  return null;
}

function ProjectRow({
  project,
  active,
  props,
}: {
  project: ProjectSummary;
  active: boolean;
  props: PluginSidebarItemProps;
}) {
  const { openScreen, theme } = props;
  const open = useCallback(
    () =>
      openScreen({
        screenId: PROJECT_SCREEN,
        params: { project: project.key, name: project.name },
      }),
    [openScreen, project.key, project.name],
  );
  const waiting = project.counts.waiting_on_you;
  const working = project.counts.working;
  const trailing = useMemo(
    () => <RowBadge waiting={waiting} working={working} theme={theme} />,
    [theme, waiting, working],
  );
  return (
    <SidebarRow
      id={project.key}
      icon="FolderKanban"
      label={project.name}
      active={active}
      onPress={open}
      trailing={trailing}
    />
  );
}

/**
 * "项目" in the sidebar header, then one row per project with a coordinator. A row's badge counts
 * the threads waiting on the user, so a glance at the sidebar says where to look.
 */
export function ProjectsSidebarItem(props: PluginSidebarItemProps) {
  const { currentScreen, openScreen } = props;
  const projects = useProjectList();
  const onScreen = currentScreen?.screenId === PROJECT_SCREEN;
  const openKey = onScreen ? (currentScreen.params.project ?? null) : null;
  const openHome = useCallback(() => openScreen({ screenId: PROJECT_SCREEN }), [openScreen]);
  const list = projects.data?.projects ?? [];
  return (
    <>
      <SidebarRow
        icon="FolderKanban"
        label="项目"
        active={onScreen && !openKey}
        onPress={openHome}
      />
      {list.length > 0 ? <SidebarSeparator /> : null}
      {list.map((project) => (
        <ProjectRow
          key={project.key}
          project={project}
          active={openKey === project.key}
          props={props}
        />
      ))}
    </>
  );
}
