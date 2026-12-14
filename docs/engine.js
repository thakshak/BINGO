/* Bingo game engine: pure rules + room state, no networking.
 *
 * The host's browser owns one BingoEngine instance (like the Rust/WASM engine in
 * OnlinePoker). Guests send commands, the host runs `dispatch`, and then publishes
 * a per-player `viewForPlayer` so nobody receives another player's card.
 *
 * Works in the browser (window.BingoEngine) and in Node (module.exports) for tests.
 */
(function (root) {
  "use strict";

  const SIZE = 5;
  const FREE = 0;
  const MAX_NUMBER = 75;
  const COLS = ["B", "I", "N", "G", "O"];
  const MAX_PLAYERS = 50;
  const LOG_LIMIT = 60;
  const DEFAULTS = {
    pattern: "line",
    interval_ms: 4000,
    claim_window_ms: 1500,
    lockout_calls: 2,
    min_interval_ms: 1500,
    max_interval_ms: 20000,
    presence_timeout_ms: 15000,
  };

  const range = (n) => Array.from({ length: n }, (_, i) => i);
  function lines() {
    const out = [];
    for (let r = 0; r < SIZE; r++) out.push(range(SIZE).map((c) => r * SIZE + c));
    for (let c = 0; c < SIZE; c++) out.push(range(SIZE).map((r) => r * SIZE + c));
    out.push(range(SIZE).map((i) => i * SIZE + i));
    out.push(range(SIZE).map((i) => i * SIZE + (SIZE - 1 - i)));
    return out;
  }
  const PATTERNS = {
    line: { label: "Any line (row, column or diagonal)", lines: lines() },
    corners: { label: "Four corners", lines: [[0, 4, 20, 24]] },
    x: { label: "Letter X (both diagonals)", lines: [[0, 6, 12, 18, 24, 4, 8, 16, 20]] },
    blackout: { label: "Blackout (full card)", lines: [range(25)] },
  };
  const PATTERN_LABELS = Object.fromEntries(Object.entries(PATTERNS).map(([k, v]) => [k, v.label]));

  // Unbiased random integer in [0, max) from the browser/Node crypto RNG.
  function randInt(max) {
    const c = root.crypto || (typeof require === "function" ? require("crypto").webcrypto : null);
    const limit = Math.floor(0x100000000 / max) * max;
    const buf = new Uint32Array(1);
    do c.getRandomValues(buf);
    while (buf[0] >= limit);
    return buf[0] % max;
  }
  function shuffle(a) {
    const out = a.slice();
    for (let i = out.length - 1; i > 0; i--) {
      const j = randInt(i + 1);
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  }

  /** Standard 75-ball card, row-major, column c uses c*15+1..c*15+15, centre is FREE (0). */
  function generateCard() {
    const cols = range(SIZE).map((c) => shuffle(range(15).map((i) => c * 15 + i + 1)).slice(0, SIZE));
    const card = [];
    for (let r = 0; r < SIZE; r++) for (let c = 0; c < SIZE; c++) card.push(cols[c][r]);
    card[12] = FREE;
    return card;
  }
  const letterFor = (n) => COLS[Math.floor((n - 1) / 15)];

  /** Returns the winning line (cell indexes) or null. Only `calledSet` counts, never client daubs. */
  function findWinningLine(card, calledSet, pattern) {
    const p = PATTERNS[pattern];
    if (!p) return null;
    const covered = (i) => card[i] === FREE || calledSet.has(card[i]);
    return p.lines.find((line) => line.every(covered)) || null;
  }

  const clean = (s, max) => String(s == null ? "" : s).replace(/\s+/g, " ").trim().slice(0, max);

  class BingoEngine {
    constructor(roomCode, opts = {}) {
      this.cfg = Object.assign({}, DEFAULTS, opts);
      this.s = {
        room_code: roomCode,
        version: 1,
        phase: "lobby", // lobby | playing | paused | claiming | finished
        round: 0,
        host_id: null,
        settings: { pattern: this.cfg.pattern, interval_ms: this.cfg.interval_ms },
        players: [],
        deck: [],
        called: [],
        winners: [],
        next_call_at: 0,
        claim_deadline: 0,
        log: [],
      };
    }

    // ---- persistence (host refresh restore) ----
    exportState() {
      return JSON.stringify(this.s);
    }
    static importState(json, opts) {
      const s = JSON.parse(json);
      if (!s || typeof s.room_code !== "string" || !Array.isArray(s.players)) throw new Error("bad snapshot");
      const e = new BingoEngine(s.room_code, opts);
      e.s = s;
      // Everyone is unknown after a host refresh; guests show up again via heartbeat/resync.
      const now = Date.now();
      for (const p of e.s.players) {
        p.last_seen = now;
        if (p.id !== e.s.host_id) p.connected = false;
      }
      e.bump();
      return e;
    }

    // ---- helpers ----
    bump() {
      this.s.version += 1;
    }
    player(id) {
      return this.s.players.find((p) => p.id === id);
    }
    playerIds() {
      return this.s.players.map((p) => p.id);
    }
    note(text, from = null) {
      this.s.log.push({ from, text, at: Date.now() });
      if (this.s.log.length > LOG_LIMIT) this.s.log.shift();
    }
    isHost(id) {
      return id === this.s.host_id;
    }
    requireHost(id) {
      if (!this.isHost(id)) throw new Error("Only the host can do that.");
    }
    idle() {
      return this.s.phase === "lobby" || this.s.phase === "finished";
    }

    // ---- commands ----
    /** Returns { ok: true } or { ok: false, out: "message" }. State changes bump `version`. */
    dispatch(senderId, cmd, now = Date.now()) {
      try {
        const changed = this._run(senderId, cmd || {}, now);
        if (changed !== false) this.bump();
        return { ok: true, changed: changed !== false };
      } catch (err) {
        return { ok: false, out: err.message };
      }
    }

    _run(id, cmd, now) {
      const s = this.s;
      switch (cmd.type) {
        case "join":
          return this._join(cmd.player_id, cmd.display_name, now);
        case "ping": {
          const p = this.player(id);
          if (!p) throw new Error("You are no longer at this table.");
          p.last_seen = now;
          if (!p.connected) {
            p.connected = true;
            this.note(`${p.name} reconnected.`);
            return true;
          }
          return false; // pure presence ping: no version bump, no re-render
        }
        case "set_connected": {
          const p = this.player(cmd.player_id);
          if (!p || p.id === s.host_id || p.connected === !!cmd.connected) return false;
          p.connected = !!cmd.connected;
          this.note(`${p.name} ${p.connected ? "reconnected" : "disconnected"}.`);
          return true;
        }
        case "leave":
          return this._remove(id, "left");
        case "kick_player":
          this.requireHost(id);
          if (cmd.target_id === id || !this.player(cmd.target_id)) throw new Error("Cannot remove that player.");
          return this._remove(cmd.target_id, "was removed by the host");
        case "start_game":
          return this._start(id, cmd, now);
        case "pause":
          this.requireHost(id);
          if (s.phase !== "playing") throw new Error("The game is not running.");
          s.phase = "paused";
          this.note("Host paused the game.");
          return true;
        case "resume_game":
          this.requireHost(id);
          if (s.phase !== "paused") throw new Error("The game is not paused.");
          s.phase = "playing";
          s.next_call_at = now + 1000;
          this.note("Host resumed the game.");
          return true;
        case "call_next":
          this.requireHost(id);
          if (s.phase !== "playing") throw new Error("The game is not running.");
          if (s.settings.interval_ms !== 0) throw new Error("Numbers are called automatically in this game.");
          this._callNext(now);
          return true;
        case "back_to_lobby":
          this.requireHost(id);
          s.phase = "lobby";
          s.called = [];
          s.deck = [];
          s.winners = [];
          s.next_call_at = 0;
          s.claim_deadline = 0;
          for (const p of s.players) {
            p.card = generateCard();
            p.joined_at_call = 0;
            p.locked_until = 0;
          }
          this.note("Host returned the table to the lobby. New cards dealt.");
          return true;
        case "claim_bingo":
          return this._claim(id, now);
        case "chat": {
          const p = this.player(id);
          if (!p) throw new Error("You are not at this table.");
          const text = clean(cmd.text, 200);
          if (!text) return false;
          this.note(text, p.name);
          return true;
        }
        default:
          throw new Error("Unknown command.");
      }
    }

    _join(pid, name, now) {
      const s = this.s;
      pid = clean(pid, 40);
      if (!/^p_[a-z0-9]{3,40}$/i.test(pid)) throw new Error("Bad player id.");
      name = clean(name, 20) || "Player";
      const existing = this.player(pid);
      if (existing) {
        // Idempotent: rejoining (refresh, retry) returns to the same seat and card.
        existing.last_seen = now;
        const was = existing.connected;
        existing.connected = true;
        if (name && name !== existing.name && !s.players.some((p) => p.id !== pid && p.name.toLowerCase() === name.toLowerCase())) {
          existing.name = name;
        }
        if (!was) this.note(`${existing.name} reconnected.`);
        return true;
      }
      if (s.players.length >= MAX_PLAYERS) throw new Error("This table is full.");
      if (s.players.some((p) => p.name.toLowerCase() === name.toLowerCase())) {
        throw new Error("That name is already taken at this table.");
      }
      s.players.push({
        id: pid,
        name,
        card: generateCard(),
        connected: true,
        last_seen: now,
        // Numbers called before a player sat down don't count towards their card.
        joined_at_call: this.idle() ? 0 : s.called.length,
        locked_until: 0,
      });
      if (!s.host_id) s.host_id = pid;
      this.note(`${name} joined the table.`);
      return true;
    }

    _remove(pid, why) {
      const s = this.s;
      const p = this.player(pid);
      if (!p) return false;
      s.players = s.players.filter((x) => x.id !== pid);
      s.winners = s.winners.filter((w) => w.id !== pid);
      this.note(`${p.name} ${why}.`);
      if (pid === s.host_id) s.host_id = null; // the host's browser *is* the server; the table ends with it
      return true;
    }

    _start(id, cmd, now) {
      const s = this.s;
      this.requireHost(id);
      if (!this.idle()) throw new Error("A game is already running.");
      if (cmd.pattern !== undefined) {
        if (!PATTERNS[cmd.pattern]) throw new Error("Unknown pattern.");
        s.settings.pattern = cmd.pattern;
      }
      if (cmd.interval_ms !== undefined) {
        const n = Number(cmd.interval_ms);
        if (!Number.isFinite(n)) throw new Error("Bad calling speed.");
        s.settings.interval_ms = n === 0 ? 0 : Math.min(this.cfg.max_interval_ms, Math.max(this.cfg.min_interval_ms, n));
      }
      if (s.phase === "finished") for (const p of s.players) p.card = generateCard();
      s.round += 1;
      s.deck = shuffle(range(MAX_NUMBER).map((i) => i + 1));
      s.called = [];
      s.winners = [];
      s.claim_deadline = 0;
      for (const p of s.players) {
        p.locked_until = 0;
        p.joined_at_call = 0;
      }
      s.phase = "playing";
      s.next_call_at = now + 1500;
      this.note(`Round ${s.round} started: ${PATTERNS[s.settings.pattern].label}.`);
      return true;
    }

    _callNext(now) {
      const s = this.s;
      const n = s.deck.pop();
      if (n === undefined) {
        s.phase = "finished";
        this.note("All 75 numbers were called and nobody claimed Bingo.");
        return;
      }
      s.called.push(n);
      s.next_call_at = now + (s.settings.interval_ms || 0);
    }

    _claim(id, now) {
      const s = this.s;
      const p = this.player(id);
      if (!p) throw new Error("You are not at this table.");
      if (!["playing", "paused", "claiming"].includes(s.phase)) throw new Error("There is no game to claim.");
      if (s.winners.some((w) => w.id === id)) return false;
      if (s.called.length < p.locked_until) {
        const wait = p.locked_until - s.called.length;
        throw new Error(`False-claim penalty: wait ${wait} more call${wait === 1 ? "" : "s"}.`);
      }
      const valid = new Set(s.called.slice(p.joined_at_call));
      const line = findWinningLine(p.card, valid, s.settings.pattern);
      if (!line) {
        p.locked_until = s.called.length + this.cfg.lockout_calls;
        this.note(`${p.name} called a false Bingo and is locked out for ${this.cfg.lockout_calls} calls.`);
        this.lastClaimError = { id, message: "Not a Bingo yet. Penalty applied." };
        return true;
      }
      s.winners.push({ id, name: p.name, line, at_call: s.called.length });
      this.note(`${p.name} has a valid BINGO!`);
      if (s.phase !== "claiming") {
        // Give others a short window to claim on the same number so near-ties share the win.
        s.phase = "claiming";
        s.claim_deadline = now + this.cfg.claim_window_ms;
      }
      return true;
    }

    /** Time-driven transitions. The host calls this about twice a second. Returns true if state changed. */
    tick(now = Date.now()) {
      const s = this.s;
      let changed = false;
      if (s.phase === "playing" && s.settings.interval_ms > 0 && now >= s.next_call_at) {
        this._callNext(now);
        changed = true;
      } else if (s.phase === "claiming" && now >= s.claim_deadline) {
        s.phase = "finished";
        const names = s.winners.map((w) => w.name).join(", ");
        this.note(`Round ${s.round} over. Winner${s.winners.length > 1 ? "s" : ""}: ${names}.`);
        changed = true;
      }
      for (const p of s.players) {
        if (p.id !== s.host_id && p.connected && now - p.last_seen > this.cfg.presence_timeout_ms) {
          p.connected = false;
          this.note(`${p.name} disconnected.`);
          changed = true;
        }
      }
      if (changed) this.bump();
      return changed;
    }

    // ---- views ----
    _common() {
      const s = this.s;
      return {
        room_code: s.room_code,
        state_version: s.version,
        phase: s.phase,
        round: s.round,
        host_id: s.host_id,
        settings: s.settings,
        patterns: PATTERN_LABELS,
        called: s.called,
        winners: s.winners.map((w) => ({ id: w.id, name: w.name, at_call: w.at_call })),
        players: s.players.map((p) => ({
          id: p.id,
          name: p.name,
          connected: p.connected,
          is_host: p.id === s.host_id,
          locked: s.called.length < p.locked_until,
        })),
        log: s.log.slice(-40),
      };
    }

    /** Full per-player snapshot, including that player's private card. Null if not seated. */
    viewForPlayer(pid) {
      const p = this.player(pid);
      if (!p) return null;
      const win = this.s.winners.find((w) => w.id === pid);
      return Object.assign(this._common(), {
        you_id: pid,
        is_host: pid === this.s.host_id,
        card: p.card,
        joined_at_call: p.joined_at_call,
        locked_until: p.locked_until,
        winning_line: win ? win.line : null,
      });
    }

    /** Spectator view: no cards at all. */
    viewForSpectator() {
      return Object.assign(this._common(), { you_id: null, is_host: false, card: null, spectator: true });
    }
  }

  const api = { BingoEngine, generateCard, findWinningLine, letterFor, PATTERNS, PATTERN_LABELS, FREE, DEFAULTS };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.BingoEngine = api;
})(typeof globalThis !== "undefined" ? globalThis : window);
