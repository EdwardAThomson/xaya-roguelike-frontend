/**
 * Multiplayer co-op runtime: a pluggable message transport plus the runner
 * that turns two players' real-time inputs into ONE merged action log both
 * clients agree on (backend docs/SPEC_multiplayer_coop.md, section 2b).
 *
 * The transport is a dumb pipe.  Each client posts only its OWN actions,
 * tagged with a per-participant ordinal, and reads everyone's.  The engine
 * (DungeonSession, N participants) is the synchroniser: a round needs one
 * action from each active participant, applied in canonical order, so a
 * client simply applies participant i's next ordinal whenever the engine
 * says it is i's turn and that action has arrived.  No sequencer, no
 * server-side ordering, and nobody ever writes an action for someone else:
 *
 *   - Waits are self-authored.  If the partner has acted this round and
 *     this player idles past a grace window, THIS client emits its own
 *     wait.  When everyone is idle no round opens and the world freezes.
 *   - An action that turns out to be invalid when its turn comes (the
 *     partner stepped into the tile first, killed the monster first, ...)
 *     is replaced by a wait.  Both clients evaluate validity on the same
 *     state at the same point of the same log, so both substitute
 *     identically and the logs stay byte-identical.  Actions taken on
 *     one's own turn are validated before they are sent, so this only
 *     ever affects actions queued ahead of turn.
 *
 * The relay keeps the full history, so a reloaded client rebuilds the run
 * by fetching from index 0 and draining in engine order.
 *
 * DUELS (backend docs/SPEC_multiplayer_pvp.md) ride this same pipe with no
 * new message kind.  The spec's section 9 speaks of "commit" and "reveal"
 * messages alongside "action"; modelling them as ACTION TYPES instead
 * (session.ts) means they flow through the identical ordinal/queue/drain
 * path, so one mechanism keeps all three in order and the relay needs no
 * idea that duels exist.  What a duel does change is the local client's
 * job per round: the player chooses ONCE, at the commit step, and the
 * runner then emits the reveal and the action by itself.
 *
 * FOG DUELS (backend docs/SPEC_psi_fog_duels.md) add one thing: while the
 * duellists are out of sight of each other the round's actions are not
 * revealed, so they cannot go through the engine.  Those rounds are played
 * by a FogStretch (net/fog.ts), whose messages ride the same ordinal
 * streams as everything else but are handed to it instead of the engine.
 * When the stretch closes it has written its rounds into the session, and
 * the ordinary duel path above carries on from there.
 */

import { DungeonSession, GameAction, duelCommitHash } from "../game/session.js";
import { loadClaim } from "./moves.js";
import { FogStretch, FogWire, isFogWire } from "./fog.js";

/**
 * 16 bytes of randomness as lowercase hex: a duel round's salt (spec §2).
 * Must be unpredictable to the opponent -- it is what makes the round's
 * entropy unbiasable -- so this uses the platform CSPRNG, never Math.random.
 */
export function randomSaltHex(): string {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return Array.from(b, x => x.toString(16).padStart(2, "0")).join("");
}

/** One relayed action: who, their per-participant ordinal, and the action. */
export interface CoopMessage {
  from: string;
  n: number;
  action: GameAction;
}

/**
 * The message path between the participants of one visit.  Implementations:
 * the devnet proxy relay (below), later WebRTC and the Xaya gamechannel
 * broadcast.  `poll` returns everything new since the previous poll,
 * including this client's own echoes (the runner de-duplicates by ordinal).
 */
export interface CoopTransport {
  send(msg: { n: number; action: GameAction }): Promise<void>;
  poll(): Promise<CoopMessage[]>;
}

/**
 * Relay through the devnet move proxy (`relay_send` / `relay_recv`
 * actions), which checks the sender's claim token so a partner's actions
 * cannot be spoofed at the relay either.  Same origin as moves, so it
 * works unchanged behind the hosted reverse proxy.
 */
export class ProxyRelayTransport implements CoopTransport {
  private cursor = 0;

  constructor(private proxyUrl: string, private visitId: number,
              private name: string) {}

  async send(msg: { n: number; action: GameAction }): Promise<void> {
    await this.post({
      action: "relay_send",
      name: this.name,
      token: loadClaim(this.name),
      visit: this.visitId,
      msg: { n: msg.n, action: msg.action },
    });
  }

  async poll(): Promise<CoopMessage[]> {
    // `wait` asks the relay to HOLD the connection until something arrives
    // instead of answering "nothing yet" at once. A duel round is two
    // message exchanges, and under plain polling each one spent up to the
    // poll interval doing nothing at all -- dead time, not network time,
    // was most of what made a duel feel sluggish.
    //
    // An expiry returns empty and the next poll asks from the same cursor,
    // so nothing is lost if the hold times out or the connection drops. An
    // older relay ignores the flag and answers immediately, which is the
    // behaviour we had before.
    const resp = (await this.post({
      action: "relay_recv",
      visit: this.visitId,
      since: this.cursor,
      wait: true,
    })) as { messages?: Array<{ from?: string; n?: number; action?: GameAction }>; next?: number };
    const out: CoopMessage[] = [];
    for (const m of resp.messages ?? []) {
      if (typeof m.from !== "string" || typeof m.n !== "number" || !m.action) continue;
      out.push({ from: m.from, n: m.n, action: m.action });
    }
    if (typeof resp.next === "number") this.cursor = resp.next;
    return out;
  }

  private async post(body: object): Promise<unknown> {
    // Longer than the relay's hold, or the browser aborts its own held
    // read and the push never gets a chance to arrive.
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 30000);
    let resp: Response;
    try {
      resp = await fetch(this.proxyUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: ctl.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    if (!resp.ok) throw new Error(`Relay error ${resp.status}: ${await resp.text()}`);
    return resp.json();
  }
}

export interface CoopRunnerOptions {
  session: DungeonSession;
  /** This client's canonical participant index. */
  me: number;
  /** Participant names in canonical order (index = canonical index). */
  names: string[];
  transport: CoopTransport;
  /** Idle time after the partner acted before this client auto-waits. */
  graceMs?: number;
  /** Deadline once the OPPONENT has sealed and is waiting on you. */
  foeGraceMs?: number;
  /**
   * Duel only: the fixed tick that bounds the COMMIT step (spec §2c).  A
   * duel round cannot open on "someone acted", because a commit is opaque
   * until it arrives -- two players each waiting to see movement would wait
   * forever -- so the timer runs from the round opening, unconditionally.
   * Not part of consensus: the log records rounds, never ticks.
   */
  tickMs?: number;
  /** Relay poll period. */
  pollMs?: number;
  /** Called after every state change (apply, queue, error) so the UI can redraw. */
  onChange: () => void;
  /** Called with a human-readable note for the message log. */
  onNote?: (text: string, kind: "info" | "warning") => void;
}

export class CoopRunner {
  /** How many of this player's own actions may sit ahead of the engine. */
  static readonly INPUT_QUEUE_DEPTH = 3;

  readonly session: DungeonSession;
  readonly me: number;
  readonly names: string[];

  private transport: CoopTransport;
  private graceMs: number;
  private pollMs: number;
  private onChange: () => void;
  private onNote: (text: string, kind: "info" | "warning") => void;

  /** Per participant: ordinal -> action not yet applied. */
  private queues: Map<number, GameAction>[];
  /** Per participant: next ordinal the engine will consume. */
  private consumed: number[];
  /** Next ordinal this client assigns to its own actions. */
  private mySent = 0;

  /** Unsent own actions (network hiccups), flushed in order. */
  private outbox: { n: number; action: GameAction }[] = [];
  private flushing = false;

  /**
   * Auto-wait bookkeeping.  A round is "waiting on me" only when someone
   * else has contributed to the CURRENT round (their action applied, or
   * queued behind my turn); when everyone is idle no round opens and no
   * wait is ever emitted.  `roundOtherAt` is when another participant's
   * action was applied in the current round (null once the round closes),
   * `otherQueuedAt` when the oldest still-queued other action arrived.
   */
  private roundOtherAt: number | null = null;
  private otherQueuedAt: number | null = null;

  /* ---- Duel state (unused in co-op) -------------------------------- */

  private tickMs: number;
  /** The choice this client sealed for the current round, kept so the
      reveal and the action can be emitted from it without asking the
      player again. */
  private choice: { action: GameAction; salt: string } | null = null;
  /** Round index the current `choice` belongs to, -1 when none. */
  private choiceRound = -1;
  /** Round the commit tick is timing, and when that round opened. */
  private tickRound = -1;
  private readonly foeGraceMs: number;
  private tickStartedAt = 0;
  /** When the opponent's commit for THIS round landed, if it has. */
  private foeCommittedAt: number | null = null;
  /**
   * A duel keypress that arrived outside its round's commit window.
   *
   * Throwing it away is what made a duel feel unplayable: a round only
   * takes input while it is in the commit phase, an opponent that commits
   * in milliseconds closes that window almost at once, and every press
   * after it was answered with "Not now" and dropped.  A player who then
   * missed the next window got a WAIT committed for them by the tick
   * below, so they stood still while their opponent hit them.
   *
   * Buffering is NOT pre-committing: the commitment is still formed when
   * the next round opens, on public state, and the player can change their
   * mind until then by pressing something else.  What it removes is the
   * requirement to press a key inside a window they cannot see.
   *
   */
  private intent: GameAction | null = null;

  /* ---- Fog duel state (unused otherwise) ---------------------------- */

  /** The hidden stretch being played, if the duel is in one. */
  private stretch: FogStretch | null = null;
  /**
   * Why this client stopped playing a fog duel, if it did: the opponent
   * was caught lying in an exchange or broke its protocol.  Once set this
   * client plays no further hidden round and the session stays at the
   * last opening, which is the last thing it will sign (spec section 6).
   */
  fogProblem: string | null = null;

  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private graceTimer: ReturnType<typeof setInterval> | null = null;
  private polling = false;
  private stopped = false;
  /** Last transport failure, for the UI; cleared on the next success. */
  transportError: string | null = null;

  constructor(opts: CoopRunnerOptions) {
    this.session = opts.session;
    this.me = opts.me;
    this.names = opts.names;
    this.transport = opts.transport;
    this.graceMs = opts.graceMs ?? 700;
    this.tickMs = opts.tickMs ?? 3000;
    this.foeGraceMs = opts.foeGraceMs ?? 600;
    this.pollMs = opts.pollMs ?? 300;
    this.onChange = opts.onChange;
    this.onNote = opts.onNote ?? (() => {});
    this.queues = this.names.map(() => new Map());
    this.consumed = this.names.map(() => 0);
  }

  start(): void {
    this.stopped = false;
    void this.pollLoop();
    this.graceTimer = setInterval(
      () => (this.session.isDuel() ? this.commitTick() : this.graceTick()), 100);
  }

  stop(): void {
    this.stopped = true;
    this.intent = null;
    if (this.pollTimer) clearInterval(this.pollTimer);   // legacy, unused
    if (this.graceTimer) clearInterval(this.graceTimer);
    this.pollTimer = null;
    this.graceTimer = null;
    this.clearStoredChoices();
  }

  /** Drops this duel's stored salts once the run is over. */
  private clearStoredChoices(): void {
    if (!this.session.isDuel()) return;
    try {
      const prefix = `rog:duelchoice:${this.session.duelVisitId}:`;
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const k = localStorage.key(i);
        if (k && k.startsWith(prefix)) localStorage.removeItem(k);
      }
    } catch { /* storage unavailable */ }
  }

  /** True when every other active participant has sealed this round. */
  private foeHasCommitted(): boolean {
    const s = this.session;
    const st = this.hidden();
    if (st) return st.peerCommitted;
    const commits = s.roundCommits ?? [];
    for (let i = 0; i < this.names.length; i++) {
      if (i === this.me || !s.isPlayerActive(i)) continue;
      if (!commits[i]) return false;
    }
    return true;
  }

  /**
   * The hidden stretch the duel is in, starting one when the session says
   * the round about to be played is hidden.  Null in an open round, in
   * any other kind of run, and once this client has stopped trusting the
   * opponent.
   */
  private hidden(): FogStretch | null {
    const s = this.session;
    if (this.stretch && this.stretch.isClosed) this.stretch = null;
    if (this.stretch) return this.stretch;
    if (this.fogProblem !== null) return null;
    if (!s.isDuel() || !s.isFog() || s.gameOver || !s.isRoundHidden()) return null;
    if (!s.isPlayerActive(0) || !s.isPlayerActive(1)) return null;
    this.stretch = new FogStretch(s, this.me as 0 | 1, {
      send: w => this.sendFog(w),
      onClosed: () => {
        this.choice = null;
        this.choiceRound = -1;
        this.onNote("You are in sight of each other.", "info");
      },
      onFraud: reason => {
        this.fogProblem = reason;
        this.onNote(`Opponent broke the fog protocol: ${reason}`, "warning");
      },
    });
    return this.stretch;
  }

  /** True while the duel is in a hidden stretch. */
  get inHiddenStretch(): boolean { return this.hidden() !== null; }

  /**
   * Where this client's own player really stands.  During a hidden stretch
   * that is not where the session has it: the session stands still at the
   * last opening while the player walks on.
   */
  get ownPosition(): { x: number; y: number } {
    const st = this.hidden();
    if (st) return { x: st.pos.x, y: st.pos.y };
    const p = this.session.players[this.me];
    return { x: p.x, y: p.y };
  }

  /** The duel round being played: ahead of the session's in a stretch. */
  private currentRound(): number {
    const st = this.hidden();
    return st ? st.round : this.session.roundIndex;
  }

  /** Ships one of this client's hidden-stretch messages.  It takes the
      next ordinal of this client's stream like any other entry, but the
      engine never sees it. */
  private sendFog(wire: FogWire): void {
    const n = this.mySent;
    this.mySent = n + 1;
    this.consumed[this.me] = n + 1;
    this.outbox.push({ n, action: wire as unknown as GameAction });
    void this.flush();
  }

  /** A duel keypress held for the next round's commit window, if any. */
  get heldIntent(): GameAction | null { return this.intent; }

  /** True while an own action is queued but not yet applied by the engine. */
  get hasPendingOwn(): boolean {
    return this.mySent > this.consumed[this.me];
  }

  /** True when no further input can be accepted: the queue ahead is full. */
  get inputFull(): boolean {
    // A duel is never "full": a press either seals this round or replaces
    // the held intent for the next one. Reporting full here is what made
    // the fix for dropped presses useless -- main.ts refuses the key on
    // this answer and never reaches submitLocal, so the buffer stayed
    // empty and the tick kept committing waits.
    if (this.session.isDuel()) return false;
    return this.mySent - this.consumed[this.me] >= CoopRunner.INPUT_QUEUE_DEPTH;
  }

  /** Whose action the engine is waiting for, by name. */
  get waitingOn(): string {
    return this.names[this.session.nextActor];
  }

  /** True when the engine is waiting for THIS client's action. */
  get myTurn(): boolean {
    return !this.session.gameOver && this.session.nextActor === this.me
      && !this.hasPendingOwn;
  }

  /**
   * The local player acts.  Returns false when nothing was sent: not
   * active, game over, an own action already in flight, or (on own turn)
   * the action is invalid right now.
   */
  submitLocal(action: GameAction): boolean {
    const s = this.session;
    if (s.gameOver || !s.isPlayerActive(this.me)) return false;
    // A round takes about a second, so refusing every key until the last one
    // resolved made ordinary play feel broken.  Co-op lets a couple of moves
    // sit ahead of the engine; they are validated when their turn comes, and
    // substituted with a wait if the world moved under them.  A duel stays
    // at one, because a round there is a sealed choice and pre-committing
    // the next one before seeing this one resolve is a different game.
    const depth = s.isDuel() ? 1 : CoopRunner.INPUT_QUEUE_DEPTH;
    if (this.mySent - this.consumed[this.me] >= depth) return false;

    // In a duel the player's input seals a choice for the round rather
    // than taking it: what goes on the wire now is the COMMITMENT, and the
    // reveal and the action follow automatically once the opponent's
    // commit is in (spec §2).
    if (s.isDuel()) {
      // The standing order is set whether or not the press also seals this
      // round. Setting it only when the commit FAILED was the subtler half
      // of the same bug: a press that landed inside the window acted once
      // and left nothing behind, so the next round had no answer and the
      // tick committed a wait over it. One press, one hit, then fifteen
      // rounds of standing still.
      // Sealed right now if the window is open, and that is the whole of
      // it: retaining the press as well made it fire again next round,
      // which is the standing order by another route.
      if (this.commitChoice(action)) { this.onChange(); return true; }
      // Outside the window: hold it for the next one rather than dropping
      // it. pumpIntent consumes it.
      this.intent = action;
      this.onChange();
      return true;
    }

    const n = this.mySent;
    // Applying straight away is only correct when this action is the NEXT one
    // the engine wants from us.  Holding earlier queued ordinals and applying
    // a later one jumps `consumed` past them: they never run locally, but the
    // partner receives them from the relay and runs them in order, so the two
    // merged logs diverge.  That cannot happen at queue depth 1, which is why
    // it only appeared when the depth went up.
    if (s.nextActor === this.me && n === this.consumed[this.me]) {
      // Own turn: apply now (validated against the real state), then ship.
      if (!s.processActionBy(this.me, action)) return false;
      this.mySent = n + 1;
      this.consumed[this.me] = n + 1;
      this.afterApplied(this.me);
    } else {
      // Ahead of turn: queue; applied (or substituted) when the turn comes.
      this.queues[this.me].set(n, action);
      this.mySent = n + 1;
    }
    this.outbox.push({ n, action });
    void this.flush();
    this.drain();
    this.onChange();
    return true;
  }

  private async flush(): Promise<void> {
    if (this.flushing) return;
    this.flushing = true;
    try {
      while (this.outbox.length > 0 && !this.stopped) {
        const msg = this.outbox[0];
        try {
          await this.transport.send(msg);
          this.outbox.shift();
          this.transportError = null;
        } catch (e) {
          this.transportError = e instanceof Error ? e.message : String(e);
          this.onChange();
          await new Promise(r => setTimeout(r, 1000));
        }
      }
    } finally {
      this.flushing = false;
    }
  }

  /**
   * Listen, continuously.
   *
   * This used to be setInterval(pollOnce, pollMs) with a re-entry guard,
   * which quietly undid most of the benefit of a relay that pushes: a held
   * read would return with the opponent's message, and the client then
   * STOPPED LISTENING until the next interval tick. A duel round carries
   * several exchanges -- their commit, their reveal, their action -- so
   * that dead time was paid two or three times per round.
   *
   * Chaining instead means the next listen starts the instant the last one
   * returns. The relay holds the connection when it has nothing, so this
   * does not spin; the floor below only applies when a read comes back
   * fast AND empty, which means an error or a relay too old to hold.
   */
  private async pollLoop(): Promise<void> {
    while (!this.stopped) {
      const t0 = Date.now();
      const got = await this.pollOnce();
      if (this.stopped) break;
      if (got === 0 && Date.now() - t0 < this.pollMs) {
        await new Promise(r => setTimeout(r, this.pollMs - (Date.now() - t0)));
      }
    }
  }

  /** Returns how many messages arrived, or 0 on error. */
  private async pollOnce(): Promise<number> {
    if (this.polling || this.stopped) return 0;
    this.polling = true;
    try {
      const msgs = await this.transport.poll();
      // Stopped while this was in flight: drop what came back rather than
      // mutating a session that is being torn down. Harmless in the app,
      // where the session is discarded straight after, but it made the
      // tests read as a divergence -- a late message landing between the
      // hash being taken and the entry count being read.
      if (this.stopped) return 0;
      this.transportError = null;
      if (msgs.length > 0) this.onMessages(msgs);
      return msgs.length;
    } catch (e) {
      this.transportError = e instanceof Error ? e.message : String(e);
      this.onChange();
      return 0;
    } finally {
      this.polling = false;
    }
  }

  private onMessages(msgs: CoopMessage[]): void {
    let changed = false;
    for (const m of msgs) {
      const idx = this.names.indexOf(m.from);
      if (idx < 0) continue;                       // not a participant
      if (m.n < this.consumed[idx]) continue;      // already applied (own echo, replay)
      if (idx === this.me) {
        if (m.n < this.mySent) continue;           // own, already queued/applied
        if (isFogWire(m.action)) {
          // A reload in the middle of a hidden stretch.  Rebuilding the
          // stretch from the relay is not implemented, and guessing would
          // put a wrong position into the next exchange, so stop here.
          this.fogProblem = "this client was reloaded during a hidden stretch";
          this.onNote("Reloaded during a hidden stretch: this duel cannot "
                      + "be resumed from here.", "warning");
          continue;
        }
        // Own action seen only via the relay: a reload.  Adopt it.
        this.mySent = m.n + 1;
      } else if (this.otherQueuedAt === null) {
        this.otherQueuedAt = Date.now();
      }
      this.queues[idx].set(m.n, m.action);
      changed = true;
    }
    if (changed) {
      this.drain();
      this.onChange();
    }
  }

  /**
   * Applies every action the engine can consume right now, in engine
   * order: whoever's turn it is, if their next ordinal has arrived.
   */
  private drain(): void {
    const s = this.session;
    while (!s.gameOver) {
      // A hidden stretch takes the opponent's stream instead of the engine.
      const st = this.hidden();
      if (st || this.fogProblem !== null) {
        if (!st) break;
        const foe = 1 - this.me;
        const fn = this.consumed[foe];
        const wire = this.queues[foe].get(fn);
        if (!wire) break;
        if (!isFogWire(wire)) {
          this.fogProblem = "an open-round entry arrived during a hidden stretch";
          this.onNote(`Opponent broke the fog protocol: ${this.fogProblem}`, "warning");
          break;
        }
        if (!st.onPeer(wire)) break;
        this.queues[foe].delete(fn);
        this.consumed[foe] = fn + 1;
        continue;
      }

      const actor = s.nextActor;
      const n = this.consumed[actor];
      const action = this.queues[actor].get(n);
      if (!action) break;
      this.queues[actor].delete(n);
      this.consumed[actor] = n + 1;
      // A hidden-stretch message outside a hidden stretch: one the opening
      // overtook.  It carries nothing the open duel needs.
      if (isFogWire(action)) continue;
      if (!s.processActionBy(actor, action)) {
        // Invalid by the time its turn came: deterministic substitution
        // (both clients do exactly this on the same state).
        s.processActionBy(actor, { type: "wait" });
        this.onNote(
          `${this.names[actor]}'s ${action.type} was blocked; counted as a wait.`,
          "warning");
      }
      this.afterApplied(actor);
    }
    // The engine may now be waiting on this client's reveal or action.
    this.pumpIntent();
    this.pumpDuel();
  }

  /** Round bookkeeping after participant `actor`'s action was applied. */
  private afterApplied(actor: number): void {
    const s = this.session;
    if (actor !== this.me) this.roundOtherAt = Date.now();
    // The turn wrapping back to (or staying at) an index <= actor means the
    // round closed and the monsters moved: nobody has acted in the new one.
    if (s.gameOver || s.nextActor <= actor) this.roundOtherAt = null;
    // Recompute whether any other participant still has a queued action.
    let anyOther = false;
    for (let i = 0; i < this.queues.length; i++)
      if (i !== this.me && this.queues[i].size > 0) anyOther = true;
    if (!anyOther) this.otherQueuedAt = null;
  }

  /* ================= Duel round protocol (spec §2) ================= */

  /** What the local player is being asked for right now, for the UI. */
  get phaseLabel(): "choose" | "waiting for opponent" | "revealing" | "-" {
    const s = this.session;
    if (!s.isDuel() || s.gameOver) return "-";
    const st = this.hidden();
    if (st) return st.needChoice ? "choose" : "waiting for opponent";
    if (s.phase === "commit")
      return this.choiceRound === s.roundIndex ? "waiting for opponent" : "choose";
    if (s.phase === "reveal") return "revealing";
    return "waiting for opponent";
  }

  /** True when the duel is waiting for this player to choose a move. */
  get myChoicePending(): boolean {
    const s = this.session;
    const st = this.hidden();
    if (st) return st.needChoice;
    if (this.fogProblem !== null) return false;
    return s.isDuel() && !s.gameOver && s.isPlayerActive(this.me)
      && s.phase === "commit" && this.choiceRound !== s.roundIndex;
  }

  /**
   * Seals `action` for this round: draws a salt, sends the commitment, and
   * remembers both so reveal and apply need no further input.  The salt
   * never leaves this client until the reveal, which is what stops the
   * opponent predicting the round's rolls.
   */
  private commitChoice(action: GameAction): boolean {
    const s = this.session;
    // In a hidden round the commitment travels with the first PSI flight
    // rather than as an entry of its own, and the stretch sends it.
    const st = this.hidden();
    if (st) {
      if (!st.needChoice) return false;
      const sealed = { action, salt: randomSaltHex() };
      this.choice = sealed;
      this.choiceRound = st.round;
      this.saveChoice(st.round);
      const ok = st.choose(sealed.action, sealed.salt);
      this.drain();
      return ok;
    }
    if (this.fogProblem !== null) return false;
    if (s.phase !== "commit") return false;
    if (this.choiceRound === s.roundIndex) return false;   // already sealed

    const salt = randomSaltHex();
    this.choice = { action, salt };
    this.choiceRound = s.roundIndex;
    this.saveChoice(s.roundIndex);
    return this.emit({
      type: "commit",
      hex: duelCommitHash(s.duelVisitId, s.roundIndex, this.me, action, salt),
    });
  }

  /**
   * Emits whatever the round protocol owes next from the sealed choice: the
   * reveal once both commits are in, then the action once both reveals are.
   * Called after every drain, so it fires as soon as the opponent's message
   * lands rather than on a timer.
   */
  /**
   * Commits a buffered keypress the moment its round opens.  Called from
   * the same drain the opponent's messages arrive on, so the wait between
   * pressing and being committed is one round, not one window.
   */
  private pumpIntent(): void {
    const s = this.session;
    if (!s.isDuel() || s.gameOver || this.intent === null) return;
    const st = this.hidden();
    if (st) {
      if (!st.needChoice) return;
      const held = this.intent;
      this.intent = null;
      this.commitChoice(held);
      return;
    }
    if (s.phase !== "commit" || this.choiceRound === s.roundIndex) return;
    if (!s.isPlayerActive(this.me)) { this.intent = null; return; }

    // CONSUMED, not kept. A standing order was a fixed compass heading: a
    // player who pressed east once walked east for eleven rounds while
    // their opponent circled and killed them, committing `move 1,0` every
    // single round and never landing a blow. One press is one round's
    // choice; the buffer exists only so a press that arrives mid-round is
    // not thrown away.
    const a = this.intent;
    this.intent = null;
    this.commitChoice(a);
  }

  private pumpDuel(): void {
    const s = this.session;
    if (!s.isDuel() || s.gameOver) return;
    if (!s.isPlayerActive(this.me)) return;
    // A hidden round has no reveal or action entry to emit: the stretch
    // opens them all at once when the duellists come into sight.
    if (this.hidden() || this.fogProblem !== null) return;
    if (this.hasPendingOwn || s.nextActor !== this.me) return;
    // A reload loses the in-memory salt, and the commitment for this round is
    // already on the wire: without the salt no reveal can ever open it and the
    // duel deadlocks for BOTH players until the void timeout refunds it.  Fall
    // back to the copy written at commit time.
    if (!this.choice || this.choiceRound !== s.roundIndex) this.restoreChoice(s.roundIndex);
    if (!this.choice || this.choiceRound !== s.roundIndex) return;

    if (s.phase === "reveal") this.emit({ type: "reveal", hex: this.choice.salt });
    else if (s.phase === "act") this.emit(this.choice.action);
  }

  /** localStorage key for a sealed duel choice. */
  private choiceKey(round: number): string {
    return `rog:duelchoice:${this.session.duelVisitId}:${round}`;
  }

  /** Persists the sealed choice so a reload can still open its commitment. */
  private saveChoice(round: number): void {
    if (!this.choice) return;
    try {
      localStorage.setItem(this.choiceKey(round), JSON.stringify(this.choice));
    } catch { /* private mode or storage disabled: nothing more we can do */ }
  }

  /** Reads back a sealed choice after a reload, if one was stored. */
  private restoreChoice(round: number): void {
    try {
      const raw = localStorage.getItem(this.choiceKey(round));
      if (!raw) return;
      const c = JSON.parse(raw) as { action: GameAction; salt: string };
      if (!c || typeof c.salt !== "string" || !c.action) return;
      this.choice = c;
      this.choiceRound = round;
    } catch { /* unreadable: leave the choice unset */ }
  }

  /**
   * Queues and ships one of this client's own protocol entries.  Applies it
   * straight away when the engine is already waiting for it, so the local
   * view never lags the wire.
   */
  private emit(action: GameAction): boolean {
    const s = this.session;
    const n = this.mySent;
    if (s.nextActor === this.me) {
      if (!s.processActionBy(this.me, action)) return false;
      this.mySent = n + 1;
      this.consumed[this.me] = n + 1;
      this.afterApplied(this.me);
    } else {
      this.queues[this.me].set(n, action);
      this.mySent = n + 1;
    }
    this.outbox.push({ n, action });
    void this.flush();
    this.drain();
    this.onChange();
    return true;
  }

  /**
   * The fixed tick (spec §2c): if the player has not chosen by the
   * deadline, this client commits a WAIT for them -- self-authored, exactly
   * like co-op's grace wait.  Runs from the round opening rather than from
   * the opponent acting, because a commit is invisible until it arrives and
   * two clients each waiting for the other would wait forever.
   */
  private commitTick(): void {
    const s = this.session;
    if (s.gameOver || !s.isPlayerActive(this.me)) return;

    const round = this.currentRound();
    if (this.tickRound !== round) {
      this.tickRound = round;
      this.tickStartedAt = Date.now();
      this.foeCommittedAt = null;
      return;
    }
    if (!this.myChoicePending) return;
    // A buffered press is an answer; commit that rather than waiting for
    // the deadline and then committing a wait over the top of it.
    if (this.intent !== null) { this.pumpIntent(); return; }

    // TWO deadlines, because one number cannot serve both cases.
    //
    // A single flat timer either acts for a player who is still thinking,
    // or leaves them waiting on an idle opponent. But the opponent's
    // commit ARRIVES over the relay, so the client knows which case it is
    // in. If they have not committed either, nobody is waiting on you and
    // there is no reason to rush you: only the long fallback applies, and
    // it exists solely so two clients each waiting for the other cannot
    // wait forever. Once their commit has landed you are the one holding
    // the round up, and a short grace is fair.
    if (this.foeCommittedAt === null && this.foeHasCommitted()) {
      this.foeCommittedAt = Date.now();
    }
    const waited = Date.now();
    if (this.foeCommittedAt !== null) {
      if (waited - this.foeCommittedAt < this.foeGraceMs) return;
    } else if (waited - this.tickStartedAt < this.tickMs) {
      return;
    }
    this.submitLocal({ type: "wait" });
  }

  /** Self-authored wait after the partner acted and this player idled. */
  private graceTick(): void {
    const s = this.session;
    if (s.gameOver || !s.isPlayerActive(this.me)) return;
    if (this.hasPendingOwn) return;
    if (s.nextActor !== this.me) return;
    // A round is waiting on me only if someone else contributed to it:
    // their action applied this round, or queued behind my turn.
    const since = this.otherQueuedAt ?? this.roundOtherAt;
    if (since === null) return;
    if (Date.now() - since < this.graceMs) return;
    this.submitLocal({ type: "wait" });
  }
}
