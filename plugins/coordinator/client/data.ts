import { useRpc } from "@getpaseo/plugin/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect } from "react";
import { AppState } from "react-native";
import {
  getBoard,
  getContext,
  listChanges,
  listFiles,
  listProjects,
  presencePing,
  readFile,
  type FileScope,
} from "../shared/ui-rpc.js";

/**
 * Board data is polled: thread records change on disk when a thread reports or finishes, which
 * no Paseo event announces. Live agent status (running, permission) is read per row from the
 * client's own agent state, so a row's spinner reacts at once; the poll fills in the rest.
 */
const BOARD_POLL_MS = 3_000;
const PROJECTS_POLL_MS = 8_000;

export const queryKeys = {
  projects: ["coordinator", "projects"] as const,
  board: (project: string) => ["coordinator", "board", project] as const,
  context: (project: string) => ["coordinator", "context", project] as const,
  files: (scope: FileScope) =>
    ["coordinator", "files", scope.project, scope.threadId ?? ""] as const,
};

/** Files change under agents' hands; refetch while the panel is open. */
const FILES_POLL_MS = 5_000;

export function useProjectList() {
  const list = useRpc(listProjects);
  return useQuery({
    queryKey: queryKeys.projects,
    queryFn: () => list({}),
    refetchInterval: PROJECTS_POLL_MS,
  });
}

export function useBoard(project: string) {
  const get = useRpc(getBoard);
  return useQuery({
    queryKey: queryKeys.board(project),
    queryFn: () => get({ project }),
    refetchInterval: BOARD_POLL_MS,
  });
}

export function useProjectContext(project: string) {
  const get = useRpc(getContext);
  return useQuery({
    queryKey: queryKeys.context(project),
    queryFn: () => get({ project }),
  });
}

/** Refetches the board and the project list, after the user changed a thread. */
export function useRefreshBoard(project: string) {
  const client = useQueryClient();
  return useCallback(() => {
    void client.invalidateQueries({ queryKey: queryKeys.board(project) });
    void client.invalidateQueries({ queryKey: queryKeys.projects });
  }, [client, project]);
}

export function useDirectory(scope: FileScope, path: string, enabled: boolean) {
  const list = useRpc(listFiles);
  return useQuery({
    queryKey: [...queryKeys.files(scope), "dir", path],
    queryFn: () => list({ ...scope, path }),
    enabled,
    refetchInterval: FILES_POLL_MS,
  });
}

export function useChanges(scope: FileScope) {
  const list = useRpc(listChanges);
  return useQuery({
    queryKey: [...queryKeys.files(scope), "changes"],
    queryFn: () => list(scope),
    refetchInterval: FILES_POLL_MS,
  });
}

export function useFilePreview(scope: FileScope, path: string, view: "content" | "diff") {
  const read = useRpc(readFile);
  return useQuery({
    queryKey: [...queryKeys.files(scope), view, path],
    queryFn: () => read({ ...scope, path, view }),
    refetchInterval: FILES_POLL_MS,
  });
}

/** Paseo has no presence API: an open, visible project page tells the plugin the user is here. */
const PRESENCE_PING_MS = 60_000;

export function usePresence(project: string) {
  const ping = useRpc(presencePing);
  useEffect(() => {
    const send = () => {
      if (AppState.currentState !== "active") return;
      void ping({ project }).catch(() => undefined);
    };
    send();
    const timer = setInterval(send, PRESENCE_PING_MS);
    // Coming back to the app counts at once, so a held catch-up arrives without waiting a minute.
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") send();
    });
    return () => {
      clearInterval(timer);
      subscription.remove();
    };
  }, [ping, project]);
}
