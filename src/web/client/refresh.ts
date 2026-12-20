/* Refresh scheduling. Every view re-fetches what it shows; the events socket
   only says "something changed". Loaders register once at boot; invalidate()
   coalesces concurrent invalidations into one round of fetches. The drawer
   reads task rows from the list/overview, so it always refreshes last. */

import { state } from "./state.js";

export type Part = "overview" | "tasks" | "history" | "catalog" | "drawer";

const loaders = new Map<Part, () => Promise<void>>();

export function registerLoader(part: Part, loader: () => Promise<void>): void {
  loaders.set(part, loader);
}

/** Loaders for open panels that follow every change the events socket
    announces (no part of their own: they re-fetch only while visible). */
const followers = new Set<() => Promise<void>>();

export function followChanges(loader: () => Promise<void>): () => void {
  followers.add(loader);
  return () => followers.delete(loader);
}

let followPending = false;
const pending = new Set<Part>();
let refreshing = false;

export function invalidate(...parts: Part[]): void {
  const all = parts.length === 0;
  if (all || parts.includes("overview")) pending.add("overview");
  if (all || parts.includes("tasks")) pending.add("tasks");
  if (all || parts.includes("history")) pending.add("history");
  // The catalog is fetched lazily: only when its view is (or was) in use.
  if ((all && (state.view === "devices" || state.catalog !== null)) || parts.includes("catalog")) pending.add("catalog");
  if ((all || parts.includes("drawer")) && state.drawer) pending.add("drawer");
  if (all) followPending = true;
  void runRefresh();
}

async function runRefresh(): Promise<void> {
  if (refreshing) return;
  refreshing = true;
  try {
    while (pending.size || followPending) {
      const parts = new Set(pending);
      pending.clear();
      const jobs: Promise<void>[] = [];
      for (const part of ["overview", "tasks", "history", "catalog"] as const) {
        if (parts.has(part)) {
          const loader = loaders.get(part);
          if (loader) jobs.push(loader());
        }
      }
      if (followPending) {
        followPending = false;
        for (const follower of followers) jobs.push(follower().catch(() => undefined));
      }
      await Promise.all(jobs);
      if (parts.has("drawer")) await loaders.get("drawer")?.();
    }
  } finally {
    refreshing = false;
  }
}
