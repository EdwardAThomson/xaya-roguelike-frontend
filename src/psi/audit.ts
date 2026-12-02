/**
 * Audit of a peer's side of one hidden round's exchange (backend
 * docs/SPEC_psi_fog_duels.md section 6), mirroring PSI_Cpp's
 * src/audit.cpp steps 4 and 5: recompute every byte the peer should have
 * sent from its opened seed and sets, byte-compare with what arrived, and
 * report the first mismatch.
 *
 * What does not carry over from PSI_Cpp's audit, by the fog spec (4b):
 * - step 1 (signatures): phase 1 flights are unsigned;
 * - step 2 (commitment opening): the binding commitment is the 4a duel
 *   commitment over (action, salt), which the runner checks at the opening
 *   before calling this; the seed here is derived from the opened salt;
 * - seed-derived dummies: padding is the public section 4a strings;
 * - step 3 (legality of the opened state) is the runner's replay, which is
 *   also where the peer's sight and position sets come from.
 *
 * As in PSI_Cpp, the peer's transformed flight is recomputed from the
 * peer's opened scalar and the blinded points the auditor itself sent, so
 * nothing of the auditor's own needs opening.
 */
import { utf8 } from "./bytes.js";
import { Dir } from "./primitives.js";
import { DuellistInput, Message1, Message2, RoundTranscript, message1, message2,
         message3, psiSeed } from "./fog.js";

/** What a peer's opening gives the auditor for one round. */
export interface PeerOpening {
  visitId: number;
  round: number;
  participant: 0 | 1;
  /** The opened salt (psiSeed is derived from it), or the seed directly. */
  saltHex?: string;
  seed?: Uint8Array;
  /** The peer's real sight set and positions, as the replay computes them. */
  sight: string[];
  positions: string[];
  /** The duel's per-sub-step sight cap (DuellistInput.sightCap). */
  sightCap?: number;
}

export type AuditResult =
  | { ok: true }
  | { ok: false; message: 1 | 2 | 3; body: "tags" | "blinded" | "transformed";
      dir: Dir; byteOffset: number; note: string };

/** First differing byte offset; a length difference mismatches at the
    shorter length (PSI_Cpp audit.cpp firstMismatch). -1 if equal. */
export function firstMismatch(received: string, expected: string): number {
  const a = utf8(received), b = utf8(expected);
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return i;
  return a.length === b.length ? -1 : n;
}

export function auditPeer(opening: PeerOpening, transcript: RoundTranscript): AuditResult {
  let seed = opening.seed;
  if (opening.saltHex !== undefined) {
    seed = psiSeed(opening.visitId, opening.round, opening.participant, opening.saltHex);
  }
  if (!seed) throw new Error("auditPeer: opening needs saltHex or seed");
  const peer: DuellistInput = {
    visitId: opening.visitId, round: opening.round, participant: opening.participant,
    seed, sight: opening.sight, positions: opening.positions, sightCap: opening.sightCap,
  };
  const p = opening.participant;
  // The peer is Bob in dir 1 - p and Alice in dir p.
  const bobDir = (1 - p) as Dir, aliceDir = p as Dir;

  type Check = { message: 1 | 2 | 3; body: "tags" | "blinded" | "transformed"; dir: Dir;
                 received: string | undefined; expected: () => string };
  const checks: Check[] = [];
  if (p === 0) {
    let m1: Message1 | null = null;
    const expectM1 = () => (m1 ??= message1(peer));
    checks.push(
      { message: 1, body: "tags", dir: bobDir, received: transcript.m1?.tags,
        expected: () => expectM1().tags },
      { message: 1, body: "blinded", dir: aliceDir, received: transcript.m1?.blinded,
        expected: () => expectM1().blinded },
      { message: 3, body: "transformed", dir: bobDir, received: transcript.m3?.transformed,
        expected: () => {
          if (!transcript.m2) throw new Error("auditPeer: own message 2 missing");
          return message3(peer, transcript.m2).transformed;
        } });
  } else {
    let m2: Message2 | null = null;
    const expectM2 = () => {
      if (!transcript.m1) throw new Error("auditPeer: own message 1 missing");
      return (m2 ??= message2(peer, transcript.m1));
    };
    checks.push(
      { message: 2, body: "tags", dir: bobDir, received: transcript.m2?.tags,
        expected: () => expectM2().tags },
      { message: 2, body: "blinded", dir: aliceDir, received: transcript.m2?.blinded,
        expected: () => expectM2().blinded },
      { message: 2, body: "transformed", dir: bobDir, received: transcript.m2?.transformed,
        expected: () => expectM2().transformed });
  }

  for (const c of checks) {
    if (typeof c.received !== "string") {
      return { ok: false, message: c.message, body: c.body, dir: c.dir, byteOffset: 0,
               note: "body missing" };
    }
    const offset = firstMismatch(c.received, c.expected());
    if (offset >= 0) {
      return { ok: false, message: c.message, body: c.body, dir: c.dir, byteOffset: offset,
               note: `${c.body} flight differs from recomputation` };
    }
  }
  return { ok: true };
}
