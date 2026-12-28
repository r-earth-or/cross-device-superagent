import { Type } from "typebox";
import { projectExcerpt, type DeviceRegistry } from "../devices.js";
import type { CenterStore } from "../store.js";
import type { ExtraToolSpec } from "../watcher.js";

const PAGE_SIZE = 8;
const normalize = (value: string) => value.normalize("NFKC").toLowerCase();
const result = (value: unknown, isError = false) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value) }],
  isError,
});

export function projectsTool(store: CenterStore, devices: DeviceRegistry): ExtraToolSpec {
  return {
    name: "superagent_projects",
    label: "Search project summaries",
    description: "List projects or match a keyword against project names, paths and full summaries across devices. Use nextOffset for more previews. Pass workerId and exact workspace together to read one full summary.",
    parameters: Type.Object({
      workerId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
      workspace: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
      keyword: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
      offset: Type.Optional(Type.Integer({ minimum: 0 })),
    }, { additionalProperties: false }),
    execute(_id, { workerId, workspace, keyword, offset }) {
      if (workspace && !workerId) return result({ error: "Reading a workspace requires workerId." }, true);
      const term = typeof keyword === "string" ? normalize(keyword.trim()) : "";
      const start = typeof offset === "number" ? offset : 0;
      const projects = [];
      let matched = 0;
      for (const device of store.catalog().devices) {
        if (workerId && device.workerId !== workerId) continue;
        const contexts = device.plugins.filter(plugin => !plugin.disabled).flatMap(plugin => plugin.contexts ?? []);
        const unique = new Map(contexts.map(context => [context.path, context]));
        const summaries = devices.projectSummaries(device.workerId);
        for (const { path, displayName } of unique.values()) {
          const project = { workerId: device.workerId, workspace: path, displayName };
          const text = summaries.get(path)?.text;
          if (workspace) {
            if (path === workspace) return result({ ...project, summary: text ?? null });
            continue;
          }
          if (term && ![path, displayName, text].some(value => value && normalize(value).includes(term))) continue;
          if (matched++ < start) continue;
          if (projects.length === PAGE_SIZE) return result({ projects, nextOffset: start + PAGE_SIZE });
          projects.push({ ...project, summary: text ? projectExcerpt(text) : null });
        }
      }
      if (workspace) return result({ error: "No enabled plugin declares this workspace on the device." }, true);
      return result({ projects });
    },
  };
}

/** Only the main agent can read the global console conversation. */
export function historyTool(store: CenterStore): ExtraToolSpec {
  return {
    name: "superagent_history",
    label: "Read the main conversation",
    description: "Recover recent user and assistant messages missing from this session. Pass nextBefore as before to read older pages. Attachments are returned by reference.",
    parameters: Type.Object({
      before: Type.Optional(Type.Integer({ minimum: 1 })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
    }, { additionalProperties: false }),
    execute(_id, { before, limit }) {
      const page = store.consoleHistory({
        before: typeof before === "number" ? before : undefined,
        limit: typeof limit === "number" ? limit : 10,
      });
      const messages = page.messages.map(({ role, kind, text, source, createdAt, attachments }) => ({
        role, kind, text, source, createdAt,
        ...(attachments?.length && { attachments: attachments.map(({ name, mime, size, path }) => ({ name, mime, size, path })) }),
      }));
      return result({ messages, ...(page.hasMore && { nextBefore: page.nextBefore }) });
    },
  };
}
