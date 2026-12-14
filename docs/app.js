(() => {
  "use strict";
  // Networking mirrors OnlinePoker: the host's browser runs the game engine, guests
  // send commands to it over MQTT-over-WSS (or BroadcastChannel for tabs in the same
  // browser), and the host publishes each player's private view on a per-player topic.

  const { BingoEngine, letterFor } = window.BingoEngine;
  const $ = (id) => document.getElementById(id);
  const LETTERS = ["B", "I", "N", "G", "O"];

  // ---------------------------------------------------------------------------
  // Identity & URL params
  // ---------------------------------------------------------------------------
  const params = new URLSearchParams(window.location.search);
  const rawRoom = (params.get("room") || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  let roomCode = rawRoom.length === 4 ? rawRoom : "";
  let isSpectator = params.get("spectator") === "1";

  const MQTT_BROKER_URL = params.get("broker") || "wss://broker.emqx.io:8084/mqtt";
  const TOPIC_ROOT = "onlinebingo";

  // Keep a ?broker= override (dev/testing) when we rewrite the URL.
  const brokerQs = () => (params.get("broker") ? `&broker=${encodeURIComponent(params.get("broker"))}` : "");

  const newPlayerId = () => "p_" + Math.random().toString(36).slice(2, 10);

  // One player id per tab. A saved id is reused (a refresh or reopened link rejoins the
  // same seat) unless another open tab is already using it.
  const TAB_ID = Math.random().toString(36).slice(2);
  const ID_LOCK_KEY = "bingo_player_id_lock";
  const ID_LOCK_STALE_MS = 6000;
  let playerId = sessionStorage.getItem("bingo_tab_player_id");
  if (!playerId) {
    let saved = localStorage.getItem("bingo_player_id");
    if (!saved) {
      saved = newPlayerId();
      localStorage.setItem("bingo_player_id", saved);
    }
    let lock = null;
    try {
      lock = JSON.parse(localStorage.getItem(ID_LOCK_KEY) || "null");
    } catch {
      lock = null;
    }
    const lockedByOtherTab = lock && lock.id === saved && Date.now() - lock.at < ID_LOCK_STALE_MS;
    playerId = lockedByOtherTab ? newPlayerId() : saved;
    sessionStorage.setItem("bingo_tab_player_id", playerId);
  }
  const claimIdLock = () => {
    let lock = null;
    try {
      lock = JSON.parse(localStorage.getItem(ID_LOCK_KEY) || "null");
    } catch {
      lock = null;
    }
    if (playerId !== localStorage.getItem("bingo_player_id")) return;
    const free = !lock || lock.tab === TAB_ID || lock.id !== playerId || Date.now() - lock.at >= ID_LOCK_STALE_MS;
    if (free) localStorage.setItem(ID_LOCK_KEY, JSON.stringify({ id: playerId, tab: TAB_ID, at: Date.now() }));
  };
  claimIdLock();
  setInterval(claimIdLock, 2000);
  window.addEventListener("pagehide", () => {
    try {
      const lock = JSON.parse(localStorage.getItem(ID_LOCK_KEY) || "null");
      if (lock && lock.tab === TAB_ID) localStorage.removeItem(ID_LOCK_KEY);
    } catch {
      /* ignore */
    }
  });
  let displayName = params.get("name") || localStorage.getItem("bingo_name") || "";

  // ---------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------
  let currentView = null;
  let engine = null; // only on the host
  let mqttClient = null;
  let bc = null;
  let isHostNode = false;
  let hostTransport = null; // "bc" | "mqtt"
  let guestJoinTimer = null;
  let heartbeatTimer = null;
  let guestSyncTimer = null;
  let hostTickTimer = null;
  let pingTimer = null;
  let lastSyncAt = 0;
  let lastRoundShown = null;
  let lastCalledCount = 0;
  let daubs = new Set();
  let daubsKey = "";
  let toastTimer = null;
  const guestTransports = new Map(); // playerId -> "bc" | "mqtt"

  const topicHost = (code) => `${TOPIC_ROOT}/${code}/host`;
  const topicToPlayer = (code, pid) => `${TOPIC_ROOT}/${code}/to/${pid}`;
  const topicSpectator = (code) => `${TOPIC_ROOT}/${code}/spectator`;
  const topicHeartbeat = (code) => `${TOPIC_ROOT}/${code}/heartbeat`;

  // ---------------------------------------------------------------------------
  // Host snapshot (so the host can refresh without losing the table)
  // ---------------------------------------------------------------------------
  function saveHostSnapshot() {
    if (!engine || !isHostNode || !roomCode) return;
    try {
      localStorage.setItem("bingo_host_room", roomCode);
      localStorage.setItem("bingo_host_owner", playerId);
      localStorage.setItem("bingo_host_snapshot", engine.exportState());
    } catch {
      /* storage full or disabled */
    }
  }
  function loadHostSnapshot(code) {
    // Only the host's own player id may restore the table, so a second tab can't become a second host.
    if (localStorage.getItem("bingo_host_room") === code && localStorage.getItem("bingo_host_owner") === playerId) {
      return localStorage.getItem("bingo_host_snapshot");
    }
    return null;
  }
  function clearHostSnapshot() {
    localStorage.removeItem("bingo_host_room");
    localStorage.removeItem("bingo_host_owner");
    localStorage.removeItem("bingo_host_snapshot");
  }

  // ---------------------------------------------------------------------------
  // Host side
  // ---------------------------------------------------------------------------
  function sendToGuest(pid, payload) {
    const transport = guestTransports.get(pid);
    if (transport === "bc" && bc) {
      bc.postMessage({ to: pid, ...payload });
    } else if (mqttClient && mqttClient.connected) {
      mqttClient.publish(topicToPlayer(roomCode, pid), JSON.stringify(payload), { qos: 1 });
    }
  }

  function publishSpectator() {
    const msg = { type: "state", view: engine.viewForSpectator(), sent_at: Date.now() };
    if (bc) bc.postMessage({ to: "spectator", ...msg });
    if (mqttClient && mqttClient.connected) mqttClient.publish(topicSpectator(roomCode), JSON.stringify(msg), { qos: 1 });
  }

  function broadcastAllViews() {
    saveHostSnapshot();
    for (const pid of engine.playerIds()) {
      const view = engine.viewForPlayer(pid);
      if (!view) continue;
      if (pid === playerId) applyStateView(view);
      else sendToGuest(pid, { type: "state", view, sent_at: Date.now() });
    }
    publishSpectator();
  }

  function handleHostCommand(senderId, cmd) {
    const before = engine.playerIds();
    engine.lastClaimError = null;
    const res = engine.dispatch(senderId, cmd);
    if (res.ok) {
      if (cmd.type === "kick_player" && cmd.target_id) {
        sendToGuest(cmd.target_id, { type: "kicked", message: "The host removed you from the table." });
        guestTransports.delete(cmd.target_id);
      } else if (cmd.type === "leave") {
        sendToGuest(senderId, { type: "kicked", message: "You left the table." });
        guestTransports.delete(senderId);
      } else if (before.length && !engine.playerIds().includes(senderId)) {
        sendToGuest(senderId, { type: "kicked", message: "You are no longer at this table." });
      }
      if (engine.lastClaimError) {
        const { id, message } = engine.lastClaimError;
        if (id === playerId) showToast(message, "bad");
        else sendToGuest(id, { type: "claim_result", ok: false, message });
      }
      if (res.changed) broadcastAllViews();
    } else if (senderId === playerId) {
      showToast(res.out, "bad");
    } else {
      sendToGuest(senderId, { type: "error", message: res.out });
    }
  }

  function handleJoin(pid, name, transport) {
    if (!pid) return;
    const res = engine.dispatch(pid, { type: "join", player_id: pid, display_name: name });
    if (res.ok) {
      guestTransports.set(pid, transport);
      broadcastAllViews();
    } else if (transport === "bc" && bc) {
      bc.postMessage({ to: pid, type: "error", message: res.out });
    } else if (mqttClient && mqttClient.connected) {
      mqttClient.publish(topicToPlayer(roomCode, pid), JSON.stringify({ type: "error", message: res.out }), { qos: 1 });
    }
  }

  function handleSyncRequest(msg) {
    if (msg.spectator) return publishSpectator();
    const pid = msg.from;
    if (!pid) return;
    // A resync request proves the guest is alive (e.g. right after the host refreshed).
    const pres = engine.dispatch(pid, { type: "ping" });
    if (pres.ok && pres.changed) return broadcastAllViews();
    const view = engine.viewForPlayer(pid);
    if (view) sendToGuest(pid, { type: "state", view, sent_at: Date.now() });
    else sendToGuest(pid, { type: "kicked", message: "You are no longer at this table." });
  }

  function handleHostInbound(msg, transport) {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "sync_request") {
      if (msg.from && transport === "mqtt") guestTransports.set(msg.from, transport);
      handleSyncRequest(msg);
    } else if (msg.type === "join") {
      handleJoin(msg.player_id, msg.display_name, transport);
    } else if (msg.from && msg.type !== "set_connected") {
      guestTransports.set(msg.from, transport);
      handleHostCommand(msg.from, msg);
    }
  }

  async function startAsHost(code, restoreSnapshot = null) {
    isHostNode = true;
    isSpectator = false;
    roomCode = code;
    window.history.replaceState({}, "", `${window.location.pathname}?room=${encodeURIComponent(roomCode)}${brokerQs()}`);
    showScreen("connecting", `Opening table ${roomCode}…`, "Connecting to the relay.");

    let restored = false;
    if (restoreSnapshot) {
      try {
        engine = BingoEngine.importState(restoreSnapshot);
        restored = engine.s.room_code === roomCode && engine.isHost(playerId);
      } catch {
        restored = false;
      }
    }
    if (!restored) {
      engine = new BingoEngine(roomCode);
      engine.dispatch(playerId, { type: "join", player_id: playerId, display_name: displayName });
    }
    broadcastAllViews();

    if ("BroadcastChannel" in window) {
      bc = new BroadcastChannel(`bingo-table-${roomCode}`);
      bc.onmessage = (ev) => {
        const msg = ev.data;
        if (!msg || typeof msg !== "object" || msg.to || msg.type === "heartbeat") return;
        handleHostInbound(msg, "bc");
      };
    }

    if (typeof mqtt === "undefined") {
      showToast("Could not load the network library; only tabs in this browser can join.", "bad");
      startHostTimers();
      return;
    }
    mqttClient = mqtt.connect(MQTT_BROKER_URL, {
      clientId: `bingo_host_${roomCode}_${Math.random().toString(36).slice(2, 7)}`,
      clean: true,
      reconnectPeriod: 2500,
    });
    mqttClient.on("connect", () => {
      $("conn-banner").classList.add("hidden");
      mqttClient.subscribe(topicHost(roomCode), { qos: 1 }, (err) => {
        if (!err) {
          showToast(restored ? `Table ${roomCode} restored after refresh.` : `Table ${roomCode} is open. Share the invite link!`);
          broadcastAllViews();
        }
      });
    });
    mqttClient.on("message", (_topic, payload) => {
      let msg;
      try {
        msg = JSON.parse(payload.toString());
      } catch {
        return;
      }
      handleHostInbound(msg, "mqtt");
    });
    mqttClient.on("offline", () => $("conn-banner").classList.remove("hidden"));
    mqttClient.on("error", (err) => showToast(`Relay error: ${err.message || err}`, "bad"));
    startHostTimers();
  }

  function startHostTimers() {
    // 5-second heartbeat so guests notice a missed update and resync.
    clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(() => {
      if (!currentView) return;
      const hb = { type: "heartbeat", version: currentView.state_version };
      if (bc) bc.postMessage(hb);
      if (mqttClient && mqttClient.connected) mqttClient.publish(topicHeartbeat(roomCode), JSON.stringify(hb), { qos: 0 });
    }, 5000);

    // Twice a second: auto-call numbers, close the claim window, mark silent players offline.
    clearInterval(hostTickTimer);
    hostTickTimer = setInterval(() => {
      if (engine && engine.tick(Date.now())) broadcastAllViews();
    }, 500);
  }

  // ---------------------------------------------------------------------------
  // Guest side
  // ---------------------------------------------------------------------------
  function sendCmd(cmd) {
    if (isSpectator) return showToast("Spectators can't act.");
    if (isHostNode) handleHostCommand(playerId, cmd);
    else if (hostTransport === "bc" && bc) bc.postMessage({ from: playerId, ...cmd });
    else if (hostTransport === "mqtt" && mqttClient && mqttClient.connected) {
      mqttClient.publish(topicHost(roomCode), JSON.stringify({ from: playerId, ...cmd }), { qos: 1 });
    } else showToast("Connecting to the host…");
  }

  function requestResync() {
    if (isHostNode || !roomCode) return;
    // Until the first state arrives we aren't seated, so ask to join again (joining is idempotent).
    const payload = isSpectator
      ? { type: "sync_request", spectator: true }
      : currentView
      ? { type: "sync_request", from: playerId }
      : { type: "join", player_id: playerId, display_name: displayName };
    if (hostTransport === "bc" && bc) bc.postMessage(payload);
    else if (mqttClient && mqttClient.connected) mqttClient.publish(topicHost(roomCode), JSON.stringify(payload), { qos: 0 });
  }

  function resetToGate(notice) {
    clearTimeout(guestJoinTimer);
    for (const t of [guestSyncTimer, heartbeatTimer, hostTickTimer, pingTimer]) clearInterval(t);
    if (mqttClient) mqttClient.end(true);
    if (bc) bc.close();
    if (isHostNode) clearHostSnapshot();
    mqttClient = null;
    bc = null;
    engine = null;
    currentView = null;
    hostTransport = null;
    isHostNode = false;
    isSpectator = false;
    roomCode = "";
    lastRoundShown = null;
    lastCalledCount = 0;
    $("winner-overlay").classList.add("hidden");
    $("conn-banner").classList.add("hidden");
    window.history.replaceState({}, "", params.get("broker") ? `${window.location.pathname}?broker=${encodeURIComponent(params.get("broker"))}` : window.location.pathname);
    showScreen("gate");
    if (notice) showToast(notice);
  }

  function joinAsGuest(code, spectatorMode = false) {
    isHostNode = false;
    isSpectator = spectatorMode;
    roomCode = code;
    const qs = `?room=${encodeURIComponent(roomCode)}${isSpectator ? "&spectator=1" : ""}${brokerQs()}`;
    window.history.replaceState({}, "", `${window.location.pathname}${qs}`);
    showScreen("connecting", `${isSpectator ? "Watching" : "Joining"} table ${roomCode}…`, "Connecting to the host…");

    const myBcName = isSpectator ? "spectator" : playerId;
    const joinPayload = isSpectator
      ? { type: "sync_request", spectator: true }
      : { type: "join", player_id: playerId, display_name: displayName };

    const onGuestMessage = (msg, transport) => {
      if (msg.type === "kicked") resetToGate(msg.message);
      else if (msg.type === "error") {
        showToast(msg.message, "bad");
        if (!currentView) {
          clearTimeout(guestJoinTimer);
          $("join-status-text").textContent = msg.message;
        }
      } else if (msg.type === "claim_result") showToast(msg.message, msg.ok ? "good" : "bad");
      else if (msg.type === "state") {
        hostTransport = transport;
        clearTimeout(guestJoinTimer);
        applyStateView(msg.view);
      }
    };

    if ("BroadcastChannel" in window) {
      bc = new BroadcastChannel(`bingo-table-${roomCode}`);
      bc.onmessage = (ev) => {
        const msg = ev.data;
        if (!msg) return;
        if (msg.type === "heartbeat") {
          if (!currentView || msg.version !== currentView.state_version) requestResync();
          return;
        }
        if (msg.to !== myBcName) return;
        onGuestMessage(msg, "bc");
      };
      bc.postMessage(joinPayload);
    }

    startGuestTimers();
    if (typeof mqtt === "undefined") {
      showToast("Could not load the network library; only tabs in this browser can connect.", "bad");
      return;
    }
    mqttClient = mqtt.connect(MQTT_BROKER_URL, {
      clientId: `bingo_${isSpectator ? "tv" : "guest"}_${playerId}_${Math.random().toString(36).slice(2, 7)}`,
      clean: true,
      reconnectPeriod: 2500,
    });

    let attempts = 0;
    const sendMqttJoin = () => {
      if (hostTransport === "bc" || currentView) return;
      attempts += 1;
      const el = $("join-status-text");
      if (el) el.textContent = `Connecting to table ${roomCode} (attempt ${attempts})…`;
      mqttClient.publish(topicHost(roomCode), JSON.stringify(joinPayload), { qos: 1 });
      if (attempts < 5) guestJoinTimer = setTimeout(sendMqttJoin, 2500);
      else if (el) el.textContent = `No answer from table ${roomCode}. Check the code, and make sure the host's tab is open.`;
    };

    const myTopic = isSpectator ? topicSpectator(roomCode) : topicToPlayer(roomCode, playerId);
    mqttClient.on("connect", () => {
      $("conn-banner").classList.add("hidden");
      if (hostTransport === "bc") return;
      mqttClient.subscribe([myTopic, topicHeartbeat(roomCode)], { qos: 1 }, (err) => {
        if (err) return;
        if (currentView) requestResync();
        else sendMqttJoin();
      });
    });
    mqttClient.on("message", (topic, payload) => {
      if (hostTransport === "bc") return;
      let msg;
      try {
        msg = JSON.parse(payload.toString());
      } catch {
        return;
      }
      if (topic === topicHeartbeat(roomCode)) {
        if (msg.type === "heartbeat" && (!currentView || msg.version !== currentView.state_version)) requestResync();
        return;
      }
      onGuestMessage(msg, "mqtt");
    });
    mqttClient.on("error", (err) => showToast(`Network error: ${err.message || err}`, "bad"));
    mqttClient.on("offline", () => currentView && $("conn-banner").classList.remove("hidden"));
  }

  function startGuestTimers() {
    // Fallback: resync if nothing arrived for a while.
    clearInterval(guestSyncTimer);
    guestSyncTimer = setInterval(() => {
      if (!currentView || Date.now() - lastSyncAt >= 5000) requestResync();
    }, 5000);
    // Presence ping: lets the host show who is online.
    clearInterval(pingTimer);
    pingTimer = setInterval(() => {
      if (currentView && !isSpectator) sendCmd({ type: "ping" });
    }, 5000);
  }

  document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && requestResync());
  window.addEventListener("focus", requestResync);

  // ---------------------------------------------------------------------------
  // Rendering
  // ---------------------------------------------------------------------------
  function showScreen(name, title, status) {
    $("screen-gate").classList.toggle("hidden", name !== "gate");
    $("screen-connecting").classList.toggle("hidden", name !== "connecting");
    $("screen-room").classList.toggle("hidden", name !== "room");
    if (name === "connecting") {
      $("connecting-title").textContent = title || "";
      $("join-status-text").textContent = status || "";
    }
  }

  function validCalls(v) {
    return new Set(v.called.slice(v.joined_at_call || 0));
  }

  function applyStateView(view) {
    lastSyncAt = Date.now();
    const unchanged = currentView && currentView.state_version === view.state_version && currentView.room_code === view.room_code;
    const prev = currentView;
    currentView = view;
    if (unchanged) return;

    const key = `bingo_daubs_${view.room_code}_${playerId}_${view.round}`;
    if (key !== daubsKey) {
      daubsKey = key;
      try {
        daubs = new Set(JSON.parse(localStorage.getItem(key) || "[]"));
      } catch {
        daubs = new Set();
      }
    }
    if (view.phase === "lobby") daubs = new Set();

    const newCalls = view.called.length > lastCalledCount;
    if (newCalls && $("auto-daub").checked && view.card) {
      const mine = new Set(view.card);
      for (const n of view.called.slice(lastCalledCount)) if (mine.has(n) && view.called.indexOf(n) >= (view.joined_at_call || 0)) daubs.add(n);
      saveDaubs();
    }
    const animate = newCalls && prev && view.called.length === lastCalledCount + 1;
    lastCalledCount = view.called.length;

    if (prev && view.you_id && view.winners.some((w) => w.id === view.you_id) && !prev.winners.some((w) => w.id === view.you_id)) {
      showToast("BINGO! Verified by the host.", "good");
    }

    // If the host shows us as offline (e.g. it just restarted), announce ourselves right away.
    if (!isHostNode && !view.spectator && view.players.some((p) => p.id === view.you_id && !p.connected)) {
      setTimeout(() => sendCmd({ type: "ping" }), 0);
    }

    showScreen("room");
    $("room-code").textContent = view.room_code;
    document.body.classList.toggle("spectator", !!view.spectator);
    renderPlayers();
    renderControls();
    renderCaller(animate);
    renderCard();
    renderBoard();
    renderChat();
    maybeShowWinners();
  }

  function saveDaubs() {
    try {
      localStorage.setItem(daubsKey, JSON.stringify([...daubs]));
    } catch {
      /* ignore */
    }
  }

  const PHASE_TEXT = {
    lobby: "Waiting to start",
    playing: "Game on",
    paused: "Paused",
    claiming: "Checking Bingo claims…",
    finished: "Round over",
  };

  function renderPlayers() {
    const v = currentView;
    const ul = $("player-list");
    ul.innerHTML = "";
    $("player-count").textContent = `(${v.players.length})`;
    for (const p of v.players) {
      const li = document.createElement("li");
      if (!p.connected) li.className = "offline";
      li.innerHTML = '<span class="dot"></span><span class="name"></span>';
      li.querySelector(".name").textContent = p.name;
      const tags = [];
      if (p.is_host) tags.push(["host", "host"]);
      if (p.id === v.you_id) tags.push(["you", "you"]);
      if (v.winners.some((w) => w.id === p.id)) tags.push(["win", "winner"]);
      if (p.locked) tags.push(["locked", "penalty"]);
      for (const [cls, text] of tags) {
        const t = document.createElement("span");
        t.className = `tag ${cls}`;
        t.textContent = text;
        li.appendChild(t);
      }
      if (v.is_host && p.id !== v.you_id) {
        const k = document.createElement("button");
        k.className = "kick";
        k.title = `Remove ${p.name}`;
        k.textContent = "✕";
        k.onclick = () => sendCmd({ type: "kick_player", target_id: p.id });
        li.appendChild(k);
      }
      ul.appendChild(li);
    }
  }

  function renderControls() {
    const v = currentView;
    const phase = v.phase;
    const idle = phase === "lobby" || phase === "finished";
    $("phase-label").textContent = PHASE_TEXT[phase] + (v.round ? ` · Round ${v.round}` : "");
    $("host-panel").classList.toggle("hidden", !v.is_host);
    $("leave-btn").textContent = v.is_host ? "Close table" : v.spectator ? "Stop watching" : "Leave";
    const gw = $("guest-wait");
    gw.classList.toggle("hidden", v.is_host || !idle);
    gw.textContent =
      phase === "finished"
        ? "Round over. Waiting for the host to start the next one…"
        : `Waiting for the host to start. Pattern: ${v.patterns[v.settings.pattern]}.`;

    if (v.is_host) {
      const sel = $("pattern-select");
      if (!sel.options.length) for (const [k, label] of Object.entries(v.patterns)) sel.add(new Option(label, k));
      if (idle && document.activeElement !== sel && document.activeElement !== $("interval-select")) {
        sel.value = v.settings.pattern;
        $("interval-select").value = String(v.settings.interval_ms);
      }
      sel.disabled = !idle;
      $("interval-select").disabled = !idle;
      $("start-btn").classList.toggle("hidden", !idle);
      $("start-btn").textContent = phase === "finished" ? "Play again (new cards)" : "Start game";
      $("call-btn").classList.toggle("hidden", !(phase === "playing" && v.settings.interval_ms === 0));
      $("pause-btn").classList.toggle("hidden", !(phase === "playing" && v.settings.interval_ms !== 0));
      $("resume-btn").classList.toggle("hidden", phase !== "paused");
      $("lobby-btn").classList.toggle("hidden", phase === "lobby");
    }

    const canClaim = !v.spectator && ["playing", "paused", "claiming"].includes(phase) && !v.winners.some((w) => w.id === v.you_id);
    const locked = !v.spectator && v.called.length < v.locked_until;
    $("bingo-btn").disabled = !canClaim || locked;
    $("lock-note").textContent = locked ? `Penalty: ${v.locked_until - v.called.length} more call(s) before you can claim` : "";
    $("pattern-label").textContent = `Pattern: ${v.patterns[v.settings.pattern]}`;
    $("spectator-note").classList.toggle("hidden", !v.spectator);
  }

  function renderCaller(animate) {
    const called = currentView.called;
    const last = called[called.length - 1];
    const ball = $("current-ball");
    ball.className = "ball" + (last ? ` ${letterFor(last)}` : " empty");
    ball.textContent = last ? `${letterFor(last)}${last}` : "–";
    if (animate) {
      void ball.offsetWidth; // restart the CSS animation
      ball.classList.add("pop");
    }
    $("call-count").textContent = `${called.length} / 75 called`;
    const recent = $("recent-calls");
    recent.innerHTML = "";
    called
      .slice(-6, -1)
      .reverse()
      .forEach((n) => {
        const s = document.createElement("span");
        s.textContent = `${letterFor(n)}${n}`;
        recent.appendChild(s);
      });
  }

  function renderCard() {
    const v = currentView;
    const grid = $("card-grid");
    grid.innerHTML = "";
    if (!v.card) return;
    const called = validCalls(v);
    const winning = new Set(v.winning_line || []);
    v.card.forEach((n, idx) => {
      const cell = document.createElement("div");
      cell.className = "cell";
      if (n === 0) {
        cell.classList.add("free", "daubed");
        cell.textContent = "FREE";
      } else {
        cell.textContent = n;
        if (called.has(n)) cell.classList.add("called");
        if (daubs.has(n)) cell.classList.add("daubed");
        cell.onclick = () => {
          if (daubs.has(n)) daubs.delete(n);
          else daubs.add(n);
          saveDaubs();
          renderCard();
        };
      }
      if (winning.has(idx)) cell.classList.add("winning");
      grid.appendChild(cell);
    });
  }

  function renderBoard() {
    const board = $("board");
    const called = new Set(currentView.called);
    const last = currentView.called[currentView.called.length - 1];
    if (!board.childElementCount) {
      LETTERS.forEach((L) => {
        const h = document.createElement("div");
        h.className = `letter ${L}`;
        h.textContent = L;
        board.appendChild(h);
      });
      for (let row = 0; row < 15; row++) {
        for (let col = 0; col < 5; col++) {
          const n = col * 15 + row + 1;
          const d = document.createElement("div");
          d.className = "num";
          d.dataset.n = n;
          d.textContent = n;
          board.appendChild(d);
        }
      }
    }
    board.querySelectorAll(".num").forEach((d) => {
      const n = Number(d.dataset.n);
      d.classList.toggle("on", called.has(n));
      d.classList.toggle("last", n === last);
    });
  }

  function renderChat() {
    const log = $("chat-log");
    const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
    log.innerHTML = "";
    for (const entry of currentView.log) {
      const li = document.createElement("li");
      if (entry.from) {
        const b = document.createElement("b");
        b.textContent = `${entry.from}: `;
        li.appendChild(b);
        li.appendChild(document.createTextNode(entry.text));
      } else {
        li.className = "sys";
        li.textContent = entry.text;
      }
      log.appendChild(li);
    }
    if (nearBottom) log.scrollTop = log.scrollHeight;
  }

  function maybeShowWinners() {
    const v = currentView;
    if (v.phase !== "finished") {
      $("winner-overlay").classList.add("hidden");
      return;
    }
    const key = `${v.room_code}#${v.round}`;
    if (lastRoundShown === key) return;
    lastRoundShown = key;
    if (!v.winners.length) {
      $("winner-title").textContent = "No winner";
      $("winner-text").textContent = "All 75 numbers were called and nobody claimed.";
    } else {
      const iWon = v.winners.some((w) => w.id === v.you_id);
      $("winner-title").textContent = iWon ? "You won! 🎉" : "BINGO!";
      const names = v.winners.map((w) => w.name).join(" & ");
      $("winner-text").textContent = `${names} won round ${v.round} on call #${v.winners[0].at_call}.`;
    }
    $("winner-overlay").classList.remove("hidden");
  }

  function showToast(text, kind) {
    const t = $("toast");
    t.textContent = text;
    t.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.add("hidden"), kind === "bad" ? 4000 : 3000);
  }

  // ---------------------------------------------------------------------------
  // UI events
  // ---------------------------------------------------------------------------
  function generateRoomCode() {
    const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    const arr = new Uint8Array(4);
    crypto.getRandomValues(arr);
    return Array.from(arr, (b) => chars[b % chars.length]).join("");
  }

  function readName() {
    const n = $("name-input").value.trim();
    if (!n) {
      showToast("Please enter your name first.", "bad");
      $("name-input").focus();
      return null;
    }
    displayName = n;
    localStorage.setItem("bingo_name", n);
    return n;
  }
  function readCode() {
    const code = $("code-input").value.toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (code.length !== 4) {
      showToast("Enter the 4-character table code.", "bad");
      $("code-input").focus();
      return null;
    }
    return code;
  }

  $("name-input").value = displayName;
  $("code-input").value = roomCode;
  $("auto-daub").checked = localStorage.getItem("bingo_auto_daub") === "1";
  $("auto-daub").onchange = () => localStorage.setItem("bingo_auto_daub", $("auto-daub").checked ? "1" : "0");

  $("create-btn").onclick = () => {
    if (!readName()) return;
    startAsHost(generateRoomCode());
  };
  $("join-btn").onclick = () => {
    const code = readCode();
    if (readName() && code) joinAsGuest(code);
  };
  $("watch-btn").onclick = () => {
    const code = readCode();
    if (code) joinAsGuest(code, true);
  };
  $("code-input").addEventListener("keydown", (e) => e.key === "Enter" && $("join-btn").click());
  $("back-btn").onclick = () => resetToGate();
  $("leave-btn").onclick = () => {
    if (isHostNode) return resetToGate("Table closed.");
    if (!isSpectator) sendCmd({ type: "leave" });
    setTimeout(() => resetToGate(), 250); // let the leave message flush first
  };

  const inviteUrl = (extra = "") => `${location.origin}${location.pathname}?room=${encodeURIComponent(roomCode)}${extra}`;
  const copy = (text, msg) => {
    navigator.clipboard?.writeText(text);
    showToast(msg);
  };
  $("copy-link-btn").onclick = () => copy(inviteUrl(), `Invite link for table ${roomCode} copied.`);
  $("copy-watch-btn").onclick = () => copy(inviteUrl("&spectator=1"), "Spectator link copied.");

  $("start-btn").onclick = () =>
    sendCmd({ type: "start_game", pattern: $("pattern-select").value, interval_ms: Number($("interval-select").value) });
  $("call-btn").onclick = () => sendCmd({ type: "call_next" });
  $("pause-btn").onclick = () => sendCmd({ type: "pause" });
  $("resume-btn").onclick = () => sendCmd({ type: "resume_game" });
  $("lobby-btn").onclick = () => sendCmd({ type: "back_to_lobby" });
  $("bingo-btn").onclick = () => sendCmd({ type: "claim_bingo" });
  $("overlay-close").onclick = () => $("winner-overlay").classList.add("hidden");
  $("chat-form").onsubmit = (e) => {
    e.preventDefault();
    const text = $("chat-input").value.trim();
    if (text) sendCmd({ type: "chat", text });
    $("chat-input").value = "";
  };

  // ---------------------------------------------------------------------------
  // Boot: ?room=CODE auto-joins (or restores the host's own table after a refresh)
  // ---------------------------------------------------------------------------
  if (roomCode) {
    if (isSpectator) joinAsGuest(roomCode, true);
    else {
      const snap = loadHostSnapshot(roomCode);
      if (snap) startAsHost(roomCode, snap);
      else if (displayName) joinAsGuest(roomCode);
      else showScreen("gate"); // need a name first; the code is pre-filled
    }
  } else {
    showScreen("gate");
  }
})();
