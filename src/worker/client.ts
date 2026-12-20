import WebSocket from "ws";
import {
  WORKER_SOCKET_ID_HEADER, WORKER_SOCKET_MAX_PAYLOAD, centerMessageSchema,
  type CenterMessage, type WorkerMessage, type RunActivity,
} from "../protocol/worker-ws.js";
import { logError } from "../shared/diagnostics.js";
import type { Register } from "../protocol/index.js";

export class WorkerSocketClient {
  private socket?: WebSocket;
  private heartbeat?: NodeJS.Timeout;
  private reconnect?: NodeJS.Timeout;
  private ready = false;
  private stopped = false;
  private retryMs = 250;

  constructor(
    private readonly url: string,
    private readonly token: string,
    private readonly registration: Register,
    private readonly receive: (message: CenterMessage) => void,
    private readonly runs?: () => RunActivity[],
  ) {}

  connect(): void {
    if (this.stopped || this.socket) return;
    const socket = new WebSocket(this.url, {
      handshakeTimeout: 10_000,
      maxPayload: WORKER_SOCKET_MAX_PAYLOAD,
      headers: {
        Authorization: `Bearer ${this.token}`,
        [WORKER_SOCKET_ID_HEADER]: this.registration.workerId,
      },
    });
    this.socket = socket;
    let lastPing = Date.now();
    socket.on("ping", () => { lastPing = Date.now(); });
    socket.on("open", () => this.write({ type: "register", body: this.registration }));
    socket.on("message", (raw, binary) => {
      try {
        if (binary) throw new Error("unexpected binary message from center");
        const message = centerMessageSchema.parse(JSON.parse(raw.toString()));
        if (message.type === "registered") {
          if (this.ready) throw new Error("duplicate worker registration receipt");
          this.ready = true;
          this.retryMs = 250;
          lastPing = Date.now();
          const heartbeat = () => {
            if (Date.now() - lastPing > 45_000) socket.terminate();
            else this.write({ type: "heartbeat", ...(message.runActivity && this.runs && { runs: this.runs() }) });
          };
          this.heartbeat = setInterval(heartbeat, 15_000);
          if (message.runActivity) heartbeat();
        } else if (!this.ready) {
          throw new Error("center event received before registration");
        }
        this.receive(message);
      } catch (err) {
        logError("worker socket message", err);
        socket.terminate();
      }
    });
    socket.on("error", err => logError("worker socket", err));
    socket.on("close", () => {
      this.socket = undefined;
      this.ready = false;
      clearInterval(this.heartbeat);
      if (!this.stopped) {
        this.reconnect = setTimeout(() => this.connect(), this.retryMs);
        this.retryMs = Math.min(this.retryMs * 2, 10_000);
      }
    });
  }

  /** Registered with the center: messages sent now are delivered (best effort). */
  isReady(): boolean {
    return this.ready;
  }

  send(message: WorkerMessage): void {
    if (this.ready) this.write(message);
  }

  private write(message: WorkerMessage): void {
    const socket = this.socket;
    if (socket?.readyState !== WebSocket.OPEN) return;
    socket.send(JSON.stringify(message), error => {
      if (error) socket.terminate();
    });
  }

  /**
   * Register again with the current registration body (after a plugin was
   * installed or removed). The socket closes gracefully, so messages already
   * sent still reach the center, and the close handler reconnects.
   */
  reregister(): void {
    const socket = this.socket;
    if (!socket) return;
    this.retryMs = 250;
    socket.close(1012, "re-register");
    setTimeout(() => { if (this.socket === socket) socket.terminate(); }, 5_000).unref();
  }

  close(): void {
    this.stopped = true;
    this.ready = false;
    clearInterval(this.heartbeat);
    clearTimeout(this.reconnect);
    this.socket?.terminate();
  }
}
