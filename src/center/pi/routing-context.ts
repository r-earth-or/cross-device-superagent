import type { ContextEvent, SessionManager } from "@earendil-works/pi-coding-agent";

type RoutingRole = "main" | "watcher";
type UserMessage = Extract<ContextEvent["messages"][number], { role: "user" }>;

/** Keep event data, pending reports, retries and attachments. The other fields
 * are regenerated from current state on each wake. Only touch our envelopes. */
export function durableEvent(role: RoutingRole, text: string): string {
  if (!text.startsWith("{")) return text;
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    return text;
  }
  if (!Array.isArray(payload.workers)) return text;
  if (role === "main") {
    if (typeof payload.routerEvent?.eventId !== "string" || !Array.isArray(payload.tasks)) return text;
    delete payload.conversation;
    delete payload.tasks;
    delete payload.recentTasksWithSessions;
  } else {
    if (typeof payload.coordination?.eventId !== "string" || !payload.coordination.trigger) return text;
    delete payload.task;
  }
  delete payload.workers;
  delete payload.memory;
  return JSON.stringify(payload);
}

function mapText(content: UserMessage["content"], transform: (text: string) => string): UserMessage["content"] {
  if (typeof content === "string") return transform(content);
  let changed = false;
  const updated = content.map(part => {
    if (part.type !== "text") return part;
    const text = transform(part.text);
    if (text === part.text) return part;
    changed = true;
    return { ...part, text };
  });
  return changed ? updated : content;
}

/** Upgrade the active branch once. Respect existing edits and omissions, and
 * leave the original entries intact for inspection and recovery. */
export function trimSavedSnapshots(manager: SessionManager, role: RoutingRole): void {
  for (const { sourceEntry, messages } of manager.buildSessionProjection().entries) {
    const message = messages[0];
    if (sourceEntry.type !== "message" || message?.role !== "user") continue;
    const content = mapText(message.content, text => durableEvent(role, text));
    if (content !== message.content) manager.appendContextEdit(sourceEntry.id, { content });
  }
}

/** Pi calls context before every model step, including continuations after a
 * tool call. Restore the live snapshot on the latest matching event only. */
export function withCurrentSnapshot({ messages }: ContextEvent, stored: string, full: string) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role !== "user") continue;
    const content = mapText(message.content, text => text === stored ? full : text);
    if (content !== message.content) return { messages: messages.with(i, { ...message, content }) };
  }
}
