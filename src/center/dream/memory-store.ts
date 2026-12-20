import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

export const MEMORY_RECOMMENDED_LINES = 200;
export const TOPIC_RECOMMENDED_BYTES = 24 * 1024;
export const DREAMS_MAX_ENTRIES = 30;

export interface MemorySnapshot {
  index: string | null;
  topics: Record<string, string | null>;
}

export function validateTopicSlug(slug: string): string {
  const clean = slug.trim();
  if (
    !clean ||
    clean.length > 120 ||
    clean.includes("/") ||
    clean.includes("\\") ||
    clean.includes("\0") ||
    clean.includes("..") ||
    clean.startsWith(".")
  ) {
    throw new Error(`invalid topic slug "${slug}": unsafe path characters`);
  }
  return clean;
}

/**
 * File-backed memory store under <workspaceDir>/memory/:
 * - MEMORY.md: compact index (<= 200 lines, <= 16 KiB)
 * - topics/<slug>.md: topic-split detailed notes (<= 24 KiB each)
 * - DREAMS.md: human-readable dream & rollback diary
 */
export class DreamMemoryStore {
  readonly memoryDir: string;
  readonly topicsDir: string;
  readonly indexPath: string;
  readonly diaryPath: string;

  constructor(workspaceDir: string) {
    this.memoryDir = path.join(workspaceDir, "memory");
    this.topicsDir = path.join(this.memoryDir, "topics");
    this.indexPath = path.join(this.memoryDir, "MEMORY.md");
    this.diaryPath = path.join(this.memoryDir, "DREAMS.md");
  }

  private ensureDirs(): void {
    mkdirSync(this.topicsDir, { recursive: true });
  }

  readIndex(): string | null {
    if (!existsSync(this.indexPath)) return null;
    return readFileSync(this.indexPath, "utf8");
  }

  writeIndex(content: string, onBeforeWrite?: () => void): { lines: number; bytes: number; warning?: string } {
    const normalized = content.replace(/\r\n?/g, "\n").trimEnd() + "\n";
    const lines = normalized === "\n" ? 0 : normalized.slice(0, -1).split("\n").length;
    const bytes = Buffer.byteLength(normalized, "utf8");
    const warning = lines > MEMORY_RECOMMENDED_LINES
      ? `MEMORY.md is ${lines} lines; consider keeping it around ${MEMORY_RECOMMENDED_LINES} lines by moving details into topics`
      : undefined;
    onBeforeWrite?.();
    this.ensureDirs();
    writeFileSync(this.indexPath, normalized, "utf8");
    return { lines, bytes, ...(warning && { warning }) };
  }

  listTopics(): string[] {
    if (!existsSync(this.topicsDir)) return [];
    return readdirSync(this.topicsDir)
      .filter(name => name.endsWith(".md"))
      .map(name => name.slice(0, -3))
      .filter(slug => {
        try {
          validateTopicSlug(slug);
          return true;
        } catch {
          return false;
        }
      })
      .sort();
  }

  topicPath(slug: string): string {
    return path.join(this.topicsDir, `${validateTopicSlug(slug)}.md`);
  }

  readTopic(slug: string): string | null {
    const file = this.topicPath(slug);
    return existsSync(file) ? readFileSync(file, "utf8") : null;
  }

  writeTopic(slug: string, content: string, onBeforeWrite?: () => void): { deleted: boolean; bytes: number; warning?: string } {
    const file = this.topicPath(slug);
    const trimmed = content.replace(/\r\n?/g, "\n").trim();
    if (!trimmed) {
      onBeforeWrite?.();
      if (existsSync(file)) rmSync(file, { force: true });
      return { deleted: true, bytes: 0 };
    }
    const normalized = `${trimmed}\n`;
    const bytes = Buffer.byteLength(normalized, "utf8");
    const warning = bytes > TOPIC_RECOMMENDED_BYTES
      ? `topic "${slug}" is ${bytes} bytes; consider keeping topic notes concise`
      : undefined;
    onBeforeWrite?.();
    this.ensureDirs();
    writeFileSync(file, normalized, "utf8");
    return { deleted: false, bytes, ...(warning && { warning }) };
  }

  deleteTopic(slug: string, onBeforeWrite?: () => void): boolean {
    const file = this.topicPath(slug);
    onBeforeWrite?.();
    if (!existsSync(file)) return false;
    rmSync(file, { force: true });
    return true;
  }

  readDiary(): string | null {
    if (!existsSync(this.diaryPath)) return null;
    return readFileSync(this.diaryPath, "utf8");
  }

  appendDiary(entry: { runId: string; timestamp: string; trigger: string; summary: string; highlights?: string[] }): void {
    this.ensureDirs();
    const lines = [
      `## ${entry.timestamp} (${entry.trigger}) · \`${entry.runId}\``,
      entry.summary.trim(),
      ...(entry.highlights?.length ? entry.highlights.map(item => `- ${item.trim()}`) : []),
    ];
    const block = lines.join("\n");
    const existing = this.readDiary();
    const blocks = existing
      ? existing.split(/\n(?=## )/).map(part => part.trim()).filter(Boolean)
      : [];
    const next = [block, ...blocks].slice(0, DREAMS_MAX_ENTRIES).join("\n\n") + "\n";
    writeFileSync(this.diaryPath, next, "utf8");
  }

  /** Read MEMORY.md for main-router payload injection. */
  readMemoryForPrompt(maxChars = 8000): string | null {
    const text = this.readIndex();
    if (!text || !text.trim()) return null;
    const trimmed = text.trim();
    return trimmed.length <= maxChars ? trimmed : `${trimmed.slice(0, maxChars - 1)}…`;
  }

  snapshotFiles(extraTopicSlugs: string[] = []): MemorySnapshot {
    const topics: Record<string, string | null> = {};
    const slugs = new Set([...this.listTopics(), ...extraTopicSlugs.map(s => validateTopicSlug(s))]);
    for (const slug of slugs) topics[slug] = this.readTopic(slug);
    return { index: this.readIndex(), topics };
  }

  restoreFiles(snapshot: MemorySnapshot): void {
    this.ensureDirs();
    if (snapshot.index === null) {
      if (existsSync(this.indexPath)) rmSync(this.indexPath, { force: true });
    } else {
      writeFileSync(this.indexPath, snapshot.index, "utf8");
    }
    const existingTopics = new Set(this.listTopics());
    for (const slug of existingTopics) {
      if (!(slug in snapshot.topics)) {
        rmSync(this.topicPath(slug), { force: true });
      }
    }
    for (const [slug, content] of Object.entries(snapshot.topics)) {
      const file = this.topicPath(slug);
      if (content === null) {
        if (existsSync(file)) rmSync(file, { force: true });
      } else {
        writeFileSync(file, content, "utf8");
      }
    }
  }
}
