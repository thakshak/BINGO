'use strict';
// Browser end-to-end check: a host, a guest and a spectator in separate browser contexts,
// talking through a local MQTT broker. Needs Playwright and a Chrome/Chromium binary:
//   npm i --no-save playwright && CHROME=/usr/bin/google-chrome node tools/e2e.js
// mqtt.js is normally loaded from unpkg; here it is served from node_modules so it works offline.
const path = require('path');
const fs = require('fs');
const assert = require('assert');
const { chromium } = require('playwright');
const { startBroker } = require('./dev-broker');
const { createStaticServer } = require('./serve');

const MQTT_JS = fs.readFileSync(path.join(__dirname, '..', 'node_modules', 'mqtt', 'dist', 'mqtt.min.js'));

(async () => {
  const broker = await startBroker(8884);
  const web = createStaticServer();
  await new Promise((r) => web.listen(0, r));
  const base = `http://localhost:${web.address().port}/`;
  const q = (extra = '') => `${base}?broker=ws://localhost:8884${extra}`;
  const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined });
  const errors = [];

  async function newPlayer(label) {
    const ctx = await browser.newContext({ viewport: { width: 1400, height: 950 } });
    await ctx.route('**/unpkg.com/mqtt**', (r) => r.fulfill({ contentType: 'text/javascript', body: MQTT_JS }));
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(`${label}: ${e.message}`));
    page.on('console', (m) => m.type() === 'error' && errors.push(`${label}: ${m.text()}`));
    return page;
  }
  const calledCount = async (p) => Number((await p.textContent('#call-count')).split(' ')[0]);
  const cardNumbers = (p) => p.$$eval('#card-grid .cell', (cs) => cs.map((c) => (c.classList.contains('free') ? 0 : Number(c.textContent))));
  const calledNumbers = (p) => p.$$eval('#board .num.on', (ns) => ns.map((n) => Number(n.textContent)));

  // --- host creates a table
  const host = await newPlayer('host');
  await host.goto(q());
  await host.fill('#name-input', 'Hostess');
  await host.click('#create-btn');
  await host.waitForSelector('#screen-room:not(.hidden)');
  const code = (await host.textContent('#room-code')).trim();
  assert.match(code, /^[A-Z0-9]{4}$/);

  // --- guest joins via invite link, spectator watches
  const guest = await newPlayer('guest');
  await guest.goto(q(`&room=${code}`));
  await guest.fill('#name-input', 'Gus');
  await guest.click('#join-btn');
  await guest.waitForSelector('#screen-room:not(.hidden)');
  const spec = await newPlayer('spectator');
  await spec.goto(q(`&room=${code}&spectator=1`));
  await spec.waitForSelector('#screen-room:not(.hidden)');
  await host.waitForFunction(() => document.querySelectorAll('#player-list li').length === 2);
  assert.strictEqual(await spec.locator('#card-grid .cell').count(), 0, 'spectator must not receive a card');
  assert.ok(await guest.isHidden('#host-panel'), 'guest has no host controls');
  assert.match(await guest.textContent('#guest-wait'), /Waiting for the host/);

  // --- host starts a manual game and calls numbers
  await host.selectOption('#interval-select', '0');
  await host.click('#start-btn');
  await guest.waitForFunction(() => /Game on/.test(document.getElementById('phase-label').textContent));
  await host.waitForSelector('#call-btn:not(.hidden)');
  for (let i = 0; i < 3; i++) {
    await host.click('#call-btn');
    await guest.waitForFunction((n) => Number(document.getElementById('call-count').textContent.split(' ')[0]) === n, i + 1);
  }
  assert.strictEqual(await calledCount(spec), 3);

  // --- false claim is rejected for the guest
  await guest.click('#bingo-btn');
  await guest.waitForFunction(() => /Penalty|Not a Bingo/i.test(document.body.innerText));
  assert.ok(await guest.isDisabled('#bingo-btn'), 'claim button locked during penalty');

  // --- guest reloads mid-game and gets the same card and calls back
  const cardBefore = await cardNumbers(guest);
  await guest.reload();
  await guest.waitForSelector('#screen-room:not(.hidden)');
  await guest.waitForSelector('#screen-room:not(.hidden)');
  await guest.waitForFunction(() => Number(document.getElementById('call-count').textContent.split(' ')[0]) === 3);
  assert.deepStrictEqual(await cardNumbers(guest), cardBefore, 'same seat and card after reload');

  // --- host reloads: table is restored from the saved snapshot, guest stays seated
  await host.reload();
  await host.waitForSelector('#screen-room:not(.hidden)');
  await host.waitForFunction(() => Number(document.getElementById('call-count').textContent.split(' ')[0]) === 3);
  assert.strictEqual((await host.textContent('#room-code')).trim(), code);
  await host.click('#call-btn');
  await guest.waitForFunction(() => Number(document.getElementById('call-count').textContent.split(' ')[0]) === 4, null, { timeout: 15000 });

  // --- play to a real win: host keeps calling, guest claims as soon as their card has a line
  const LINES = [];
  for (let r = 0; r < 5; r++) LINES.push([0, 1, 2, 3, 4].map((c) => r * 5 + c));
  for (let c = 0; c < 5; c++) LINES.push([0, 1, 2, 3, 4].map((r) => r * 5 + c));
  LINES.push([0, 6, 12, 18, 24], [4, 8, 12, 16, 20]);
  const card = await cardNumbers(guest);
  let won = false;
  for (let i = 0; i < 75 && !won; i++) {
    const called = new Set(await calledNumbers(guest));
    const hasLine = LINES.some((l) => l.every((idx) => card[idx] === 0 || called.has(card[idx])));
    if (hasLine) {
      await guest.waitForFunction(() => !document.getElementById('bingo-btn').disabled, null, { timeout: 8000 }).catch(() => {});
      await guest.click('#bingo-btn');
      won = true;
      break;
    }
    const n = await calledCount(host);
    await host.click('#call-btn');
    await guest.waitForFunction((x) => Number(document.getElementById('call-count').textContent.split(' ')[0]) === x, n + 1);
  }
  assert.ok(won, 'guest eventually has a line');
  await host.waitForFunction(() => /Round over/.test(document.getElementById('phase-label').textContent), null, { timeout: 8000 });
  await guest.waitForSelector('#winner-overlay:not(.hidden)');
  assert.match(await guest.textContent('#winner-title'), /won|BINGO/i);
  await spec.waitForFunction(() => /Round over/.test(document.getElementById('phase-label').textContent));
  await host.screenshot({ path: process.env.SHOT_HOST || '/tmp/bingo-host.png' });
  await guest.screenshot({ path: process.env.SHOT_GUEST || '/tmp/bingo-guest.png' });

  // --- kick
  await guest.click('#overlay-close');
  await host.click('#overlay-close');
  await host.click('#player-list li:nth-child(2) .kick');
  await guest.waitForSelector('#screen-gate:not(.hidden)');

  const real = errors.filter((e) => !/favicon|Failed to load resource/.test(e));
  assert.deepStrictEqual(real, [], 'no page errors');
  console.log('e2e OK, table', code);
  await browser.close();
  broker.close();
  web.close();
})().catch((e) => {
  console.error('E2E FAILED:', e);
  process.exit(1);
});
