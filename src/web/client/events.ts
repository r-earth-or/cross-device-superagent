/* Live events: the /console/events WebSocket carries invalidations and the
   current assistant draft. While
   the socket is down a slow poll keeps the page fresh. The upgrade is
   authenticated by the HttpOnly session cookie via the console subprotocol;
   browsers cannot set headers on a WebSocket and no token is ever stored in
   script-readable storage. */

import { backoffDelay } from "./core.js";
import { invalidate } from "./refresh.js";
import type { ConsoleAssistantDraft } from "./types.js";

const CONSOLE_SUBPROTOCOL = "superagent.console.v1";
const POLL_MS = 5000;

export interface LiveEvents {
  start(): void;
  restart(): void;
  stop(): void;
}

export function createEvents(onDraft: (draft: ConsoleAssistantDraft | null) => void): LiveEvents {
  let socket: WebSocket | null = null;
  let attempt = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let poller: ReturnType<typeof setInterval> | null = null;
  let stopped = false;

  function startPolling(): void {
    if (poller) return;
    poller = setInterval(() => invalidate(), POLL_MS);
  }

  function stopPolling(): void {
    if (poller !== null) clearInterval(poller);
    poller = null;
  }

  function connect(): void {
    if (stopped) return;
    const scheme = window.location.protocol === "https:" ? "wss:" : "ws:";
    let ws: WebSocket;
    try {
      ws = new WebSocket(`${scheme}//${window.location.host}/console/events`, [CONSOLE_SUBPROTOCOL]);
    } catch {
      scheduleReconnect();
      return;
    }
    socket = ws;
    ws.addEventListener("message", event => {
      if (socket !== ws) return;
      let message: { type?: string; draft?: ConsoleAssistantDraft | null };
      try {
        message = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (message.type === "ready") {
        attempt = 0;
        stopPolling();
        // Catch up on anything missed while disconnected.
        invalidate();
      } else if (message.type === "invalidate") {
        invalidate();
      } else if (message.type === "assistant_draft" && (message.draft === null ||
          (typeof message.draft?.id === "string" && typeof message.draft.text === "string"))) {
        onDraft(message.draft);
      }
    });
    ws.addEventListener("close", () => {
      if (socket !== ws) return;
      socket = null;
      onDraft(null);
      scheduleReconnect();
    });
  }

  function scheduleReconnect(): void {
    if (stopped) return;
    startPolling();
    const delay = backoffDelay(attempt++);
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(connect, delay);
  }

  return {
    start: connect,
    restart() {
      attempt = 0;
      if (timer !== null) clearTimeout(timer);
      const old = socket;
      socket = null;
      onDraft(null);
      old?.close();
      connect();
    },
    stop() {
      stopped = true;
      if (timer !== null) clearTimeout(timer);
      stopPolling();
      socket?.close();
      onDraft(null);
    },
  };
}
