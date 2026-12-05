import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, Markdown, ScrollView } from "@getpaseo/plugin/client/ui";
import { useCallback, useMemo, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import type { FileChange, FileEntry, FileScope } from "../shared/ui-rpc.js";
import { useChanges, useDirectory, useFilePreview } from "./data.js";

/**
 * The project's files, read-only: a lazy tree of the directory and the git changes against HEAD.
 * With a thread in scope it shows that thread's working directory, so a thread in a worktree shows
 * its own checkout. Opening a file previews it; opening a change shows its diff.
 */

type Mode = "tree" | "changes";
type PreviewView = "content" | "diff";
interface OpenFile {
  path: string;
  view: PreviewView;
}

const INDENT = 14;

function useStyles(theme: PluginTheme) {
  return useMemo(
    () => ({
      root: { flex: 1, backgroundColor: theme.colors.surface0 },
      bar: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 4,
        paddingHorizontal: 12,
        paddingTop: 10,
        paddingBottom: 6,
      },
      segment: {
        paddingHorizontal: 10,
        height: 26,
        borderRadius: 6,
        justifyContent: "center" as const,
      },
      segmentActive: {
        paddingHorizontal: 10,
        height: 26,
        borderRadius: 6,
        justifyContent: "center" as const,
        backgroundColor: theme.colors.surface2,
      },
      segmentText: { color: theme.colors.foregroundMuted, fontSize: 12 },
      segmentTextActive: {
        color: theme.colors.foreground,
        fontSize: 12,
        fontWeight: "600" as const,
      },
      rootPath: {
        color: theme.colors.foregroundMuted,
        fontSize: 11,
        paddingHorizontal: 16,
        paddingBottom: 4,
      },
      list: { flex: 1 },
      listContent: { paddingBottom: 24 },
      row: ({ pressed }: { pressed: boolean }) => ({
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        paddingRight: 12,
        height: 28,
        backgroundColor: pressed ? theme.colors.surface2 : "transparent",
      }),
      name: { flex: 1, color: theme.colors.foreground, fontSize: 13 },
      size: { color: theme.colors.foregroundMuted, fontSize: 11 },
      code: {
        width: 22,
        textAlign: "center" as const,
        fontSize: 11,
        fontWeight: "600" as const,
        fontFamily: "monospace",
      },
      note: { color: theme.colors.foregroundMuted, fontSize: 12, padding: 16, lineHeight: 18 },
      error: { color: theme.colors.statusDanger, fontSize: 12, padding: 16 },
      header: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        paddingHorizontal: 8,
        height: 40,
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
      headerPath: { flex: 1, color: theme.colors.foreground, fontSize: 12 },
      preview: { flex: 1 },
      previewContent: { padding: 12, paddingBottom: 32 },
    }),
    [theme],
  );
}

type Styles = ReturnType<typeof useStyles>;

function formatSize(bytes: number | undefined): string {
  if (bytes === undefined) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

const LANGUAGE_BY_EXTENSION: Record<string, string> = {
  ts: "ts",
  tsx: "tsx",
  js: "js",
  jsx: "jsx",
  mjs: "js",
  cjs: "js",
  json: "json",
  css: "css",
  scss: "scss",
  html: "html",
  py: "python",
  rs: "rust",
  go: "go",
  sh: "bash",
  yml: "yaml",
  yaml: "yaml",
  toml: "toml",
  sql: "sql",
  swift: "swift",
  kt: "kotlin",
  java: "java",
  rb: "ruby",
  tex: "latex",
};

function extension(path: string): string {
  const name = path.split("/").at(-1) ?? "";
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

/** A fenced block that the text's own backticks cannot close. */
function fence(text: string, language: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const ticks = "`".repeat(Math.max(3, longest + 1));
  return `${ticks}${language}\n${text.replace(/\n$/, "")}\n${ticks}`;
}

/** Markdown files render; everything else shows as code, and a diff as a diff. */
export function previewMarkdown(path: string, view: PreviewView, text: string): string {
  if (view === "diff") return fence(text, "diff");
  const ext = extension(path);
  if (ext === "md" || ext === "mdx") return text;
  return fence(text, LANGUAGE_BY_EXTENSION[ext] ?? "");
}

function changeColor(theme: PluginTheme, code: string): string {
  if (code === "??" || code.includes("A")) return theme.colors.statusSuccess;
  if (code.includes("D")) return theme.colors.statusDanger;
  return theme.colors.statusWarning;
}

function changeLetter(code: string): string {
  if (code === "??") return "U";
  return code.trim().charAt(0) || "M";
}

function Segment({
  value,
  label,
  active,
  styles,
  onSelect,
}: {
  value: Mode;
  label: string;
  active: boolean;
  styles: Styles;
  onSelect(value: Mode): void;
}) {
  const a11y = useMemo(() => ({ selected: active }), [active]);
  const press = useCallback(() => onSelect(value), [onSelect, value]);
  return (
    <Pressable
      accessibilityRole="tab"
      accessibilityState={a11y}
      style={active ? styles.segmentActive : styles.segment}
      onPress={press}
      testID={`coordinator-files-${value}`}
    >
      <Text style={active ? styles.segmentTextActive : styles.segmentText}>{label}</Text>
    </Pressable>
  );
}

function EntryRow({
  scope,
  entry,
  depth,
  theme,
  styles,
  onOpen,
}: {
  scope: FileScope;
  entry: FileEntry;
  depth: number;
  theme: PluginTheme;
  styles: Styles;
  onOpen(file: OpenFile): void;
}) {
  const [expanded, setExpanded] = useState(false);
  const press = useCallback(() => {
    if (entry.kind === "dir") setExpanded((value) => !value);
    else onOpen({ path: entry.path, view: "content" });
  }, [entry.kind, entry.path, onOpen]);
  const indent = useMemo(() => ({ width: 8 + depth * INDENT }), [depth]);
  const isDir = entry.kind === "dir";
  let icon = "File";
  if (isDir) icon = expanded ? "FolderOpen" : "Folder";
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={entry.path}
        style={styles.row}
        onPress={press}
        testID={`coordinator-file-${entry.path}`}
      >
        <View style={indent} />
        <Icon
          name={isDir && expanded ? "ChevronDown" : "ChevronRight"}
          size={12}
          color={isDir ? theme.colors.foregroundMuted : "transparent"}
        />
        <Icon name={icon} size={14} color={theme.colors.foregroundMuted} />
        <Text style={styles.name} numberOfLines={1}>
          {entry.name}
        </Text>
        {isDir ? null : <Text style={styles.size}>{formatSize(entry.size)}</Text>}
      </Pressable>
      {isDir && expanded ? (
        <Directory
          scope={scope}
          path={entry.path}
          depth={depth + 1}
          theme={theme}
          styles={styles}
          onOpen={onOpen}
        />
      ) : null}
    </>
  );
}

function Directory({
  scope,
  path,
  depth,
  theme,
  styles,
  onOpen,
}: {
  scope: FileScope;
  path: string;
  depth: number;
  theme: PluginTheme;
  styles: Styles;
  onOpen(file: OpenFile): void;
}) {
  const listing = useDirectory(scope, path, true);
  if (listing.isError) return <Text style={styles.error}>{listing.error.message}</Text>;
  if (!listing.data) return <ActivityIndicator size="small" color={theme.colors.foregroundMuted} />;
  return (
    <>
      {depth === 0 ? <Text style={styles.rootPath}>{listing.data.root}</Text> : null}
      {depth === 0 && listing.data.entries.length === 0 ? (
        <Text style={styles.note}>这个目录是空的。</Text>
      ) : null}
      {listing.data.entries.map((entry) => (
        <EntryRow
          key={entry.path}
          scope={scope}
          entry={entry}
          depth={depth}
          theme={theme}
          styles={styles}
          onOpen={onOpen}
        />
      ))}
      {listing.data.truncated ? <Text style={styles.note}>只显示了前 1000 项。</Text> : null}
    </>
  );
}

function ChangeRow({
  change,
  theme,
  styles,
  onOpen,
}: {
  change: FileChange;
  theme: PluginTheme;
  styles: Styles;
  onOpen(file: OpenFile): void;
}) {
  const press = useCallback(() => onOpen({ path: change.path, view: "diff" }), [change, onOpen]);
  const codeStyle = useMemo(
    () => [styles.code, { color: changeColor(theme, change.code) }],
    [change.code, styles.code, theme],
  );
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={change.path}
      style={styles.row}
      onPress={press}
      testID={`coordinator-change-${change.path}`}
    >
      <Text style={codeStyle}>{changeLetter(change.code)}</Text>
      <Text style={styles.name} numberOfLines={1}>
        {change.path}
      </Text>
    </Pressable>
  );
}

function ChangeList({
  scope,
  theme,
  styles,
  onOpen,
}: {
  scope: FileScope;
  theme: PluginTheme;
  styles: Styles;
  onOpen(file: OpenFile): void;
}) {
  const changes = useChanges(scope);
  if (changes.isError) return <Text style={styles.error}>{changes.error.message}</Text>;
  if (!changes.data) return <ActivityIndicator size="small" color={theme.colors.foregroundMuted} />;
  if (!changes.data.git)
    return <Text style={styles.note}>这个目录不在 git 仓库里，没有改动可看。</Text>;
  if (changes.data.changes.length === 0) {
    return <Text style={styles.note}>和最近一次提交相比没有改动。</Text>;
  }
  return (
    <>
      {changes.data.changes.map((change) => (
        <ChangeRow
          key={change.path}
          change={change}
          theme={theme}
          styles={styles}
          onOpen={onOpen}
        />
      ))}
    </>
  );
}

function PreviewBody({
  scope,
  file,
  theme,
  styles,
}: {
  scope: FileScope;
  file: OpenFile;
  theme: PluginTheme;
  styles: Styles;
}) {
  const preview = useFilePreview(scope, file.path, file.view);
  if (preview.isError) return <Text style={styles.error}>{preview.error.message}</Text>;
  const data = preview.data;
  if (!data) return <ActivityIndicator size="small" color={theme.colors.foregroundMuted} />;
  if (data.kind === "missing") {
    return (
      <Text style={styles.note}>{file.view === "diff" ? "没有差异。" : "文件不存在了。"}</Text>
    );
  }
  if (data.kind === "binary") {
    return <Text style={styles.note}>二进制文件（{formatSize(data.size)}），不预览。</Text>;
  }
  return (
    <>
      <Markdown>{previewMarkdown(file.path, file.view, data.text)}</Markdown>
      {data.truncated ? <Text style={styles.note}>文件较大，只显示了开头。</Text> : null}
    </>
  );
}

function FilePreview({
  scope,
  file,
  theme,
  styles,
  onBack,
}: {
  scope: FileScope;
  file: OpenFile;
  theme: PluginTheme;
  styles: Styles;
  onBack(): void;
}) {
  return (
    <View style={styles.root} testID="coordinator-file-preview">
      <View style={styles.header}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="返回文件列表"
          style={styles.iconButton}
          onPress={onBack}
        >
          <Icon name="ChevronLeft" size={18} color={theme.colors.foreground} />
        </Pressable>
        <Icon
          name={file.view === "diff" ? "GitCompare" : "FileText"}
          size={14}
          color={theme.colors.foregroundMuted}
        />
        <Text style={styles.headerPath} numberOfLines={1}>
          {file.path}
        </Text>
      </View>
      <ScrollView style={styles.preview} contentContainerStyle={styles.previewContent}>
        <PreviewBody scope={scope} file={file} theme={theme} styles={styles} />
      </ScrollView>
    </View>
  );
}

export function FilesPanel({ scope, theme }: { scope: FileScope; theme: PluginTheme }) {
  const styles = useStyles(theme);
  const [mode, setMode] = useState<Mode>("tree");
  const [open, setOpen] = useState<OpenFile | null>(null);
  const changes = useChanges(scope);
  const back = useCallback(() => setOpen(null), []);
  const changeCount = changes.data?.git ? changes.data.changes.length : 0;

  if (open) {
    return <FilePreview scope={scope} file={open} theme={theme} styles={styles} onBack={back} />;
  }
  return (
    <View style={styles.root} testID="coordinator-files">
      <View style={styles.bar} accessibilityRole="tablist">
        <Segment
          value="tree"
          label="全部文件"
          active={mode === "tree"}
          styles={styles}
          onSelect={setMode}
        />
        <Segment
          value="changes"
          label={changeCount > 0 ? `改动 · ${changeCount}` : "改动"}
          active={mode === "changes"}
          styles={styles}
          onSelect={setMode}
        />
      </View>
      <ScrollView style={styles.list} contentContainerStyle={styles.listContent}>
        {mode === "tree" ? (
          <Directory
            scope={scope}
            path=""
            depth={0}
            theme={theme}
            styles={styles}
            onOpen={setOpen}
          />
        ) : (
          <ChangeList scope={scope} theme={theme} styles={styles} onOpen={setOpen} />
        )}
      </ScrollView>
    </View>
  );
}
