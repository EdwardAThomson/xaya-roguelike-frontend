/**
 * Where a fog duel's PSI work runs.
 *
 * Every expensive step of a hidden round (backend docs/SPEC_psi_fog_duels.md
 * section 4: the three flights, the querier's answer, and the audit at an
 * opening) goes through a PsiEngine.  There are two:
 *
 *   inlinePsi   the functions in fog.ts and audit.ts, called directly on the
 *               calling thread and returning plain values.  This is the
 *               engine `npm test` uses, and the fallback when no worker can
 *               be started.
 *   PsiWorker   (worker_client.ts) the same functions in a web worker, so
 *               the page keeps drawing and taking input while a flight is
 *               computed.  Returns promises.
 *
 * A caller must accept either: each method returns the value itself or a
 * promise of it (`MaybePromise`).  FogStretch carries on synchronously when
 * it gets a value, which keeps the inline path exactly what it was before
 * the worker existed.
 *
 * Both engines run the same code on the same inputs, so they produce the
 * same bytes; nothing here is consensus-critical beyond what fog.ts already
 * is, because the GSP never sees an exchange.
 */
import { AuditResult, PeerOpening, auditPeer } from "./audit.js";
import {
  DuellistInput, Message1, Message2, Message3, RoundResult, RoundTranscript,
  finalise, message1, message2, message3,
} from "./fog.js";

export type MaybePromise<T> = T | Promise<T>;

export interface PsiEngine {
  /** "inline" runs on the calling thread; "worker" in a web worker. */
  readonly kind: "inline" | "worker";
  message1(p0: DuellistInput): MaybePromise<Message1>;
  message2(p1: DuellistInput, m1: Message1): MaybePromise<Message2>;
  message3(p0: DuellistInput, m2: Message2): MaybePromise<Message3>;
  finalise(me: DuellistInput, t: RoundTranscript): MaybePromise<RoundResult>;
  audit(opening: PeerOpening, t: RoundTranscript): MaybePromise<AuditResult>;
}

/** The PSI functions on the calling thread, synchronous. */
export const inlinePsi: PsiEngine = {
  kind: "inline",
  message1: p0 => message1(p0),
  message2: (p1, m1) => message2(p1, m1),
  message3: (p0, m2) => message3(p0, m2),
  finalise: (me, t) => finalise(me, t),
  audit: (opening, t) => auditPeer(opening, t),
};

/** The operations a worker serves, by name, for the wire protocol. */
export type PsiOp = "message1" | "message2" | "message3" | "finalise" | "audit";

/** Runs one named operation inline.  Shared by the worker and by the
    client's fallback, so both dispatch identically. */
export function runPsiOp(op: PsiOp, args: unknown[]): unknown {
  switch (op) {
    case "message1": return message1(args[0] as DuellistInput);
    case "message2": return message2(args[0] as DuellistInput, args[1] as Message1);
    case "message3": return message3(args[0] as DuellistInput, args[1] as Message2);
    case "finalise": return finalise(args[0] as DuellistInput, args[1] as RoundTranscript);
    case "audit": return auditPeer(args[0] as PeerOpening, args[1] as RoundTranscript);
  }
  throw new Error(`unknown PSI operation ${String(op)}`);
}

/** True when `v` is a promise rather than a value. */
export function isPromise<T>(v: MaybePromise<T>): v is Promise<T> {
  return typeof (v as { then?: unknown })?.then === "function";
}
