import type { ConsoleHistoryMessage, ConsoleHistoryQuery, DialogueEntry } from "../../protocol/console.js";
import { MAIN_DIALOGUE_KEY, type StoreContext } from "./types.js";

export function dialogueMessageId(taskId: string | null, entryId: string): string {
  return `${taskId || "main"}:${entryId}`;
}

/**
 * Console dialogue streams and the console request ledger. The main
 * conversation is one global stream keyed by MAIN_DIALOGUE_KEY; task flows
 * are keyed by their root task id.
 */
export class DialogueStore {
  constructor(private readonly ctx: StoreContext) {}

  private get db() { return this.ctx.db; }

  saveDialogue(taskId: string | null, entries: DialogueEntry[]): void {
    const insert = this.db.prepare("INSERT OR IGNORE INTO console_dialogue(task_id, entry_id, entry) VALUES(?, ?, ?)");
    for (const entry of entries) insert.run(taskId ?? MAIN_DIALOGUE_KEY, entry.id, JSON.stringify(entry));
  }

  dialogueSequence(taskId: string | null, entryId: string): number {
    const row = this.db.prepare("SELECT sequence FROM console_dialogue WHERE task_id = ? AND entry_id = ?")
      .get(taskId ?? MAIN_DIALOGUE_KEY, entryId);
    return row ? Number(row.sequence) : 0;
  }

  consoleHistory(query: ConsoleHistoryQuery) {
    const ascending = query.after !== undefined;
    const streamKey = query.taskId ?? MAIN_DIALOGUE_KEY;
    const rows = this.db.prepare(`
      SELECT sequence, task_id, entry FROM console_dialogue
      WHERE task_id = ? AND (? IS NULL OR sequence < ?) AND (? IS NULL OR sequence > ?)
      ORDER BY sequence ${ascending ? "ASC" : "DESC"} LIMIT ?
    `).all(streamKey, query.before ?? null, query.before ?? null,
      query.after ?? null, query.after ?? null, query.limit + 1);
    const messages = rows.slice(0, query.limit).map(row => {
      const entry = JSON.parse(String(row.entry)) as DialogueEntry;
      const taskId = String(row.task_id);
      return {
        ...entry,
        id: dialogueMessageId(taskId, entry.id),
        sequence: Number(row.sequence),
        taskId: taskId === MAIN_DIALOGUE_KEY ? null : taskId,
      } satisfies ConsoleHistoryMessage;
    });
    if (!ascending) messages.reverse();
    return { messages, hasMore: rows.length > query.limit, nextBefore: messages[0]?.sequence ?? null };
  }

  getConsoleRequest(requestId: string): { payload: string; taskId: string } | null {
    const row = this.db.prepare("SELECT payload, task_id FROM console_requests WHERE request_id = ?").get(requestId);
    return row ? { payload: String(row.payload), taskId: String(row.task_id) } : null;
  }

  saveConsoleRequest(requestId: string, payload: string, taskId: string): void {
    this.db.prepare("INSERT INTO console_requests(request_id, payload, task_id) VALUES(?, ?, ?)")
      .run(requestId, payload, taskId);
  }
}
