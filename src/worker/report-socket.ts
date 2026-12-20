import { createServer, createConnection, type Server, type Socket } from "node:net";
import { chmodSync, lstatSync, unlinkSync } from "node:fs";
import { matchesSecret } from "../shared/auth.js";
import { z } from "zod";
import { reportBodySchema, reportKindSchema, uuidSchema, type Receipt, type Report } from "../protocol/index.js";
import { loadBinding, workerIpcEndpoint, type WorkerState } from "./state.js";

const MAX_PAYLOAD = 48 * 1024;
const READ_TIMEOUT_MS = 30_000;
const CONNECTION_GUARD_MS = 45_000;

const wireSchema = z.strictObject({
  bindingId: uuidSchema,
  capability: z.string().min(1).max(256),
  reportId: z.uuid(),
  kind: reportKindSchema,
  body: reportBodySchema,
});

async function readBounded(socket: Socket, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;
    const fail = (err: Error) => {
      if (!done) {
        done = true;
        reject(err);
      }
    };
    socket.on("data", chunk => {
      total += chunk.length;
      if (total > limit) {
        socket.destroy();
        fail(new Error("payload too large"));
        return;
      }
      chunks.push(chunk);
    });
    socket.on("end", () => {
      if (!done) {
        done = true;
        resolve(Buffer.concat(chunks));
      }
    });
    socket.on("error", fail);
    setTimeout(() => fail(new Error("read timeout")), READ_TIMEOUT_MS).unref();
  });
}

export interface ReportServerHandle {
  close(): Promise<void>;
}

type ProbeResult = "live" | "orphan" | "unknown";

/** Probe whether a live server is already answering on the socket path. */
function probeSocket(socketPath: string): Promise<ProbeResult> {
  return new Promise(resolve => {
    let settled = false;
    const done = (result: ProbeResult) => {
      if (!settled) {
        settled = true;
        resolve(result);
      }
    };
    const probe = createConnection(socketPath);
    probe.on("connect", () => {
      probe.destroy();
      done("live");
    });
    probe.on("error", (err: NodeJS.ErrnoException) => {
      done(err.code === "ECONNREFUSED" || err.code === "ENOENT" ? "orphan" : "unknown");
    });
    setTimeout(() => {
      probe.destroy();
      done("unknown");
    }, 1_000).unref();
  });
}

function isNamedPipe(socketPath: string): boolean {
  return socketPath.startsWith("\\\\.\\pipe\\");
}

// Compare the entry across the asynchronous probe before unlinking an orphan.
async function clearOrphan(socketPath: string): Promise<void> {
  if (isNamedPipe(socketPath)) {
    const probe = await probeSocket(socketPath);
    if (probe === "live") throw new Error(`report socket already served by a live process: ${socketPath}`);
    return;
  }
  const before = lstatSync(socketPath, { throwIfNoEntry: false });
  if (!before) return;
  if (!before.isSocket()) {
    throw new Error(`refusing to clean up non-socket file at report path: ${socketPath}`);
  }
  if (typeof process.getuid === "function" && before.uid !== process.getuid()) {
    throw new Error(`refusing to clean up report socket owned by another user: ${socketPath}`);
  }
  const probe = await probeSocket(socketPath);
  if (probe === "live") throw new Error(`report socket already served by a live process: ${socketPath}`);
  if (probe === "unknown") throw new Error(`cannot determine the state of the existing report socket: ${socketPath}`);
  const check = lstatSync(socketPath, { throwIfNoEntry: false });
  if (!check) return;
  if (check.dev !== before.dev || check.ino !== before.ino) {
    throw new Error(`report socket changed while being inspected; refusing to remove: ${socketPath}`);
  }
  try {
    unlinkSync(socketPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
}

export async function lockWorkerState(state: WorkerState): Promise<ReportServerHandle> {
  const socketPath = workerIpcEndpoint(state.stateDir, "daemon");
  await clearOrphan(socketPath);
  const lock = createServer(connection => connection.destroy());
  await new Promise<void>((resolve, reject) => {
    lock.once("error", reject);
    lock.listen(socketPath, () => {
      lock.removeListener("error", reject);
      resolve();
    });
  });
  return { close: () => new Promise(resolve => lock.close(() => resolve())) };
}

// The private directory restricts access by uid. The capability authenticates a
// helper invocation against the binding record on this single daemon socket.
export async function serveReportSocket(
  state: WorkerState,
  client: { report(body: Report): Promise<Receipt> },
): Promise<ReportServerHandle> {
  const socketPath = state.reportSocketPath;
  await clearOrphan(socketPath);

  // allowHalfOpen is required: the report helper writes its payload and ends
  // its writable side immediately, long before the asynchronous center
  // round-trip can produce the receipt. Without it the server socket would
  // close its own writable side as soon as the client's FIN arrives and the
  // receipt could never be delivered.
  // In-flight connections are tracked explicitly (net.Server has no
  // closeAllConnections) so an orderly close never leaves the process hanging.
  const connections = new Set<Socket>();
  const server: Server = createServer({ allowHalfOpen: true }, socket => {
    connections.add(socket);
    socket.on("close", () => connections.delete(socket));
    void (async () => {
      const guard = setTimeout(() => socket.destroy(), CONNECTION_GUARD_MS);
      guard.unref();
      socket.on("close", () => clearTimeout(guard));
      let responded = false;
      const respond = (value: unknown) => {
        if (responded) return;
        responded = true;
        try {
          socket.write(JSON.stringify(value), () => socket.end());
        } catch {
          socket.destroy();
        }
      };
      try {
        const raw = await readBounded(socket, MAX_PAYLOAD);
        let parsedWire: unknown;
        try {
          parsedWire = JSON.parse(raw.toString("utf8"));
        } catch {
          respond({ error: "invalid json" });
          return;
        }
        const wire = wireSchema.safeParse(parsedWire);
        if (!wire.success) {
          respond({ error: "invalid report payload" });
          return;
        }
        const record = loadBinding(state, wire.data.bindingId);
        if (!record) {
          respond({ error: "unknown binding" });
          return;
        }
        if (!matchesSecret(record.capability, wire.data.capability)) {
          respond({ error: "bad capability" });
          return;
        }
        // Resumed sessions may report after completion. The center owns deduplication.
        const receipt: Receipt = await client.report({
          bindingId: record.bindingId,
          harnessSessionRef: record.harnessSessionRef,
          reportId: wire.data.reportId,
          kind: wire.data.kind,
          body: wire.data.body,
        });
        if (receipt.reportId !== wire.data.reportId) {
          respond({ error: "center receipt does not match the requested report id" });
          return;
        }
        respond(receipt);
      } catch (err) {
        respond({ error: err instanceof Error ? err.message : "report failed" });
      }
    })();
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.removeListener("error", reject);
      if (!isNamedPipe(socketPath)) {
        try {
          chmodSync(socketPath, 0o600);
        } catch {
          // the private 0700 parent directory still guards the socket
        }
      }
      server.on("error", () => {
        // swallow late server errors; the report path fails per-request
      });
      resolve({
        // Orderly close stops accepting and drops in-flight connections, but
        // deliberately leaves the socket path in place: the path belongs to
        // the binding record and a future owner decides with a live-probe and
        // orphan verification whether it may be reused.
        close: () =>
          new Promise(done => {
            server.close(() => done());
            // net.Server has no closeAllConnections: destroy the explicitly
            // tracked in-flight sockets so the close callback can fire and the
            // worker process is never kept alive by a lingering connection.
            for (const socket of [...connections]) {
              socket.destroy();
            }
          }),
      });
    });
  });
}

/**
 * Client side used by the report helper command: send one JSON payload to the
 * private socket and resolve with the worker's reply.
 */
export async function sendReportToSocket(socketPath: string, payload: unknown): Promise<unknown> {
  const socket = createConnection(socketPath);
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;
    const fail = (err: Error) => {
      if (!done) {
        done = true;
        socket.destroy();
        reject(err);
      }
    };
    socket.on("connect", () => {
      const encoded = Buffer.from(JSON.stringify(payload), "utf8");
      if (encoded.length > MAX_PAYLOAD) {
        fail(new Error("payload too large"));
        return;
      }
      socket.end(encoded);
    });
    socket.on("data", chunk => {
      total += chunk.length;
      if (total > MAX_PAYLOAD) {
        fail(new Error("response too large"));
        return;
      }
      chunks.push(chunk);
    });
    socket.on("end", () => {
      if (done) return;
      done = true;
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("invalid response from worker"));
      }
    });
    socket.on("error", fail);
    setTimeout(() => fail(new Error("worker socket timeout")), 30_000).unref();
  });
}
