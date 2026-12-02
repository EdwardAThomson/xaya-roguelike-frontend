/**
 * The hidden stretch of a fog duel (backend docs/SPEC_psi_fog_duels.md,
 * sections 3b to 6): what a client does between two openings.
 *
 * While the duellists are out of sight of each other the shared session
 * cannot move, because a hidden round's actions are not revealed during
 * play and so are in nobody's merged log.  It stands still at the last
 * opening, and this class carries the client through the rounds since:
 *
 *   - it tracks where its OWN player has walked (the uncut hidden walk),
 *     which is all a hidden round can depend on;
 *   - each round it runs the PSI exchange, three messages, that tells both
 *     sides whether they came into sight and at which sub-step, and nothing
 *     else;
 *   - on contact (or a concession) both sides OPEN: they reveal the action
 *     and salt of every hidden round of the stretch.  Each then audits the
 *     other, byte for byte, against what it actually received, and only if
 *     that passes writes the rounds into the session in exactly the 4a log
 *     form, at which point the shared session catches up and the duel is
 *     open again.
 *
 * It owns no transport and no timers.  CoopRunner feeds it the peer's
 * messages in order and sends what it asks to have sent.
 *
 * The cryptography goes through a PsiEngine (psi/engine.ts).  With the
 * inline engine every step completes before the call that started it
 * returns, as it always did.  With the worker engine a step finishes
 * later: the stretch is then `isBusy`, the runner must not hand it the
 * next peer message until it is not, and `onProgress` says when to try
 * again.  One step at a time, in the same order, so the messages it sends
 * come out in exactly the order the inline engine sends them.
 */

import { Tile, WIDTH, HEIGHT } from "../game/dungeon.js";
import { DungeonSession, GameAction, duelCommitHash } from "../game/session.js";
import {
  Cell, DuellistInput, Message1, Message2, Message3, Prepared, RoundResult,
  RoundTranscript, N_TRAVEL, SIGHT_RADIUS, kStarInTheClear,
  positionElements, psiSeed, sightElements,
} from "../psi/fog.js";
import { MaybePromise, PsiEngine, inlinePsi, isPromise } from "../psi/engine.js";

/** One opened hidden round: what was committed to, and the salt. */
export interface OpenedRound { action: GameAction; salt: string; }

/**
 * What travels over the relay during a hidden stretch.  `pad` on the first
 * two messages is the sender's per-sub-step sight cap (mapSightCap), so two
 * clients that pad differently (one of them out of date) stop with a clear
 * reason instead of accusing each other over the tag count.
 */
export type FogWire =
  | { type: "fog"; kind: "m1"; round: number; commit: string; pad: number; tags: string;
      blinded: string }
  | { type: "fog"; kind: "m2"; round: number; commit: string; pad: number; tags: string;
      blinded: string; transformed: string }
  | { type: "fog"; kind: "m3"; round: number; transformed: string }
  | { type: "fog"; kind: "open"; from: number; rounds: OpenedRound[] };

export function isFogWire(a: unknown): a is FogWire {
  return typeof a === "object" && a !== null
    && (a as { type?: unknown }).type === "fog";
}

/** Every non-wall tile `from` sees: the sight set of one sub-step. */
function sightFromIn(s: DungeonSession, from: Cell): Cell[] {
  const out: Cell[] = [];
  for (let y = Math.max(0, from.y - SIGHT_RADIUS);
       y <= Math.min(HEIGHT - 1, from.y + SIGHT_RADIUS); y++)
    for (let x = Math.max(0, from.x - SIGHT_RADIUS);
         x <= Math.min(WIDTH - 1, from.x + SIGHT_RADIUS); x++) {
      if (s.dungeon.getTile(x, y) === Tile.Wall) continue;
      if (s.sees(from.x, from.y, x, y)) out.push({ x, y });
    }
  return out;
}

const capCache = new WeakMap<object, number>();

/**
 * The most tiles any one tile of this dungeon sees: what every sight set is
 * padded to per sub-step, in place of the open-field bound SIGHT_CELLS
 * (197).  Rooms are at most 8 by 7, so a real map's bound is far lower
 * (75 to 86 on the maps measured), and the padding, most of each flight's
 * work, shrinks with it.
 *
 * It must depend on public data only.  It is a function of the map, which
 * both duellists and anyone else can generate from the segment seed, and of
 * nothing about where either duellist stands, so it is the same for every
 * round of the duel and tells the peer nothing.  The work per flight stays
 * constant too, so a flight's timing says nothing either.
 */
export function mapSightCap(s: DungeonSession): number {
  const cached = capCache.get(s.dungeon);
  if (cached !== undefined) return cached;
  let cap = 1;
  for (let y = 0; y < HEIGHT; y++)
    for (let x = 0; x < WIDTH; x++) {
      if (s.dungeon.getTile(x, y) === Tile.Wall) continue;
      cap = Math.max(cap, sightFromIn(s, { x, y }).length);
    }
  capCache.set(s.dungeon, cap);
  return cap;
}

/** One hidden round as this client holds it. */
interface RoundState {
  /** This client's sealed choice, once made. */
  mine?: { action: GameAction; salt: string; walk: Cell[]; input: DuellistInput;
           concedes: boolean };
  myCommit?: string;
  peerCommit?: string;
  transcript: RoundTranscript;
  /** This client's answer from the exchange, once it has one. */
  result?: RoundResult;
  /** When this client sealed its choice (Date.now()), for timing. */
  chosenAt?: number;
  /** Participant 1's own tags and blinded points, computed as soon as it
      chose, so that message 1 needs only the cheap transform. */
  prepared?: Prepared;
}

export interface FogStretchHooks {
  /** Ships one of this client's own messages. */
  send(wire: FogWire): void;
  /** Called when the stretch has been written into the session. */
  onClosed(): void;
  /** Called when the peer is caught lying or breaking the protocol. */
  onFraud(reason: string): void;
  /** Called when a step that finished later than its call (the worker
      engine) has finished, so the runner can feed the next message. */
  onProgress?(): void;
  /**
   * Optional diagnostics: a hidden round's time from this client's choice
   * to its answer ("round"), and an opening's from this client's reveal to
   * the stretch written ("opening", with the number of rounds audited).
   */
  onTiming?(what: "round" | "opening", ms: number, rounds: number): void;
  /** Called when this client cannot go on for a reason of its own (its
      engine failed on its own input): stop without blaming the peer. */
  onHalt?(reason: string): void;
}

export class FogStretch {
  /** First hidden round of the stretch: the session's round index while
      it stands still. */
  readonly base: number;
  /** The hidden round now being played. */
  round: number;
  /** Where this client's player stands at the start of `round`. */
  pos: Cell;

  private rounds: RoundState[] = [];
  private opened = false;
  private peerOpening: OpenedRound[] | null = null;
  /** Last round the opening covers, once someone has called it. */
  private closeAt = -1;
  private closed = false;
  /** Steps started on the engine and not yet finished. */
  private inFlight = 0;
  /** True once the audit of the openings has started. */
  private auditing = false;
  /** When this client sent its opening (Date.now()). */
  private openedAt = 0;
  /** This duel's per-sub-step sight cap (mapSightCap). */
  readonly cap: number;
  /** Why this client stopped playing the stretch, if it did: the peer was
      caught (accuse), or this client cannot go on (halt). */
  fraud: string | null = null;

  constructor(private session: DungeonSession, private me: 0 | 1,
              private hooks: FogStretchHooks,
              private psi: PsiEngine = inlinePsi) {
    this.base = session.roundIndex;
    this.round = this.base;
    this.cap = mapSightCap(session);
    const p = session.players[me];
    this.pos = { x: p.x, y: p.y };
  }

  private get peer(): 0 | 1 { return (1 - this.me) as 0 | 1; }
  private get visitId(): number { return this.session.duelVisitId; }

  private state(round: number): RoundState {
    const i = round - this.base;
    while (this.rounds.length <= i) this.rounds.push({ transcript: {} });
    return this.rounds[i];
  }

  get isClosed(): boolean { return this.closed; }
  /** True while a step is running on the engine: hold the peer's next
      message until onProgress. */
  get isBusy(): boolean { return this.inFlight > 0; }

  /**
   * Carries on with `k` once the engine's answer is in: straight away for a
   * value, after the promise for a promise.  A failure caused by what the
   * peer sent (`peerFault`) is an accusation; any other is a halt.  A step
   * that finishes after the stretch stopped is dropped.
   */
  private then<T>(v: MaybePromise<T>, peerFault: boolean, k: (t: T) => void): void {
    if (!isPromise(v)) { k(v); return; }
    this.inFlight++;
    const fail = (e: unknown) => {
      const reason = e instanceof Error ? e.message : String(e);
      if (peerFault) this.accuse(reason);
      else if (!this.fraud) { this.halt(reason); this.hooks.onHalt?.(reason); }
    };
    v.then(r => {
      this.inFlight--;
      if (this.closed || this.fraud) return;
      try { k(r); } catch (e) { fail(e); }
    }, e => {
      this.inFlight--;
      if (!this.closed) fail(e);
    }).finally(() => this.hooks.onProgress?.());
  }

  /** `then` for several steps at once (the audit): k gets every answer, in
      order, once all are in.  They may run in parallel on a worker pool. */
  private thenAll<T>(vs: MaybePromise<T>[], peerFault: boolean, k: (ts: T[]) => void): void {
    if (!vs.some(v => isPromise(v))) { k(vs as T[]); return; }
    this.then(Promise.all(vs), peerFault, k);
  }
  /** True once an opening has been called and no further round will play. */
  get isClosing(): boolean { return this.opened || this.peerOpening !== null; }

  /** True when this client still owes a choice for the current round. */
  get needChoice(): boolean {
    return !this.closed && !this.fraud && !this.isClosing
      && !this.state(this.round).mine;
  }

  /** True once the peer's commitment for the current round has arrived
      (only participant 1 can know: participant 0 commits first). */
  get peerCommitted(): boolean {
    return this.state(this.round).peerCommit !== undefined;
  }

  /** Every tile a player could stand on that `from` sees. */
  private sightFrom(from: Cell): Cell[] {
    return sightFromIn(this.session, from);
  }

  /** The exchange input a duellist has for a round, from where it stood
      and what it chose.  Used for this client's own rounds and, at an
      opening, to recompute what the peer's must have been. */
  private inputFor(who: 0 | 1, round: number, from: Cell, action: GameAction,
                   salt: string): { walk: Cell[]; input: DuellistInput } {
    const walk = this.session.hiddenWalkFrom(from.x, from.y, action)
      .map(([x, y]) => ({ x, y }));
    const input: DuellistInput = {
      visitId: this.visitId, round, participant: who,
      seed: psiSeed(this.visitId, round, who, salt),
      sight: sightElements(this.visitId, round, walk.map(c => this.sightFrom(c)), this.cap),
      positions: positionElements(this.visitId, round, walk),
      sightCap: this.cap,
    };
    return { walk, input };
  }

  /**
   * Seals this client's choice for the current round and sends what that
   * makes possible.  Returns false if no choice is owed.
   */
  choose(action: GameAction, salt: string): boolean {
    if (!this.needChoice) return false;
    const st = this.state(this.round);
    const { walk, input } = this.inputFor(this.me, this.round, this.pos, action, salt);
    // A gate exit concedes, exactly as in an open round, and only from a
    // gate tile; anywhere else it is inapplicable and plays as a wait.
    const concedes = action.type === "gate"
      && this.session.dungeon.getTile(this.pos.x, this.pos.y) === Tile.Gate;
    st.mine = { action, salt, walk, input, concedes };
    st.chosenAt = Date.now();
    st.myCommit = duelCommitHash(this.visitId, this.round, this.me, action, salt);

    const round = this.round;
    if (this.me === 0) {
      this.then(this.psi.message1(input), false, m1 => {
        st.transcript.m1 = m1;
        this.hooks.send({ type: "fog", kind: "m1", round, commit: st.myCommit!,
                          pad: this.cap, ...m1 });
      });
    } else {
      // Participant 1's flight is almost all its own tags, which need
      // nothing from message 1: compute them now, so that answering
      // message 1 costs only a transform of eight points.  The same work
      // as before, started sooner, so its timing says nothing new.
      this.then(this.psi.prepare(input), false, prepared => {
        st.prepared = prepared;
        if (st.transcript.m1) this.sendM2(st);
      });
    }
    return true;
  }

  private sendM2(st: RoundState): void {
    const round = this.round;
    // It checks the peer's message 1 as it goes, so a failure is the peer's.
    this.then(this.psi.reply(st.mine!.input, st.prepared!, st.transcript.m1!), true, m2 => {
      st.transcript.m2 = m2;
      this.hooks.send({ type: "fog", kind: "m2", round, commit: st.myCommit!,
                        pad: this.cap, ...m2 });
    });
  }

  /** False, after stopping, when the peer pads to a different cap: its
      client computes a different set size, so it is another version. */
  private samePad(w: { pad?: unknown }): boolean {
    if (w.pad === this.cap) return true;
    // Only a number is echoed: `pad` is the peer's bytes, and this reason
    // is shown to the player.
    const theirs = typeof w.pad === "number" && Number.isSafeInteger(w.pad)
      ? String(w.pad) : "197 (an older version)";
    const reason = `the opponent's client pads sight sets to ${theirs}`
      + ` a step and this one to ${this.cap}, so the two cannot play a hidden round:`
      + " both players need the same version of the game";
    if (!this.fraud) { this.halt(reason); this.hooks.onHalt?.(reason); }
    return false;
  }

  /** Stops trusting the peer.  Nothing more is sent or signed. */
  private accuse(reason: string): void {
    if (this.fraud) return;
    this.fraud = reason;
    this.hooks.onFraud(reason);
  }

  /**
   * Stops the stretch for a reason on this client's side rather than the
   * peer's (a reload it cannot resume from): nothing more is sent or
   * written, and the peer is not blamed.
   */
  halt(reason: string): void {
    if (!this.fraud) this.fraud = reason;
  }

  /**
   * One message from the peer, in the order the peer sent them.  Returns
   * false if it cannot be taken yet (a message 1 for a round this client
   * has not reached), so the runner leaves it queued.
   */
  onPeer(w: FogWire): boolean {
    if (this.closed || this.fraud) return true;
    try {
      if (w.kind === "open") return this.onPeerOpen(w.from, w.rounds);
      if (this.isClosing) return true;        // a round the opening made moot
      if (w.round > this.round) return false; // ahead of this client: wait
      if (w.round < this.round) {
        this.accuse(`a round ${w.round} message arrived in round ${this.round}`);
        return true;
      }
      const st = this.state(this.round);
      if (w.kind === "m1") {
        if (this.me !== 1 || st.transcript.m1) {
          this.accuse("an unexpected first message"); return true;
        }
        if (!this.samePad(w)) return true;
        st.transcript.m1 = { tags: w.tags, blinded: w.blinded } as Message1;
        st.peerCommit = w.commit;
        if (st.prepared) this.sendM2(st);
      } else if (w.kind === "m2") {
        if (this.me !== 0 || !st.mine || st.transcript.m2) {
          this.accuse("an unexpected second message"); return true;
        }
        if (!this.samePad(w)) return true;
        st.transcript.m2 = { tags: w.tags, blinded: w.blinded,
                             transformed: w.transformed } as Message2;
        st.peerCommit = w.commit;
        const mine = st.mine, round = this.round;
        this.then(this.psi.message3(mine.input, st.transcript.m2), true, m3 => {
          st.transcript.m3 = m3;
          this.hooks.send({ type: "fog", kind: "m3", round, ...m3 });
          this.then(this.psi.finalise(mine.input, st.transcript), true, result => {
            st.result = result;
            this.afterResult(st);
          });
        });
      } else {
        if (this.me !== 1 || !st.mine || !st.transcript.m2 || st.transcript.m3) {
          this.accuse("an unexpected third message"); return true;
        }
        st.transcript.m3 = { transformed: w.transformed } as Message3;
        this.then(this.psi.finalise(st.mine.input, st.transcript), true, result => {
          st.result = result;
          this.afterResult(st);
        });
      }
    } catch (e) {
      // A body of the wrong shape or size cannot come from an honest peer
      // (spec 4c, "receivers check counts").
      this.accuse(e instanceof Error ? e.message : String(e));
    }
    return true;
  }

  /** The round's exchange is complete on this side. */
  private afterResult(st: RoundState): void {
    if (st.chosenAt !== undefined)
      this.hooks.onTiming?.("round", Date.now() - st.chosenAt, 1);
    if (st.result!.kStar !== null || st.mine!.concedes) {
      this.open(this.round);
      return;
    }
    // No contact: nothing is revealed, and the next round is hidden too.
    const walk = st.mine!.walk;
    this.pos = walk[walk.length - 1];
    this.round++;
  }

  /** Reveals this client's hidden rounds up to and including `upTo`. */
  private open(upTo: number): void {
    if (this.opened || this.fraud) return;
    this.opened = true;
    this.closeAt = upTo;
    this.openedAt = Date.now();
    const rounds: OpenedRound[] = [];
    for (let r = this.base; r <= upTo; r++) {
      const m = this.state(r).mine!;
      rounds.push({ action: m.action, salt: m.salt });
    }
    this.hooks.send({ type: "fog", kind: "open", from: this.base, rounds });
    this.tryClose();
  }

  private onPeerOpen(from: number, rounds: OpenedRound[]): boolean {
    if (this.peerOpening) { this.accuse("a second opening"); return true; }
    if (from !== this.base || !Array.isArray(rounds) || rounds.length === 0) {
      this.accuse("an opening that does not cover this stretch"); return true;
    }
    const upTo = this.base + rounds.length - 1;
    // The peer can only open rounds whose exchange it finished, and this
    // client finished the same ones: the last message of a round is this
    // client's own (participant 0) or was taken just before (participant 1).
    const st = this.state(upTo);
    if (!st.mine || !st.result) {
      this.accuse(`an opening through round ${upTo}, which never completed`);
      return true;
    }
    if (this.opened && upTo !== this.closeAt) {
      this.accuse(`an opening through round ${upTo}, not ${this.closeAt}`);
      return true;
    }
    this.peerOpening = rounds;
    // The peer saw contact, or conceded.  Either way this client opens the
    // same rounds; anything it had started beyond them is moot.
    this.open(upTo);
    this.tryClose();
    return true;
  }

  /**
   * Both openings are in: audit the peer, and if it was honest write the
   * stretch into the session.
   *
   * Every round's checks are prepared first (the peer's walk replays from
   * round to round), then all the rounds' audits are started together, so
   * a worker pool runs them in parallel; the answers are judged in round
   * order, so the first round at fault is the one named, as it was when
   * they ran one by one.
   */
  private tryClose(): void {
    if (this.closed || this.fraud || !this.opened || !this.peerOpening) return;
    if (this.auditing) return;
    this.auditing = true;
    const theirs = this.peerOpening;
    const peer = this.peer;
    const start = this.session.players[peer];
    let peerPos: Cell = { x: start.x, y: start.y };
    const jobs: { r: number; input: DuellistInput }[] = [];
    /** A fault found before any crypto, at the first round it hits. */
    let early: string | null = null;

    for (let r = this.base; r <= this.closeAt; r++) {
      const st = this.state(r);
      const o = theirs[r - this.base];
      if (!o || typeof o.salt !== "string" || !/^[0-9a-f]{32}$/.test(o.salt)
            || !o.action || typeof o.action.type !== "string") {
        early = `a malformed opening for round ${r}`; break;
      }
      // The commitment is the one that travelled with the peer's first
      // flight of the round, before it had learned anything.
      if (duelCommitHash(this.visitId, r, peer, o.action, o.salt) !== st.peerCommit) {
        early = `round ${r}: the opening does not match the commitment`; break;
      }
      // Recompute what the peer's sets must have been from where its
      // replayed walk puts it, and every byte it must have sent.
      const { walk, input } = this.inputFor(peer, r, peerPos, o.action, o.salt);
      jobs.push({ r, input });
      peerPos = walk[walk.length - 1];
    }

    this.thenAll(jobs.map(({ r, input }) => this.psi.audit({
      visitId: this.visitId, round: r, participant: peer, saltHex: theirs[r - this.base].salt,
      sight: input.sight, positions: input.positions, sightCap: this.cap,
    }, this.state(r).transcript)), true, audits => {
      for (let i = 0; i < jobs.length; i++) {
        const { r, input } = jobs[i];
        const st = this.state(r);
        const audit = audits[i];
        if (!audit.ok) {
          this.accuse(`round ${r}: message ${audit.message} ${audit.body} differs `
                      + `at byte ${audit.byteOffset} (${audit.note})`);
          return;
        }
        // And the answer this client got must be the one the positions give.
        const clear = kStarInTheClear(input.sight, st.mine!.input.positions);
        if (clear !== st.result!.kStar) {
          this.accuse(`round ${r}: contact at ${st.result!.kStar}, but the `
                      + `opened positions give ${clear}`);
          return;
        }
        if (r < this.closeAt && clear !== null) {
          this.accuse(`round ${r}: contact that was played through`); return;
        }
      }
      if (early !== null) { this.accuse(early); return; }
      this.writeStretch();
    });
  }

  /** Every round of the stretch passed its audit: write them all. */
  private writeStretch(): void {
    const theirs = this.peerOpening!;
    // Honest.  Write the rounds into the log in exactly the 4a form (spec
    // section 5): both commits, both reveals, then both actions.  The
    // engine replays them as hidden rounds and lands where both walked.
    const s = this.session;
    for (let r = this.base; r <= this.closeAt && !s.gameOver; r++) {
      const st = this.state(r);
      const mine = { action: st.mine!.action, salt: st.mine!.salt };
      const both = this.me === 0 ? [mine, theirs[r - this.base]]
                                 : [theirs[r - this.base], mine];
      const commits = this.me === 0 ? [st.myCommit!, st.peerCommit!]
                                    : [st.peerCommit!, st.myCommit!];
      let ok = true;
      for (let i = 0; i < 2 && ok; i++)
        ok = s.processActionBy(i, { type: "commit", hex: commits[i] });
      for (let i = 0; i < 2 && ok; i++)
        ok = s.processActionBy(i, { type: "reveal", hex: both[i].salt });
      for (let i = 0; i < 2 && ok && !s.gameOver; i++) {
        if (!s.isPlayerActive(i)) continue;
        if (!s.processActionBy(i, both[i].action))
          ok = s.processActionBy(i, { type: "wait" });
      }
      if (!ok) {
        this.accuse(`round ${r}: the opened rounds do not replay`); return;
      }
    }
    this.closed = true;
    this.hooks.onTiming?.("opening", Date.now() - this.openedAt, this.closeAt - this.base + 1);
    this.hooks.onClosed();
  }
}

/** For the runner's sake: the sub-step count, re-exported. */
export { N_TRAVEL };
