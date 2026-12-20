import { logError } from "../../shared/diagnostics.js";
import type {
  DecideCallback,
  ExtraToolSpec,
  InspectCallback,
  PromptInput,
  RouteCallback,
  SessionFactory,
  SessionLike,
} from "../watcher.js";

export interface Turn {
  taskId: string | null;
  eventId: string;
  applied: boolean;
  /** Whether the user interrupted this in-flight turn. */
  interrupted?: boolean;
  /** Whether a user-visible answer was already written for this turn. */
  answered?: boolean;
  /** Inbox rowid boundary captured with the router prompt payload. */
  progressBoundary?: number;
}

/**
 * One agent session slot (the main router session or one task's watcher).
 * Owns its serialized prompt mutex and its active tool binding, so parallel
 * slots never mix up which event a decision belongs to.
 */
export class Slot {
  session: SessionLike | null = null;
  active: Turn | null = null;
  unavailableReason: string | null = null;
  private mutex: Promise<void> = Promise.resolve();
  private initFlight: Promise<SessionLike | null> | null = null;
  private disposed = false;

  constructor(
    readonly role: "main" | "watcher",
    readonly rootId: string | null,
    private readonly deps: {
      systemPrompt: string;
      sessionDir: string;
      savedFile(): string | null;
      factory(): Promise<SessionFactory | null>;
      decide?(slot: Slot): DecideCallback;
      route?(slot: Slot): RouteCallback;
      inspect?: InspectCallback;
      extraTools?: ExtraToolSpec[];
      onSessionFile?(file: string): void;
      onFailure?(reason: string): void;
      onActivityChange?(): void;
    },
  ) {}

  async ensure(): Promise<SessionLike | null> {
    if (this.disposed) return null;
    if (this.session) return this.session;
    if (!this.initFlight) {
      this.initFlight = this.create().finally(() => {
        this.initFlight = null;
      });
    }
    return this.initFlight;
  }

  private async create(): Promise<SessionLike | null> {
    if (this.disposed || this.session) return this.session;
    try {
      const factory = await this.deps.factory();
      if (!factory) throw new Error("pi runtime unavailable");
      const session = await factory({
        role: this.role,
        rootId: this.rootId,
        systemPrompt: this.deps.systemPrompt,
        sessionDir: this.deps.sessionDir,
        savedFile: this.deps.savedFile(),
        ...(this.deps.decide && { decide: this.deps.decide(this) }),
        ...(this.deps.route && { route: this.deps.route(this) }),
        ...(this.deps.inspect && { inspect: this.deps.inspect }),
        ...(this.deps.extraTools && { extraTools: this.deps.extraTools }),
      });
      if (this.disposed) {
        session.dispose();
        return null;
      }
      this.session = session;
      this.unavailableReason = null;
      if (session.sessionFile) this.deps.onSessionFile?.(String(session.sessionFile));
      return session;
    } catch (err) {
      logError(`${this.role} session initialization`, err);
      this.unavailableReason = err instanceof Error ? err.message : "pi initialization failed";
      this.deps.onFailure?.(this.unavailableReason);
      return null;
    }
  }

  /**
   * Serialize one prompt at a time on this session; the tool binding is
   * per-slot and lives inside the same critical section. The binding must be
   * set in here rather than by the caller: several events share the main slot
   * through a single queue, so a binding set outside the mutex can be
   * overwritten before this prompt even starts, and a decision meant for one
   * event would be validated against another event's binding.
   */
  prompt(text: string, turn: Turn, input?: PromptInput): Promise<{ prompted: boolean }> {
    const run = this.mutex.then(async (): Promise<{ prompted: boolean }> => {
      if (this.disposed) return { prompted: false };
      const session = await this.ensure();
      if (!session || this.disposed) return { prompted: false };
      this.active = turn;
      this.deps.onActivityChange?.();
      try {
        await (input?.images?.length ? session.prompt(text, { images: input.images }) : session.prompt(text));
      } finally {
        this.active = null;
        this.deps.onActivityChange?.();
      }
      return { prompted: true };
    });
    this.mutex = run.then(() => undefined, error => {
      logError(`${this.role} session prompt`, error);
    });
    return run;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.initFlight;
    const session = this.session;
    this.session = null;
    if (session) {
      try {
        if (this.active && session.abort) await session.abort();
      } catch (error) {
        logError(`${this.role} session abort`, error);
      }
      session.dispose();
    }
    // Clear the binding after awaiting the in-flight prompt: a completed
    // prompt can re-populate active mid-dispose, and a stale binding would
    // make the slot look live long after disposal.
    await this.mutex;
    this.active = null;
  }
}
