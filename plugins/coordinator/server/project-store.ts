import { createHash, randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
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
 *     summary.md            rolling summary of the coordinator's older turns; same hash rule
 *     metrics.jsonl         one line per model request: prompt tokens, compactions
 *     coordinators.json     hand-offs between coordinator agents (old id -> successor id)
 *     inbox.json            thread events held for a batched report, and the user's presence
 *     decisions/<id>.json   decision cards threads posted for the user
 *     threads/<id>.json     one record per thread the coordinator opened
 *     conversations/<id>.json  the coordinator's model transcript
 *     conversations/<id>.archive.jsonl  messages compaction took out of the transcript, in order
 */

export const threadStatusSchema = z.enum(["working", "waiting_on_you", "idle", "resolved"]);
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
  /** The coordinator agent that opened the thread; its events wake that agent (or its successor). */
  coordinatorAgentId: z.string().optional(),
});
export type ThreadRecord = z.infer<typeof threadRecordSchema>;

export interface MemorySnapshot {
  content: string;
  hash: string;
}

export type MemoryWriteResult =
  | { ok: true; hash: string }
  | { ok: false; reason: "conflict"; current: MemorySnapshot };

/** One model request of a coordinator, for the context-size numbers. */
export interface MetricRecord {
  at: string;
  conversationId: string;
  /** "turn" for the coordinator's own requests, "compaction" for the summary model's. */
  kind: "turn" | "compaction" | "handoff";
  epoch: number;
  promptTokens: number;
  outputTokens: number;
  cachedTokens: number;
  /** Messages in the transcript the request carried. */
  messages?: number;
  note?: string;
}

export interface HandoffState {
  /** Retired coordinator agent id -> the agent that took over. */
  successors: Record<string, string>;
  /** Coordinators asked to write a hand-off, by agent id. */
  pending: Record<string, { requestedAt: string; summaryWrittenAt?: string }>;
  /** Successors whose takeover turn has not ended yet; that turn never starts a hand-off. */
  takingOver?: Record<string, true>;
}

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

async function compareAndSwap(
  file: string,
  content: string,
  baseHash: string,
): Promise<MemoryWriteResult> {
  return withLock(file, async () => {
    const existing = (await readText(file)) ?? "";
    const current = { content: existing, hash: hashContent(existing) };
    if (current.hash !== baseHash) return { ok: false, reason: "conflict", current };
    await writeAtomic(file, content);
    return { ok: true, hash: hashContent(content) };
  });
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
    return compareAndSwap(this.memoryFile, content, baseHash);
  }

  // Rolling summary -----------------------------------------------------------------------------

  private get summaryFile(): string {
    return path.join(this.dir, "summary.md");
  }

  async readSummary(): Promise<MemorySnapshot> {
    const content = (await readText(this.summaryFile)) ?? "";
    return { content, hash: hashContent(content) };
  }

  /** Same rule as memory: the user may edit it while a compaction writes it. */
  async writeSummary(content: string, baseHash: string): Promise<MemoryWriteResult> {
    return compareAndSwap(this.summaryFile, content, baseHash);
  }

  // Metrics -------------------------------------------------------------------------------------

  private get metricsFile(): string {
    return path.join(this.dir, "metrics.jsonl");
  }

  async appendMetric(record: MetricRecord): Promise<void> {
    await withLock(this.metricsFile, async () => {
      await mkdir(this.dir, { recursive: true });
      await appendFile(this.metricsFile, `${JSON.stringify(record)}\n`, "utf8");
    });
  }

  /** The newest `limit` records, oldest first. */
  async readMetrics(limit = 500): Promise<MetricRecord[]> {
    const text = (await readText(this.metricsFile)) ?? "";
    return text
      .split("\n")
      .filter(Boolean)
      .slice(-limit)
      .flatMap((line) => {
        try {
          return [JSON.parse(line) as MetricRecord];
        } catch {
          return [];
        }
      });
  }

  // Coordinator hand-offs -----------------------------------------------------------------------

  private get handoffFile(): string {
    return path.join(this.dir, "coordinators.json");
  }

  async readHandoffs(): Promise<HandoffState> {
    const text = await readText(this.handoffFile);
    const parsed = text ? (JSON.parse(text) as Partial<HandoffState>) : {};
    return {
      successors: parsed.successors ?? {},
      pending: parsed.pending ?? {},
      takingOver: parsed.takingOver ?? {},
    };
  }

  async updateHandoffs(change: (state: HandoffState) => HandoffState): Promise<HandoffState> {
    return withLock(this.handoffFile, async () => {
      const next = change(await this.readHandoffs());
      await writeAtomic(this.handoffFile, `${JSON.stringify(next, null, 2)}\n`);
      return next;
    });
  }

  /** The coordinator that answers for `agentId` now: itself, or the last agent it handed off to. */
  async currentCoordinator(agentId: string): Promise<string> {
    const { successors } = await this.readHandoffs();
    let current = agentId;
    for (let hops = 0; hops < 100 && successors[current]; hops += 1) current = successors[current]!;
    return current;
  }

  // Small JSON state files (inbox, decisions) --------------------------------------------------

  private jsonFile(name: string): string {
    if (!/^[a-zA-Z0-9_-]+(\/[a-zA-Z0-9_-]+)?$/.test(name)) throw new Error(`Invalid name: ${name}`);
    return path.join(this.dir, `${name}.json`);
  }

  async readJson<T>(name: string): Promise<T | null> {
    const text = await readText(this.jsonFile(name));
    return text === null ? null : (JSON.parse(text) as T);
  }

  /** Read-modify-write under the file lock. `change` gets null when the file does not exist. */
  async updateJson<T>(name: string, change: (current: T | null) => T): Promise<T> {
    const file = this.jsonFile(name);
    return withLock(file, async () => {
      const text = await readText(file);
      const next = change(text === null ? null : (JSON.parse(text) as T));
      await writeAtomic(file, `${JSON.stringify(next, null, 2)}\n`);
      return next;
    });
  }

  /** Every `<dir>/*.json` file, parsed; unreadable files are skipped. */
  async listJson<T>(dir: string): Promise<T[]> {
    let names: string[];
    try {
      names = await readdir(path.join(this.dir, dir));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const values = await Promise.all(
      names
        .filter((name) => name.endsWith(".json"))
        .map((name) => this.readJson<T>(`${dir}/${name.slice(0, -5)}`).catch(() => null)),
    );
    return values.filter((value): value is NonNullable<typeof value> => value !== null);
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

  /** Keeps what compaction removed from the model transcript, so nothing is lost. */
  async archiveMessages(id: string, messages: unknown[]): Promise<void> {
    if (messages.length === 0) return;
    const file = this.conversationFile(id).replace(/\.json$/, ".archive.jsonl");
    await withLock(file, async () => {
      await mkdir(path.dirname(file), { recursive: true });
      await appendFile(
        file,
        messages.map((message) => `${JSON.stringify(message)}\n`).join(""),
        "utf8",
      );
    });
  }
}
