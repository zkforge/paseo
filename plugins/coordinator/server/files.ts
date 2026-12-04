import { execFile } from "node:child_process";
import { open, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { FileChange, FileEntry } from "../shared/ui-rpc.js";

/**
 * Read-only access to one directory tree for the project screen's Files tab. Every path the
 * client sends is relative to `root`; one that resolves outside it, through `..` or a symlink, is
 * refused.
 */

const run = promisify(execFile);

/** Directory listings stop here; the client shows that the list was cut. */
const MAX_ENTRIES = 1000;
/** Previews read at most this much of a file. */
const MAX_PREVIEW_BYTES = 256 * 1024;
/** Bytes sniffed for a NUL to call a file binary, as git does. */
const SNIFF_BYTES = 8000;
const HIDDEN = new Set([".git"]);

export class OutsideRootError extends Error {
  constructor(readonly requested: string) {
    super(`Path is outside the project: ${requested}`);
    this.name = "OutsideRootError";
  }
}

function within(root: string, target: string): boolean {
  return target === root || target.startsWith(root + path.sep);
}

/** The absolute path for `relative` under `root`, after following symlinks. */
export async function resolveInside(root: string, relative: string): Promise<string> {
  const realRoot = await realpath(root);
  const lexical = path.resolve(realRoot, relative);
  if (!within(realRoot, lexical)) throw new OutsideRootError(relative);
  const real = await realpath(lexical).catch(() => lexical);
  if (!within(realRoot, real)) throw new OutsideRootError(relative);
  return real;
}

function toPosix(relative: string): string {
  return relative.split(path.sep).join("/");
}

export async function listDirectory(
  root: string,
  relative: string,
): Promise<{ entries: FileEntry[]; truncated: boolean }> {
  const dir = await resolveInside(root, relative);
  const dirents = await readdir(dir, { withFileTypes: true });
  const visible = dirents.filter((dirent) => !HIDDEN.has(dirent.name));
  const entries: FileEntry[] = [];
  for (const dirent of visible.slice(0, MAX_ENTRIES)) {
    const entryPath = toPosix(path.posix.join(relative, dirent.name));
    let isDir = dirent.isDirectory();
    let size: number | undefined;
    if (dirent.isSymbolicLink() || dirent.isFile()) {
      const info = await stat(path.join(dir, dirent.name)).catch(() => null);
      if (!info) continue;
      isDir = info.isDirectory();
      if (info.isFile()) size = info.size;
    }
    entries.push({
      name: dirent.name,
      path: entryPath,
      kind: isDir ? "dir" : "file",
      ...(size === undefined ? {} : { size }),
    });
  }
  entries.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return { entries, truncated: visible.length > MAX_ENTRIES };
}

export type FilePreview =
  | { kind: "text"; text: string; truncated: boolean }
  | { kind: "binary"; size: number }
  | { kind: "missing" };

export async function readPreview(root: string, relative: string): Promise<FilePreview> {
  const file = await resolveInside(root, relative);
  const info = await stat(file).catch(() => null);
  if (!info?.isFile()) return { kind: "missing" };
  const handle = await open(file, "r");
  try {
    const length = Math.min(info.size, MAX_PREVIEW_BYTES);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, 0);
    if (buffer.subarray(0, SNIFF_BYTES).includes(0)) return { kind: "binary", size: info.size };
    return { kind: "text", text: buffer.toString("utf8"), truncated: info.size > length };
  } finally {
    await handle.close();
  }
}

async function git(root: string, args: string[]): Promise<string> {
  const { stdout } = await run("git", ["-c", "core.quotePath=false", ...args], {
    cwd: root,
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout;
}

/** Changes against HEAD, or null when `root` is not inside a git repository. */
export async function listChanges(root: string): Promise<FileChange[] | null> {
  const inside = await git(root, ["rev-parse", "--is-inside-work-tree"]).catch(() => "");
  if (inside.trim() !== "true") return null;
  const output = await git(root, [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    "--",
    ".",
  ]);
  const prefix = (await git(root, ["rev-parse", "--show-prefix"])).trim();
  const fields = output.split("\0");
  const changes: FileChange[] = [];
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index]!;
    if (field.length < 4) continue;
    const code = field.slice(0, 2);
    // Renames and copies carry the old path in the next field.
    if (code.startsWith("R") || code.startsWith("C")) index += 1;
    const fromRepoRoot = field.slice(3);
    const relative =
      prefix && fromRepoRoot.startsWith(prefix) ? fromRepoRoot.slice(prefix.length) : fromRepoRoot;
    changes.push({ path: relative, code });
  }
  return changes;
}

/** Drops git's header lines; the preview already names the file. */
function hunksOnly(diff: string): string {
  const start = diff.search(/^@@/m);
  return start > 0 ? diff.slice(start) : diff;
}

/** The file's diff against HEAD; a new or untracked file shows as fully added. */
export async function diffFile(root: string, relative: string): Promise<FilePreview> {
  const file = await resolveInside(root, relative);
  const target = path.relative(await realpath(root), file) || ".";
  const tracked = await git(root, ["ls-files", "--error-unmatch", "--", target])
    .then(() => true)
    .catch(() => false);
  const hasHead = await git(root, ["rev-parse", "--verify", "HEAD"])
    .then(() => true)
    .catch(() => false);
  let text: string;
  if (tracked && hasHead) {
    text = await git(root, ["diff", "HEAD", "--", target]);
  } else {
    // `--no-index` exits 1 when the files differ, which they always do here.
    text = await git(root, ["diff", "--no-index", "--", "/dev/null", target]).catch(
      (error: { stdout?: string }) => {
        if (typeof error.stdout === "string") return error.stdout;
        throw error;
      },
    );
  }
  text = hunksOnly(text);
  if (!text.trim()) return { kind: "missing" };
  const truncated = text.length > MAX_PREVIEW_BYTES;
  return { kind: "text", text: truncated ? text.slice(0, MAX_PREVIEW_BYTES) : text, truncated };
}
