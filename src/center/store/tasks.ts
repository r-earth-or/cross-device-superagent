import { randomUUID } from "node:crypto";
import type { TaskStatus } from "../dispatch-state.js";
import { now, type StoreContext, type TaskRow } from "./types.js";

/** Task rows: creation, filtering, archival and status updates. */
export class TaskStore {
  constructor(private readonly ctx: StoreContext) {}

  private get db() { return this.ctx.db; }

  createTask(text: string, rootId?: string): TaskRow {
    const ts = now();
    const taskId = randomUUID();
    return this.ctx.store.transaction(() => {
      this.db.prepare("INSERT INTO tasks(task_id, text, status, created_at, updated_at) VALUES(?, ?, 'pending', ?, ?)")
        .run(taskId, text, ts, ts);
      if (rootId) {
        this.db.prepare("INSERT INTO coordination_children(child_id, root_id) VALUES(?, ?)").run(taskId, rootId);
      }
      return { taskId, text, status: "pending", summary: null, createdAt: ts, updatedAt: ts, archivedAt: null };
    });
  }

  private taskFromRow(row: Record<string, unknown>): TaskRow {
    return {
      taskId: String(row.task_id),
      text: String(row.text),
      status: row.status as TaskStatus,
      summary: row.summary == null ? null : String(row.summary),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      archivedAt: row.archived_at == null ? null : String(row.archived_at),
    };
  }

  getTask(taskId: string): TaskRow | null {
    const row = this.db.prepare("SELECT * FROM tasks WHERE task_id = ?").get(taskId) as Record<string, unknown> | undefined;
    return row ? this.taskFromRow(row) : null;
  }

  listTasks(): TaskRow[] {
    const rows = this.db.prepare("SELECT * FROM tasks ORDER BY created_at").all() as Record<string, unknown>[];
    return rows.map(row => this.taskFromRow(row));
  }

  listRootTasks(): TaskRow[] {
    const rows = this.db.prepare(`
      SELECT tasks.* FROM tasks
      WHERE NOT EXISTS (SELECT 1 FROM coordination_children WHERE child_id = tasks.task_id)
      ORDER BY tasks.updated_at DESC, tasks.rowid DESC
    `).all();
    return rows.map(row => this.taskFromRow(row));
  }

  setArchived(taskId: string, archived: boolean): boolean {
    const task = this.getTask(taskId);
    if (!task) return false;
    if ((task.archivedAt !== null) === archived) return true;
    this.db.prepare("UPDATE tasks SET archived_at = ? WHERE task_id = ?")
      .run(archived ? now() : null, taskId);
    return true;
  }

  listTasksFiltered(filter: { status?: string; archived?: boolean; q?: string }): TaskRow[] {
    // The product task list holds root tasks only: internal step children are
    // execution detail of their root's coordination, never a user task.
    const clauses: string[] = ["NOT EXISTS (SELECT 1 FROM coordination_children WHERE child_id = tasks.task_id)"];
    const params: string[] = [];
    if (filter.status) {
      const statuses = filter.status.split(",").map(value => value.trim()).filter(Boolean);
      clauses.push(`status IN (${statuses.map(() => "?").join(",")})`);
      params.push(...statuses);
    }
    if (filter.archived !== undefined) {
      clauses.push(filter.archived ? "archived_at IS NOT NULL" : "archived_at IS NULL");
    }
    if (filter.q) {
      clauses.push("(text LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\')");
      const escaped = filter.q.replace(/[\\%_]/g, "\\$&");
      const pattern = `%${escaped}%`;
      params.push(pattern, pattern);
    }
    const rows = this.db.prepare(`
      SELECT tasks.* FROM tasks WHERE ${clauses.join(" AND ")} ORDER BY tasks.updated_at DESC, tasks.rowid DESC
    `).all(...params) as Record<string, unknown>[];
    return rows.map(row => this.taskFromRow(row));
  }

  updateTaskStatus(taskId: string, status: TaskStatus, summary?: string | null): void {
    if (summary === undefined) {
      this.db.prepare("UPDATE tasks SET status = ?, updated_at = ? WHERE task_id = ?").run(status, now(), taskId);
    } else {
      this.db.prepare("UPDATE tasks SET status = ?, summary = ?, updated_at = ? WHERE task_id = ?").run(status, summary, now(), taskId);
    }
  }
}
