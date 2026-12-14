'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { BingoEngine, generateCard, findWinningLine, FREE } = require('../docs/engine.js');

const HOST = 'p_host1', BOB = 'p_bob22', CY = 'p_cy333';
function table(opts) {
  const e = new BingoEngine('ABCD', opts);
  assert.ok(e.dispatch(HOST, { type: 'join', player_id: HOST, display_name: 'Ann' }).ok);
  assert.ok(e.dispatch(BOB, { type: 'join', player_id: BOB, display_name: 'Bob' }).ok);
  return e;
}
/** Force a deck so tests know what gets called. */
function rig(e, first) {
  const rest = Array.from({ length: 75 }, (_, i) => i + 1).filter((n) => !first.includes(n));
  e.s.deck = [...rest.reverse(), ...first.slice().reverse()];
}

test('cards: 75-ball column ranges, unique, free centre', () => {
  for (let k = 0; k < 200; k++) {
    const c = generateCard();
    assert.strictEqual(c[12], FREE);
    assert.strictEqual(new Set(c).size, 25);
    c.forEach((n, i) => i !== 12 && assert.ok(n >= (i % 5) * 15 + 1 && n <= (i % 5) * 15 + 15));
  }
});

test('win patterns use only called numbers', () => {
  const card = generateCard();
  assert.strictEqual(findWinningLine(card, new Set(card.slice(0, 4)), 'line'), null);
  assert.deepStrictEqual(findWinningLine(card, new Set(card.slice(0, 5)), 'line'), [0, 1, 2, 3, 4]);
  assert.ok(findWinningLine(card, new Set([card[10], card[11], card[13], card[14]]), 'line')); // free square
  assert.ok(findWinningLine(card, new Set([card[0], card[4], card[20], card[24]]), 'corners'));
  assert.strictEqual(findWinningLine(card, new Set(card.slice(0, 5)), 'blackout'), null);
});

test('join: first player is host, rejoin is idempotent, duplicate names rejected', () => {
  const e = table();
  assert.strictEqual(e.s.host_id, HOST);
  const card = e.player(BOB).card;
  assert.ok(e.dispatch(BOB, { type: 'join', player_id: BOB, display_name: 'Bob' }).ok);
  assert.deepStrictEqual(e.player(BOB).card, card);
  assert.strictEqual(e.s.players.length, 2);
  const dup = e.dispatch(CY, { type: 'join', player_id: CY, display_name: 'bob' });
  assert.strictEqual(dup.ok, false);
  assert.match(dup.out, /taken/);
  assert.strictEqual(e.dispatch('x', { type: 'join', player_id: 'bad id!', display_name: 'Z' }).ok, false);
});

test('only the host controls the game', () => {
  const e = table();
  assert.match(e.dispatch(BOB, { type: 'start_game' }).out, /host/i);
  assert.ok(e.dispatch(HOST, { type: 'start_game', pattern: 'line', interval_ms: 2000 }).ok);
  assert.match(e.dispatch(HOST, { type: 'start_game' }).out, /already running/);
  assert.match(e.dispatch(BOB, { type: 'kick_player', target_id: HOST }).out, /host/i);
});

test('views never leak other players\' cards', () => {
  const e = table();
  const v = e.viewForPlayer(BOB);
  assert.deepStrictEqual(v.card, e.player(BOB).card);
  const text = JSON.stringify(v);
  assert.ok(!text.includes(JSON.stringify(e.player(HOST).card)));
  assert.strictEqual(e.viewForSpectator().card, null);
  assert.strictEqual(e.viewForPlayer('p_nobody'), null);
});

test('auto-calling is driven by tick() and never repeats a number', () => {
  const e = table();
  e.dispatch(HOST, { type: 'start_game', interval_ms: 1500 });
  const t0 = Date.now();
  assert.strictEqual(e.tick(t0), false); // first call not due yet
  let t = e.s.next_call_at;
  for (let i = 0; i < 75; i++) { e.tick(t); t += 1500; }
  assert.strictEqual(e.s.called.length, 75);
  assert.strictEqual(new Set(e.s.called).size, 75);
  e.tick(t + 1500);
  assert.strictEqual(e.s.phase, 'finished');
});

test('manual calling: only host, only in manual mode', () => {
  const e = table();
  e.dispatch(HOST, { type: 'start_game', interval_ms: 0 });
  assert.match(e.dispatch(BOB, { type: 'call_next' }).out, /host/i);
  e.dispatch(HOST, { type: 'call_next' });
  assert.strictEqual(e.s.called.length, 1);
  e.tick(Date.now() + 100000); // timer must not call in manual mode
  assert.strictEqual(e.s.called.length, 1);
  const auto = table();
  auto.dispatch(HOST, { type: 'start_game', interval_ms: 4000 });
  assert.match(auto.dispatch(HOST, { type: 'call_next' }).out, /automatically/);
});

test('valid claim wins; near-simultaneous claims share; window closes via tick', () => {
  const e = table({ claim_window_ms: 1000 });
  e.dispatch(HOST, { type: 'start_game', pattern: 'line', interval_ms: 0 });
  const a = e.player(HOST).card, b = e.player(BOB).card;
  rig(e, [...a.slice(0, 5).filter((n) => n), ...b.slice(0, 5).filter((n) => n)].filter((v, i, arr) => arr.indexOf(v) === i));
  const total = e.s.deck.length;
  for (let i = 0; i < 10 && e.s.called.length < 10; i++) e.dispatch(HOST, { type: 'call_next' });
  const t = 5000;
  assert.ok(e.dispatch(HOST, { type: 'claim_bingo' }, t).ok);
  assert.strictEqual(e.s.phase, 'claiming');
  assert.ok(e.dispatch(BOB, { type: 'claim_bingo' }, t + 500).ok);
  assert.strictEqual(e.s.winners.length, 2);
  assert.strictEqual(e.tick(t + 900), false);
  assert.strictEqual(e.tick(t + 1001), true);
  assert.strictEqual(e.s.phase, 'finished');
  // calling stops during/after claims
  assert.strictEqual(e.s.deck.length, total - e.s.called.length);
});

test('false claim is penalised for N calls', () => {
  const e = table();
  e.dispatch(HOST, { type: 'start_game', pattern: 'blackout', interval_ms: 0 });
  e.dispatch(HOST, { type: 'call_next' });
  const before = e.s.version;
  assert.ok(e.dispatch(BOB, { type: 'claim_bingo' }).ok);
  assert.ok(e.lastClaimError && e.lastClaimError.id === BOB);
  assert.ok(e.s.version > before);
  assert.match(e.dispatch(BOB, { type: 'claim_bingo' }).out, /penalty/i);
  e.dispatch(HOST, { type: 'call_next' });
  e.dispatch(HOST, { type: 'call_next' });
  assert.ok(e.dispatch(BOB, { type: 'claim_bingo' }).ok); // allowed again (and false again)
});

test('late joiner only counts numbers called after sitting down', () => {
  const e = table();
  e.dispatch(HOST, { type: 'start_game', pattern: 'line', interval_ms: 0 });
  const late = generateCard();
  e.dispatch(HOST, { type: 'join', player_id: HOST, display_name: 'Ann' });
  // call 20 numbers, then CY sits down with a card that is already complete in `called`
  const call = Array.from({ length: 20 }, (_, i) => i + 1);
  rig(e, call);
  call.forEach(() => e.dispatch(HOST, { type: 'call_next' }));
  e.dispatch(CY, { type: 'join', player_id: CY, display_name: 'Cy' });
  e.player(CY).card = late.map((n, i) => (i < 5 ? call[i] : n));
  assert.strictEqual(e.player(CY).joined_at_call, 20);
  e.dispatch(CY, { type: 'claim_bingo' });
  assert.strictEqual(e.s.winners.length, 0);
});

test('a plain presence ping does not bump the state version', () => {
  const e = table();
  const v0 = e.s.version;
  const r = e.dispatch(BOB, { type: 'ping' });
  assert.ok(r.ok);
  assert.strictEqual(r.changed, false);
  assert.strictEqual(e.s.version, v0);
});

test('presence timeout and revival', () => {
  const e = table({ presence_timeout_ms: 1000 });
  const now = Date.now();
  e.player(BOB).last_seen = now;
  assert.strictEqual(e.tick(now + 500), false);
  assert.strictEqual(e.tick(now + 1500), true);
  assert.strictEqual(e.player(BOB).connected, false);
  assert.strictEqual(e.player(HOST).connected, true);
  const r = e.dispatch(BOB, { type: 'ping' }, now + 1600);
  assert.ok(r.ok && r.changed);
  assert.strictEqual(e.player(BOB).connected, true);
});

test('leave/kick remove the seat; unknown players get an error', () => {
  const e = table();
  assert.ok(e.dispatch(HOST, { type: 'kick_player', target_id: BOB }).ok);
  assert.strictEqual(e.player(BOB), undefined);
  assert.strictEqual(e.dispatch(BOB, { type: 'claim_bingo' }).ok, false);
  assert.strictEqual(e.dispatch(BOB, { type: 'ping' }).ok, false);
});

test('play again deals new cards; back to lobby resets', () => {
  const e = table();
  e.dispatch(HOST, { type: 'start_game', interval_ms: 0 });
  e.s.phase = 'finished';
  const old = e.player(BOB).card.slice();
  e.dispatch(HOST, { type: 'start_game' });
  assert.notDeepStrictEqual(e.player(BOB).card, old);
  assert.strictEqual(e.s.round, 2);
  e.dispatch(HOST, { type: 'back_to_lobby' });
  assert.strictEqual(e.s.phase, 'lobby');
  assert.strictEqual(e.s.called.length, 0);
});

test('snapshot round-trips (host refresh)', () => {
  const e = table();
  e.dispatch(HOST, { type: 'start_game', interval_ms: 0 });
  e.dispatch(HOST, { type: 'call_next' });
  const r = BingoEngine.importState(e.exportState());
  assert.deepStrictEqual(r.s.called, e.s.called);
  assert.deepStrictEqual(r.player(BOB).card, e.player(BOB).card);
  assert.strictEqual(r.player(HOST).connected, true);
  assert.strictEqual(r.player(BOB).connected, false); // returns via ping/resync
  assert.ok(r.s.version > e.s.version);
  assert.throws(() => BingoEngine.importState('{"x":1}'));
});

test('chat is trimmed and attributed', () => {
  const e = table();
  e.dispatch(BOB, { type: 'chat', text: '  hi   there  ' });
  const last = e.s.log[e.s.log.length - 1];
  assert.deepStrictEqual([last.from, last.text], ['Bob', 'hi there']);
  assert.strictEqual(e.dispatch(BOB, { type: 'chat', text: '   ' }).changed, false);
});
