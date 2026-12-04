import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { diffFile, listChanges, listDirectory, readPreview } from "./files.js";

function repo(): string {
  const root = mkdtempSync(path.join(tmpdir(), "coordinator-files-"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@t", ...args]);
  git("init", "-q");
  mkdirSync(path.join(root, "src"));
  writeFileSync(path.join(root, "README.md"), "# Demo\n");
  writeFileSync(path.join(root, "src", "app.ts"), "export const a = 1;\n");
  git("add", ".");
  git("commit", "-q", "-m", "init");
  return root;
}

describe("project files", () => {
  test("lists folders first and hides .git", async () => {
    const root = repo();
    const { entries } = await listDirectory(root, "");
    expect(entries.map((entry) => `${entry.kind}:${entry.path}`)).toEqual([
      "dir:src",
      "file:README.md",
    ]);
    const nested = await listDirectory(root, "src");
    expect(nested.entries).toEqual([
      { name: "app.ts", path: "src/app.ts", kind: "file", size: 20 },
    ]);
  });

  test("refuses paths that leave the project, including through a symlink", async () => {
    const root = repo();
    symlinkSync(tmpdir(), path.join(root, "escape"));
    await expect(readPreview(root, "../etc/passwd")).rejects.toThrow(/outside the project/);
    await expect(listDirectory(root, "escape")).rejects.toThrow(/outside the project/);
  });

  test("previews text and recognises binary files", async () => {
    const root = repo();
    writeFileSync(path.join(root, "logo.bin"), Buffer.from([0x89, 0x50, 0x00, 0x01]));
    expect(await readPreview(root, "README.md")).toEqual({
      kind: "text",
      text: "# Demo\n",
      truncated: false,
    });
    expect(await readPreview(root, "logo.bin")).toEqual({ kind: "binary", size: 4 });
    expect(await readPreview(root, "nope.md")).toEqual({ kind: "missing" });
  });

  test("lists changes against HEAD and diffs modified and new files", async () => {
    const root = repo();
    writeFileSync(path.join(root, "src", "app.ts"), "export const a = 2;\n");
    writeFileSync(path.join(root, "NOTES.md"), "hello\n");
    expect(await listChanges(root)).toEqual([
      { path: "src/app.ts", code: " M" },
      { path: "NOTES.md", code: "??" },
    ]);
    const modified = await diffFile(root, "src/app.ts");
    expect(modified.kind === "text" && modified.text).toContain("+export const a = 2;");
    const added = await diffFile(root, "NOTES.md");
    expect(added.kind === "text" && added.text).toMatch(/^@@ -0,0 \+1 @@\n\+hello/);
  });

  test("a directory outside git has no changes list", async () => {
    const plain = mkdtempSync(path.join(tmpdir(), "coordinator-plain-"));
    expect(await listChanges(plain)).toBeNull();
  });
});
