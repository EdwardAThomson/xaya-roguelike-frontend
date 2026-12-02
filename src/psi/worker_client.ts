/**
 * The page's side of the PSI worker (worker.ts): a PsiEngine whose every
 * call is a promise answered by the worker.
 *
 * startPsiEngine() is what the app calls before a fog duel.  It starts a
 * small pool of workers (PsiPool) and waits for them to report ready; if
 * there is no Worker, or none loads or answers in time, it loads libsodium
 * on the main thread instead and returns inlinePsi.  A round's flights run
 * one after another, so the pool only helps where independent calls are in
 * flight together: the audit at an opening, one call per hidden round.  A fog duel is then exactly as it
 * was before the worker existed: correct, with a hitch per flight.
 *
 * If a worker that started fine dies later, every request it still owed
 * and every later one runs inline.  The operations are pure functions of
 * their inputs, so running one again elsewhere gives the same bytes.
 */
import { initPsi } from "./backend.js";
import { PsiEngine, PsiOp, inlinePsi, runPsiOp } from "./engine.js";
import { AuditResult, PeerOpening } from "./audit.js";
import {
  DuellistInput, Message1, Message2, Message3, Prepared, RoundResult, RoundTranscript,
} from "./fog.js";

interface Pending {
  op: PsiOp;
  args: unknown[];
  started: number;
  resolve(v: unknown): void;
  reject(e: Error): void;
}

type Reply =
  | { ready: string }
  | { id: number; ok: true; value: unknown }
  | { id: number; ok: false; error: string };

/** How long a worker may take to load libsodium and say it is ready. */
const READY_TIMEOUT_MS = 15000;

export class PsiWorker implements PsiEngine {
  readonly kind = "worker" as const;
  /** The backend the worker reported ("libsodium" or "noble"). */
  backendName = "";
  /** Set once the worker has died; every call then runs inline. */
  private dead: string | null = null;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private inlineReady: Promise<void> | null = null;
  /** Optional: told how long each call took, for diagnostics. */
  onTiming: ((op: PsiOp, ms: number, where: "worker" | "inline") => void) | null = null;

  private constructor(private worker: Worker) {
    worker.onmessage = ev => this.onReply(ev.data as Reply);
    worker.onerror = ev => {
      ev.preventDefault();
      this.die(ev.message || "worker error");
    };
  }

  /**
   * Starts a worker and resolves once it is ready to serve, or rejects if
   * it cannot load.
   */
  static start(url: URL, timeoutMs = READY_TIMEOUT_MS): Promise<PsiWorker> {
    return new Promise((resolve, reject) => {
      let w: Worker;
      try { w = new Worker(url, { type: "module" }); }
      catch (e) { reject(e instanceof Error ? e : new Error(String(e))); return; }
      const timer = setTimeout(() => {
        w.terminate();
        reject(new Error(`the PSI worker did not start within ${timeoutMs} ms`));
      }, timeoutMs);
      w.onerror = ev => {
        ev.preventDefault();
        clearTimeout(timer);
        w.terminate();
        reject(new Error(`the PSI worker failed to load: ${ev.message || "error"}`));
      };
      w.onmessage = ev => {
        const r = ev.data as Reply;
        if (!("ready" in r)) return;
        clearTimeout(timer);
        const engine = new PsiWorker(w);
        engine.backendName = r.ready;
        resolve(engine);
      };
    });
  }

  private onReply(r: Reply): void {
    if ("ready" in r) return;
    const p = this.pending.get(r.id);
    if (!p) return;
    this.pending.delete(r.id);
    this.onTiming?.(p.op, performance.now() - p.started, "worker");
    if (r.ok) p.resolve(r.value);
    else p.reject(new Error(r.error));
  }

  /** The worker is gone: finish what it owed, and everything after, here. */
  private die(reason: string): void {
    if (this.dead !== null) return;
    this.dead = reason;
    console.warn(`[psi] worker stopped (${reason}); running PSI on the main thread`);
    try { this.worker.terminate(); } catch { /* already gone */ }
    const owed = [...this.pending.values()];
    this.pending.clear();
    for (const p of owed) void this.runInline(p.op, p.args).then(p.resolve, p.reject);
  }

  private async runInline(op: PsiOp, args: unknown[]): Promise<unknown> {
    this.inlineReady ??= initPsi().catch(() => { /* noble serves */ });
    await this.inlineReady;
    const t = performance.now();
    const v = runPsiOp(op, args);
    this.onTiming?.(op, performance.now() - t, "inline");
    return v;
  }

  private call<T>(op: PsiOp, args: unknown[]): Promise<T> {
    if (this.dead !== null) return this.runInline(op, args) as Promise<T>;
    return new Promise<T>((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, { op, args, started: performance.now(),
                             resolve: resolve as (v: unknown) => void, reject });
      try {
        this.worker.postMessage({ id, op, args });
      } catch (e) {
        // Not cloneable or the worker is gone: either way, run it here.
        this.pending.delete(id);
        this.runInline(op, args).then(v => resolve(v as T), reject);
      }
    });
  }

  message1(p0: DuellistInput): Promise<Message1> { return this.call("message1", [p0]); }
  message2(p1: DuellistInput, m1: Message1): Promise<Message2> {
    return this.call("message2", [p1, m1]);
  }
  message3(p0: DuellistInput, m2: Message2): Promise<Message3> {
    return this.call("message3", [p0, m2]);
  }
  prepare(me: DuellistInput): Promise<Prepared> { return this.call("prepare", [me]); }
  reply(p1: DuellistInput, prepared: Prepared, m1: Message1): Promise<Message2> {
    return this.call("reply", [p1, prepared, m1]);
  }
  finalise(me: DuellistInput, t: RoundTranscript): Promise<RoundResult> {
    return this.call("finalise", [me, t]);
  }
  audit(opening: PeerOpening, t: RoundTranscript): Promise<AuditResult> {
    return this.call("audit", [opening, t]);
  }

  /** Calls sent and not yet answered. */
  get load(): number { return this.pending.size; }

  /** Stops the worker.  Calls after this run inline. */
  terminate(): void { this.die("terminated"); }
}

/**
 * Several PsiWorkers behind one engine: each call goes to the worker with
 * the fewest calls outstanding.  The operations are pure, so which worker
 * answers never changes the bytes.
 */
export class PsiPool implements PsiEngine {
  readonly kind = "worker" as const;
  constructor(readonly workers: PsiWorker[]) {
    if (workers.length === 0) throw new Error("PsiPool: no workers");
  }
  get backendName(): string { return this.workers[0].backendName; }
  set onTiming(f: PsiWorker["onTiming"]) { for (const w of this.workers) w.onTiming = f; }

  private pick(): PsiWorker {
    let best = this.workers[0];
    for (const w of this.workers) if (w.load < best.load) best = w;
    return best;
  }

  message1(p0: DuellistInput) { return this.pick().message1(p0); }
  message2(p1: DuellistInput, m1: Message1) { return this.pick().message2(p1, m1); }
  message3(p0: DuellistInput, m2: Message2) { return this.pick().message3(p0, m2); }
  prepare(me: DuellistInput) { return this.pick().prepare(me); }
  reply(p1: DuellistInput, prepared: Prepared, m1: Message1) {
    return this.pick().reply(p1, prepared, m1);
  }
  finalise(me: DuellistInput, t: RoundTranscript) { return this.pick().finalise(me, t); }
  audit(opening: PeerOpening, t: RoundTranscript) { return this.pick().audit(opening, t); }

  terminate(): void { for (const w of this.workers) w.terminate(); }
}

/** How many workers to start: one per spare core, at most four. */
function poolSize(): number {
  const cores = typeof navigator !== "undefined" ? navigator.hardwareConcurrency || 2 : 2;
  return Math.max(1, Math.min(4, cores - 1));
}

let shared: Promise<PsiEngine> | null = null;

/**
 * The engine for this page's fog duels: a worker when one starts, else
 * the main thread with libsodium loaded.  Started once and shared.
 */
export function startPsiEngine(): Promise<PsiEngine> {
  shared ??= (async (): Promise<PsiEngine> => {
    if (typeof Worker !== "undefined") {
      const url = new URL("./worker.js", import.meta.url);
      const started = await Promise.allSettled(
        Array.from({ length: poolSize() }, () => PsiWorker.start(url)));
      const workers = started.flatMap(r => r.status === "fulfilled" ? [r.value] : []);
      if (workers.length > 0) {
        console.info(`[psi] ${workers.length} worker(s) ready (${workers[0].backendName})`);
        return new PsiPool(workers);
      }
      const why = started.find(r => r.status === "rejected") as PromiseRejectedResult | undefined;
      console.warn("[psi] no worker; running PSI on the main thread", why?.reason);
    }
    try { await initPsi(); }
    catch (e) { console.warn("[psi] libsodium failed to load; using the fallback", e); }
    return inlinePsi;
  })();
  return shared;
}

