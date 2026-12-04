import type { PluginTheme } from "@getpaseo/plugin";
import type { ThreadStatus } from "../shared/ui-rpc.js";

/** Board groups in the order the user reads them: what needs them first. */
export const STATUS_ORDER: readonly ThreadStatus[] = [
  "waiting_on_you",
  "working",
  "ready_for_review",
  "resolved",
];

export const STATUS_LABEL: Record<ThreadStatus, string> = {
  waiting_on_you: "等你处理",
  working: "进行中",
  ready_for_review: "待验收",
  resolved: "已解决",
};

export const STATUS_ICON: Record<ThreadStatus, string> = {
  waiting_on_you: "CircleAlert",
  working: "LoaderCircle",
  ready_for_review: "CircleCheck",
  resolved: "CircleCheckBig",
};

export function statusColor(theme: PluginTheme, status: ThreadStatus): string {
  switch (status) {
    case "waiting_on_you":
      return theme.colors.statusWarning;
    case "working":
      return theme.colors.accent;
    case "ready_for_review":
      return theme.colors.statusSuccess;
    case "resolved":
      return theme.colors.foregroundMuted;
  }
}

/** "刚刚", "5 分钟前", "3 小时前", "2 天前", then the date. */
export function relativeTime(iso: string | null, now: number = Date.now()): string {
  if (!iso) return "";
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return "";
  const minutes = Math.floor((now - then) / 60_000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days} 天前`;
  const date = new Date(then);
  return `${date.getMonth() + 1}月${date.getDate()}日`;
}

/** Provider id without the model, as a short label: "claude/opus" → "Claude". */
export function providerLabel(provider: string): string {
  const id = provider.split("/")[0] ?? provider;
  const known: Record<string, string> = {
    claude: "Claude Code",
    codex: "Codex",
    opencode: "OpenCode",
    copilot: "Copilot",
    coordinator: "Claude API",
  };
  return known[id] ?? id;
}
