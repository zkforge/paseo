import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

/**
 * Files one project keeps beside Paseo's own state. A project is the directory the coordinator
 * agent runs in; every thread it opens is tagged with the same key, so their tools find the same
 * files.
 *
 *   <home>/projects/<key>/
 *     project.json          the project's directory
 *     instructions.md       project rules, sent to the coordinator every turn and in every brief
 *     memory.md             shared memory; writes must name the hash they read
 *     threads/<id>.json     one record per thread the coordinator opened
 *     conversations/<id>.json  the coordinator's model transcript
 */

export const threadStatusSchema = z.enum([
  "working",
  "waiting_on_you",
  "ready_for_review",
  "resolved",
]);
export type ThreadStatus = z.infer<typeof threadStatusSchema>;

export const reportedStatusSchema = z.enum(["done", "needs_input", "blocked"]);
export type ReportedStatus = z.infer<typeof reportedStatusSchema>;

const threadRecordSchema = z.object({
  id: z.string(),
  title: z.string(),
  goal: z.string(),
  agentId: z.string(),
  workspaceId: z.string().optional(),
  provider: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** The latest finish notification Paseo delivered for the thread's agent. */
  lastEvent: z
    .object({ event: z.string(), at: z.string(), text: z.string().optional() })
    .optional(),
  /** What the thread said about itself through report_status. */
  reported: z
    .object({ status: reportedStatusSchema, summary: z.string(), at: z.string() })
    .optional(),
  resolvedAt: z.string().optional(),
});
export type ThreadRecord = z.infer<typeof threadRecordSchema>;

export interface MemorySnapshot {
  content: string;
  hash: string;
}

export type MemoryWriteResult =
  | { ok: true; hash: string }
  | { ok: false; reason: "conflict"; current: MemorySnapshot };

export function hashContent(content: string): string {
  return createHash("sha256").update(content).digest("hex").slice(0, 16);
}

export function projectKeyFor(cwd: string): string {
  const resolved = path.resolve(cwd);
  const base =
    path
      .basename(resolved)
      .replace(/[^a-zA-Z0-9_-]/g, "_")
      .slice(0, 40) || "root";
  return `${base}-${hashContent(resolved).slice(0, 10)}`;
}

/** Serializes read-modify-write sections per file inside this process. */
const locks = new Map<string, Promise<unknown>>();
async function withLock<T>(key: string, run: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  const next = previous.then(run, run);
  locks.set(
    key,
    next.catch(() => undefined),
  );
  return next;
}

async function writeAtomic(file: string, content: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temp, content, "utf8");
  await rename(temp, file);
}

async function readText(file: string): Promise<string | null> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export class ProjectStore {
  readonly key: string;
  readonly dir: string;

  constructor(
    readonly home: string,
    key: string,
  ) {
    this.key = key;
    this.dir = path.join(home, "projects", key);
  }

  static forCwd(home: string, cwd: string): ProjectStore {
    return new ProjectStore(home, projectKeyFor(cwd));
  }

  async ensure(cwd: string): Promise<void> {
    const file = path.join(this.dir, "project.json");
    if ((await readText(file)) === null) {
      await writeAtomic(
        file,
        `${JSON.stringify({ cwd: path.resolve(cwd), key: this.key }, null, 2)}\n`,
      );
    }
  }

  // Rules ---------------------------------------------------------------------------------------

  async readInstructions(): Promise<string> {
    return (await readText(path.join(this.dir, "instructions.md"))) ?? "";
  }

  async writeInstructions(content: string): Promise<void> {
    await writeAtomic(path.join(this.dir, "instructions.md"), content);
  }

  // Memory --------------------------------------------------------------------------------------

  private get memoryFile(): string {
    return path.join(this.dir, "memory.md");
  }

  async readMemory(): Promise<MemorySnapshot> {
    const content = (await readText(this.memoryFile)) ?? "";
    return { content, hash: hashContent(content) };
  }

  /** Compare-and-swap: refuses when memory changed since the caller read `baseHash`. */
  async writeMemory(content: string, baseHash: string): Promise<MemoryWriteResult> {
    return withLock(this.memoryFile, async () => {
      const current = await this.readMemory();
      if (current.hash !== baseHash) return { ok: false, reason: "conflict", current };
      await writeAtomic(this.memoryFile, content);
      return { ok: true, hash: hashContent(content) };
    });
  }

  // Threads -------------------------------------------------------------------------------------

  private threadFile(id: string): string {
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error(`Invalid thread id: ${id}`);
    return path.join(this.dir, "threads", `${id}.json`);
  }

  async putThread(record: ThreadRecord): Promise<void> {
    await writeAtomic(this.threadFile(record.id), `${JSON.stringify(record, null, 2)}\n`);
  }

  async getThread(id: string): Promise<ThreadRecord | null> {
    const text = await readText(this.threadFile(id));
    return text === null ? null : threadRecordSchema.parse(JSON.parse(text));
  }

  async listThreads(): Promise<ThreadRecord[]> {
    let names: string[];
    try {
      names = await readdir(path.join(this.dir, "threads"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const records = await Promise.all(
      names
        .filter((name) => name.endsWith(".json"))
        .map((name) => this.getThread(name.slice(0, -5))),
    );
    return records
      .filter((record): record is ThreadRecord => record !== null)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async findThreadByAgent(agentId: string): Promise<ThreadRecord | null> {
    return (await this.listThreads()).find((record) => record.agentId === agentId) ?? null;
  }

  /** Read-modify-write one thread record under the file lock. */
  async updateThread(
    id: string,
    change: (record: ThreadRecord) => ThreadRecord,
  ): Promise<ThreadRecord | null> {
    return withLock(this.threadFile(id), async () => {
      const record = await this.getThread(id);
      if (!record) return null;
      const next = { ...change(record), updatedAt: new Date().toISOString() };
      await this.putThread(next);
      return next;
    });
  }

  // Coordinator transcript ----------------------------------------------------------------------

  private conversationFile(id: string): string {
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error(`Invalid conversation id: ${id}`);
    return path.join(this.dir, "conversations", `${id}.json`);
  }

  async readConversation<T>(id: string): Promise<T | null> {
    const text = await readText(this.conversationFile(id));
    return text === null ? null : (JSON.parse(text) as T);
  }

  async writeConversation(id: string, value: unknown): Promise<void> {
    await writeAtomic(this.conversationFile(id), JSON.stringify(value));
  }
}
