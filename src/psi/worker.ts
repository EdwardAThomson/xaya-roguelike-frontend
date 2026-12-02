/**
 * The PSI web worker: runs fog.ts and audit.ts off the page's main thread.
 *
 * Loaded by worker_client.ts as a module worker (dist/psi/worker.js).  A
 * worker does not see the page's import map, so this file and everything
 * it imports must resolve without one: tools/vendor.mjs rewrites the bare
 * package specifiers in dist/psi/ and dist/vendor/ into relative paths
 * after tsc.  A build that skipped that step (plain `tsc`) leaves a worker
 * that cannot load, and the client falls back to running inline.
 *
 * Protocol, one request at a time per id, answered in arrival order:
 *   in   { id, op, args }
 *   out  { id, ok: true, value } | { id, ok: false, error }
 * plus one unsolicited { ready: backendName } once libsodium has loaded
 * (or failed to, in which case the noble backend serves).
 */
import { backend, initPsi } from "./backend.js";
import { PsiOp, runPsiOp } from "./engine.js";

interface Request { id: number; op: PsiOp; args: unknown[]; }

const scope = self as unknown as {
  onmessage: ((ev: MessageEvent<Request>) => void) | null;
  postMessage(message: unknown): void;
};

const ready: Promise<void> = initPsi()
  .catch(e => { console.warn("[psi worker] libsodium failed to load; using noble", e); })
  .then(() => { scope.postMessage({ ready: backend().name }); });

scope.onmessage = ev => {
  const { id, op, args } = ev.data;
  // Every request waits on the same promise, so they still run in the
  // order they arrived.
  void ready.then(() => {
    try {
      scope.postMessage({ id, ok: true, value: runPsiOp(op, args) });
    } catch (e) {
      scope.postMessage({ id, ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  });
};
