import type { PluginTheme } from "@getpaseo/plugin";
import { useProject, useProjects, useRpc } from "@getpaseo/plugin/client";
import { Icon, ProviderIcon, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useQueryClient } from "@tanstack/react-query";
import type { ProjectRef } from "@getpaseo/plugin/client";
import { useCallback, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { createCoordinator } from "../shared/ui-rpc.js";
import { queryKeys } from "./data.js";

/** Who thinks for the coordinator. Hosted ones use the user's signed-in CLI; the API loop needs a key. */
const PROVIDERS = [
  { id: "claude", label: "Claude Code", hint: "用你已登录的 Claude Code，不需要 API key" },
  { id: "codex", label: "Codex", hint: "用你已登录的 Codex" },
  { id: "coordinator", label: "Claude API", hint: "插件自带的总管循环，需要 ANTHROPIC_API_KEY" },
] as const;

function useStyles(theme: PluginTheme) {
  return useMemo(
    () => ({
      root: { flex: 1, backgroundColor: theme.colors.surface0 },
      content: {
        padding: 20,
        gap: 16,
        maxWidth: 640,
        width: "100%" as const,
        alignSelf: "center" as const,
      },
      heading: { color: theme.colors.foreground, fontSize: 17, fontWeight: "600" as const },
      lead: { color: theme.colors.foregroundMuted, fontSize: 13, lineHeight: 19 },
      label: { color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: "500" as const },
      list: {
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        overflow: "hidden" as const,
      },
      option: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 10,
        paddingHorizontal: 12,
        paddingVertical: 10,
        borderTopWidth: 1,
        borderColor: theme.colors.border,
      },
      optionFirst: { borderTopWidth: 0 },
      optionSelected: { backgroundColor: theme.colors.surface2 },
      optionBody: { flex: 1, minWidth: 0 },
      optionTitle: { color: theme.colors.foreground, fontSize: 13, fontWeight: "500" as const },
      optionHint: { color: theme.colors.foregroundMuted, fontSize: 12 },
      input: {
        height: 36,
        paddingHorizontal: 10,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        color: theme.colors.foreground,
        fontSize: 13,
      },
      create: {
        height: 36,
        borderRadius: 8,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        backgroundColor: theme.colors.accent,
      },
      createDisabled: {
        height: 36,
        borderRadius: 8,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        backgroundColor: theme.colors.accent,
        opacity: 0.5,
      },
      createText: {
        color: theme.colors.accentForeground,
        fontSize: 13,
        fontWeight: "600" as const,
      },
    }),
    [theme],
  );
}

type Styles = ReturnType<typeof useStyles>;

function useOptionStyle(styles: Styles, first: boolean, selected: boolean) {
  return useMemo(
    () => [
      styles.option,
      first ? styles.optionFirst : null,
      selected ? styles.optionSelected : null,
    ],
    [first, selected, styles],
  );
}

type ProviderChoice = (typeof PROVIDERS)[number];

function ProviderOption({
  option,
  selected,
  first,
  theme,
  styles,
  onSelect,
}: {
  option: ProviderChoice;
  selected: boolean;
  first: boolean;
  theme: PluginTheme;
  styles: Styles;
  onSelect(provider: string): void;
}) {
  const a11y = useMemo(() => ({ selected }), [selected]);
  const style = useOptionStyle(styles, first, selected);
  const press = useCallback(() => onSelect(option.id), [onSelect, option.id]);
  return (
    <Pressable accessibilityRole="radio" accessibilityState={a11y} style={style} onPress={press}>
      <ProviderIcon provider={option.id} size={16} color={theme.colors.foreground} />
      <View style={styles.optionBody}>
        <Text style={styles.optionTitle}>{option.label}</Text>
        <Text style={styles.optionHint}>{option.hint}</Text>
      </View>
      {selected ? <Icon name="Check" size={16} color={theme.colors.accent} /> : null}
    </Pressable>
  );
}

function ProjectOption({
  reference,
  selectedPath,
  first,
  theme,
  styles,
  onSelect,
}: {
  reference: ProjectRef;
  selectedPath: string;
  first: boolean;
  theme: PluginTheme;
  styles: Styles;
  onSelect(rootPath: string): void;
}) {
  const project = useProject(reference, (item) => ({
    displayName: item.displayName,
    rootPath: item.rootPath,
  }));
  const press = useCallback(() => {
    if (project) onSelect(project.rootPath);
  }, [onSelect, project]);
  const selected = project?.rootPath === selectedPath.trim();
  const a11y = useMemo(() => ({ selected }), [selected]);
  const style = useOptionStyle(styles, first, selected);
  if (!project) return null;
  return (
    <Pressable accessibilityRole="radio" accessibilityState={a11y} style={style} onPress={press}>
      <Icon name="Folder" size={16} color={theme.colors.foregroundMuted} />
      <View style={styles.optionBody}>
        <Text style={styles.optionTitle} numberOfLines={1}>
          {project.displayName}
        </Text>
        <Text style={styles.optionHint} numberOfLines={1}>
          {project.rootPath}
        </Text>
      </View>
      {selected ? <Icon name="Check" size={16} color={theme.colors.accent} /> : null}
    </Pressable>
  );
}

/** Starts a coordinator on a directory: a Paseo project the user already has, or a typed path. */
export function NewCoordinator({
  theme,
  hostId,
  onCreated,
}: {
  theme: PluginTheme;
  hostId: string;
  onCreated(project: string, cwd: string): void;
}) {
  const styles = useStyles(theme);
  const toast = useToast();
  const queryClient = useQueryClient();
  const create = useRpc(createCoordinator);
  const projects = useProjects({ hosts: [hostId], orderBy: "displayName" });
  const [cwd, setCwd] = useState("");
  const [provider, setProvider] = useState<string>("claude");
  const [busy, setBusy] = useState(false);

  const disabled = busy || !cwd.trim();
  const submit = useCallback(async () => {
    const path = cwd.trim();
    if (!path) return;
    setBusy(true);
    try {
      const result = await create({ cwd: path, provider });
      await queryClient.invalidateQueries({ queryKey: queryKeys.projects });
      onCreated(result.project, path);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }, [create, cwd, onCreated, provider, queryClient, toast]);

  return (
    <ScrollView style={styles.root} contentContainerStyle={styles.content}>
      <Text style={styles.heading}>给项目配一个总管</Text>
      <Text style={styles.lead}>
        总管是这个项目的常驻负责人：你只跟它说要什么，它负责拆活、开讨论串并行去做、盯进度，做完向你汇报。
      </Text>

      <Text style={styles.label}>项目目录</Text>
      {projects.length > 0 ? (
        <View style={styles.list}>
          {projects.map((reference, index) => (
            <ProjectOption
              key={reference.key}
              reference={reference}
              selectedPath={cwd}
              first={index === 0}
              theme={theme}
              styles={styles}
              onSelect={setCwd}
            />
          ))}
        </View>
      ) : null}
      <TextInput
        style={styles.input}
        value={cwd}
        onChangeText={setCwd}
        placeholder="/Users/you/code/project"
        placeholderTextColor={theme.colors.foregroundMuted}
        autoCapitalize="none"
        autoCorrect={false}
        accessibilityLabel="项目目录"
      />

      <Text style={styles.label}>总管用哪个模型</Text>
      <View style={styles.list}>
        {PROVIDERS.map((option, index) => (
          <ProviderOption
            key={option.id}
            option={option}
            selected={provider === option.id}
            first={index === 0}
            theme={theme}
            styles={styles}
            onSelect={setProvider}
          />
        ))}
      </View>

      <Pressable
        accessibilityRole="button"
        disabled={disabled}
        style={disabled ? styles.createDisabled : styles.create}
        onPress={submit}
        testID="coordinator-create"
      >
        <Text style={styles.createText}>{busy ? "正在启动…" : "启动总管"}</Text>
      </Pressable>
    </ScrollView>
  );
}
