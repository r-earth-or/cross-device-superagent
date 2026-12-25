import type { ContextQuery, ContextResultBody } from "../protocol/worker-ws.js";
import { sanitizeSecrets } from "../shared/diagnostics.js";
import type { SessionContextProvider } from "./context-sessions.js";

type Search = Extract<ContextQuery, { kind: "search_sessions" }>;
type Fields = Record<"goal" | "prompt" | "summary" | "transcript", string>;
type Entry = { revision: string; fields: Promise<{ text: Fields; incomplete: boolean }> };

// Per plugin instance, in memory only. Never transfer other sessions' text
// to the center or ask a model to summarize them to find a keyword.
const indexes = new WeakMap<SessionContextProvider, Map<string, Entry>>();
const normalize = (text: string) => text.normalize("NFKC").toLowerCase();

async function extract(source: SessionContextProvider, workspace: string, id: string) {
  const text: Fields = { goal: "", prompt: "", summary: "", transcript: "" };
  let incomplete = false;
  if (source.outline) {
    try {
      const outline = await source.outline(workspace, id, {
        onAnswer(answer) { text.transcript = (text.transcript + "\n" + answer).slice(-32_768); },
      });
      if (outline.sessionId !== id) throw new Error("mismatched outline");
      text.goal = outline.goal?.objective ?? "";
      text.prompt = [outline.firstPrompt, ...outline.recentPrompts].join("\n");
      text.summary = outline.compactSummary ?? "";
    } catch { incomplete = true; }
  }
  if (!text.transcript) {
    try {
      if (!source.read) throw new Error("session replay unavailable");
      const tail = await source.read(workspace, id, { tail: true, limitBytes: 32_768 });
      if (tail.sessionId !== id || tail.workspace !== workspace) throw new Error("mismatched transcript");
      text.transcript = tail.excerpt;
    } catch { incomplete = true; }
  }
  for (const field of Object.keys(text) as (keyof Fields)[]) {
    text[field] = normalize(sanitizeSecrets(text[field].slice(-32_768)));
  }
  return { text, incomplete };
}

export async function searchSessions(source: SessionContextProvider, query: Search): Promise<ContextResultBody> {
  const index = indexes.get(source) ?? new Map<string, Entry>();
  indexes.set(source, index);
  const matches: { sessionId: string; field: keyof Fields }[] = [];
  const incomplete: string[] = [];
  const term = normalize(query.keyword);
  const remaining = query.candidates.values();
  async function scan() {
    for (const { sessionId, updatedAt, sizeBytes } of remaining) {
      const key = JSON.stringify([query.workspace, sessionId]);
      const revision = JSON.stringify([updatedAt, sizeBytes]);
      let entry = index.get(key);
      if (entry?.revision !== revision) {
        entry = { revision, fields: extract(source, query.workspace, sessionId) };
      }
      index.delete(key);
      index.set(key, entry);
      if (index.size > 256) index.delete(index.keys().next().value!);
      const result = await entry.fields;
      if (result.incomplete) {
        incomplete.push(sessionId);
        if (index.get(key) === entry) index.delete(key);
      }
      const field = (Object.keys(result.text) as (keyof Fields)[]).find(k => result.text[k].includes(term));
      if (field) matches.push({ sessionId, field });
    }
  }
  await Promise.all([scan(), scan()]);
  return { matches, incomplete };
}
