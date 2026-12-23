'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

const { WSServer } = require('./wsServer');
const { PokerGame, PHASES } = require('./pokerEngine');
const { pickBotName, decideBotAction } = require('./aiBot');
const { TwentyNineGame, T29_PHASES } = require('./twentyNineEngine');
const { decide29BotAction } = require('./twentyNineBot');
const { StatsStorage } = require('./storage');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const SERVER_START_TIME = Date.now();

const statsStorage = new StatsStorage();
// In-memory gzipped static asset cache for ultra-fast online page loads
const staticAssetCache = new Map();

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

// Active rooms: roomId -> { game, hostId, clients: Map<playerId, WSClient>, botTimer, turnTimer, runoutTimer }
const rooms = new Map();
// Map socket clientId -> { roomId, playerId }
const socketSessionMap = new Map();
// Simple per-client rate limiter: clientId -> { count, resetAt }
const rateLimitMap = new Map();

function isRateLimited(clientId, msgType) {
  if (msgType === 'voice_signal' || msgType === 'voice_audio' || msgType === 'ping_latency' || msgType === 'hb') return false;
  const now = Date.now();
  let entry = rateLimitMap.get(clientId);
  if (!entry || now > entry.resetAt) {
    entry = { count: 0, resetAt: now + 1000 };
    rateLimitMap.set(clientId, entry);
  }
  entry.count += 1;
  return entry.count > 25;
}

function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += chars[crypto.randomInt(0, chars.length)];
  }
  return rooms.has(code) ? generateRoomCode() : code;
}

function broadcastRoomState(room) {
  const spectatorCount = room.spectators ? room.spectators.size : 0;
  for (const [playerId, ws] of room.clients.entries()) {
    const state = room.game.getStateForPlayer(playerId);
    state.spectatorCount = spectatorCount;
    ws.sendJSON({
      type: 'game_state',
      hostId: room.hostId,
      myId: playerId,
      isSpectator: false,
      state
    });
  }
  if (room.spectators && room.spectators.size > 0) {
    const specState = room.game.getStateForPlayer(null);
    specState.spectatorCount = spectatorCount;
    for (const [specId, spec] of room.spectators.entries()) {
      spec.ws.sendJSON({
        type: 'game_state',
        hostId: room.hostId,
        myId: specId,
        isSpectator: true,
        state: specState
      });
    }
  }
}

function broadcastEvent(room, payload) {
  for (const ws of room.clients.values()) {
    ws.sendJSON(payload);
  }
  if (room.spectators) {
    for (const spec of room.spectators.values()) {
      spec.ws.sendJSON(payload);
    }
  }
}

function clearRoomTimers(room) {
  if (room.botTimer) {
    clearTimeout(room.botTimer);
    room.botTimer = null;
  }
  if (room.turnTimer) {
    clearTimeout(room.turnTimer);
    room.turnTimer = null;
  }
  if (room.runoutTimer) {
    clearTimeout(room.runoutTimer);
    room.runoutTimer = null;
  }
  if (room.nextHandTimer) {
    clearTimeout(room.nextHandTimer);
    room.nextHandTimer = null;
  }
}

function schedule29NextStep(room) {
  clearRoomTimers(room);
  const game = room.game;
  if (!game) return;

  // Crisp 680ms pause after 4th card so players clearly see all 4 cards & winning card with snappy pacing
  if (game.trickPausePending) {
    room.runoutTimer = setTimeout(() => {
      room.runoutTimer = null;
      if (!rooms.has(game.roomId)) return;
      if (!room.game.trickPausePending) return;
      room.game.finishTrickPause();
      broadcastRoomState(room);
      schedule29NextStep(room);
    }, 680);
    return;
  }

  if (game.phase === T29_PHASES.ROUND_END && game.roundEndRevealEndsAt) {
    const waitMs = Math.max(500, game.roundEndRevealEndsAt - Date.now());
    room.nextHandTimer = setTimeout(() => {
      room.nextHandTimer = null;
      if (!rooms.has(game.roomId)) return;
      if (room.game.phase !== T29_PHASES.ROUND_END) return;
      const res = room.game.startRound();
      if (!res.error) {
        broadcastRoomState(room);
        schedule29NextStep(room);
      }
    }, waitMs);
    return;
  }

  if (
    game.phase === T29_PHASES.LOBBY ||
    game.phase === T29_PHASES.ROUND_END ||
    game.phase === T29_PHASES.MATCH_OVER
  ) {
    return;
  }

  const active = game.players[game.currentTurnIndex];
  if (!active || !active.isBot) return;

  const delay =
    game.phase === T29_PHASES.PLAYING
      ? 240 + crypto.randomInt(0, 120)
      : 220 + crypto.randomInt(0, 100);
  room.botTimer = setTimeout(() => {
    room.botTimer = null;
    if (!rooms.has(game.roomId)) return;
    const curr = game.players[game.currentTurnIndex];
    if (!curr || !curr.isBot) return;

    const decision = decide29BotAction(game, curr);
    if (!decision) return;

    if (decision.type === 'bid') {
      game.handleBid(curr.id, decision.action, decision.amount || 0);
    } else if (decision.type === 'set_trump') {
      game.handleSetTrump(curr.id, decision.suit);
    } else if (decision.type === 'reveal_trump') {
      game.handleRevealTrump(curr.id);
    } else if (decision.type === 'declare_pair') {
      game.handleDeclarePair(curr.id);
    } else if (decision.type === 'play_card') {
      game.handlePlayCard(curr.id, decision.cardCode, { pauseBetweenTricks: true });
    }
    broadcastRoomState(room);
    schedule29NextStep(room);
  }, delay);
}

function scheduleNextStep(room) {
  if (room.gameType === '29') {
    schedule29NextStep(room);
    return;
  }
  clearRoomTimers(room);

  const game = room.game;

  // 1) Animated dramatic All-In runout (Flop -> Turn -> River -> Showdown)
  if (game.allInRunoutPending) {
    room.runoutTimer = setTimeout(() => {
      room.runoutTimer = null;
      if (!rooms.has(game.roomId)) return;
      const more = game.stepAllInRunout();
      broadcastEvent(room, { type: 'action_sfx', action: 'deal' });
      broadcastRoomState(room);
      scheduleNextStep(room);
    }, 760);
    return;
  }

  // 1.5) Auto-reveal all players' cards for 10 seconds at SHOWDOWN, then start next round automatically
  if (game.phase === PHASES.SHOWDOWN) {
    const funded = game.players.filter((p) => p.coins >= game.boardFee && (p.isBot || p.connected));
    if (funded.length >= 2 && game.showdownRevealEndsAt) {
      const waitMs = Math.max(500, game.showdownRevealEndsAt - Date.now());
      room.nextHandTimer = setTimeout(() => {
        room.nextHandTimer = null;
        if (!rooms.has(game.roomId)) return;
        if (room.game.phase !== PHASES.SHOWDOWN) return;
        const res = room.game.startHand({ animatedRunout: true });
        if (!res.error) {
          broadcastEvent(room, { type: 'action_sfx', action: 'deal' });
        }
        broadcastRoomState(room);
        scheduleNextStep(room);
      }, waitMs);
    }
    return;
  }

  if (
    game.phase === PHASES.LOBBY ||
    game.phase === PHASES.GAME_OVER
  ) {
    return;
  }

  const currentPlayer = game.players[game.currentTurnIndex];
  if (!currentPlayer) return;

  // 2) AI Bot turn (snappy, fluid pacing: 580ms - 920ms)
  if (currentPlayer.isBot) {
    const delay = 580 + crypto.randomInt(0, 340);
    room.botTimer = setTimeout(() => {
      room.botTimer = null;
      if (!rooms.has(game.roomId)) return;
      const active = game.players[game.currentTurnIndex];
      if (!active || !active.isBot) return;

      const decision = decideBotAction(game, active);
      if (decision) {
        const res = game.handleAction(active.id, decision.action, decision.amount || 0, {
          animatedRunout: true
        });
        broadcastEvent(room, {
          type: 'action_sfx',
          action: decision.action,
          playerId: active.id,
          playerName: active.name,
          spokenText: res.spokenText || decision.action
        });
        broadcastRoomState(room);
        scheduleNextStep(room);
      }
    }, delay);
    return;
  }

  // 3) Human player 30s turn countdown timer
  const remainingMs = Math.max(1000, (game.turnExpiresAt || Date.now() + game.turnDurationMs) - Date.now());
  room.turnTimer = setTimeout(() => {
    room.turnTimer = null;
    if (!rooms.has(game.roomId)) return;
    const timeoutRes = game.handleTurnTimeout();
    if (timeoutRes) {
      broadcastEvent(room, {
        type: 'action_sfx',
        action: timeoutRes.action,
        playerId: timeoutRes.playerId,
        playerName: timeoutRes.playerName,
        spokenText: timeoutRes.action === 'check' ? 'Check' : 'Fold'
      });
      broadcastRoomState(room);
      scheduleNextStep(room);
    }
  }, remainingMs + 150);
}

function cleanupRoomIfEmpty(roomId) {
  const room = rooms.get(roomId);
  if (!room) return;
  if (room.clients.size === 0) {
    clearRoomTimers(room);
    if (room.spectators) {
      for (const [specId, spec] of room.spectators.entries()) {
        socketSessionMap.delete(specId);
        spec.ws.sendJSON({
          type: 'session_expired',
          message: 'Table closed because all players left.'
        });
      }
      room.spectators.clear();
    }
    rooms.delete(roomId);
  }
}

function getPublicRoomsList() {
  const list = [];
  for (const [roomId, room] of rooms.entries()) {
    const g = room.game;
    if (!g.isPublic) continue;
    const isOpen = g.phase === PHASES.LOBBY && g.players.length < g.maxPlayers;
    const isLive = g.phase !== PHASES.LOBBY && g.phase !== PHASES.GAME_OVER;
    if (!isOpen && !isLive) continue;

    const host = g.players.find((p) => p.id === room.hostId);
    list.push({
      codeRequired: true,
      gameType: room.gameType || 'poker',
      status: isOpen ? 'OPEN' : 'LIVE',
      hostName: host ? host.name : 'Host',
      hostAvatar: host && host.avatar ? host.avatar : '🕶️',
      playersCount: g.players.length,
      maxPlayers: g.maxPlayers,
      startingCoins: g.startingCoins,
      boardFee: g.boardFee,
      useBlinds: g.useBlinds,
      handNumber: g.handNumber,
      pot: g.pot || 0,
      voiceCount: room.voicePeers ? room.voicePeers.size : 0,
      spectatorCount: room.spectators ? room.spectators.size : 0
    });
  }
  return list.sort((a, b) => (a.status === 'OPEN' ? -1 : 1) - (b.status === 'OPEN' ? -1 : 1));
}

function sendJSON(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(JSON.stringify(data));
}

function readJsonBody(req, maxBytes = 32768) {
  return new Promise((resolve, reject) => {
    let body = '';
    let done = false;
    req.on('data', (chunk) => {
      if (done) return;
      body += chunk.toString('utf8');
      if (body.length > maxBytes) {
        done = true;
        req.destroy();
        reject(new Error('Payload too large'));
      }
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (err) {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', (err) => {
      if (done) return;
      done = true;
      reject(err);
    });
  });
}

// ================= WEBRTC STUN + TURN CONFIG (4G/5G NAT Traversal) =================
const DEFAULT_STUN_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun2.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:global.stun.twilio.com:3478' }
];
let cachedIceServers = null;
let cachedIceExpiresAt = 0;

async function resolveIceServers() {
  const now = Date.now();
  if (cachedIceServers && now < cachedIceExpiresAt) {
    return cachedIceServers;
  }

  let servers = [...DEFAULT_STUN_SERVERS];
  let turnActive = false;

  // Option A: Full custom JSON array in env
  if (process.env.ICE_SERVERS_JSON) {
    try {
      const parsed = JSON.parse(process.env.ICE_SERVERS_JSON);
      if (Array.isArray(parsed) && parsed.length > 0) {
        servers = parsed;
        turnActive = parsed.some((s) => JSON.stringify(s.urls || '').includes('turn:'));
      }
    } catch (_) {}
  }

  // Option B: Standard TURN credentials (Cloudflare Calls, Coturn, Twilio, OpenRelay)
  if (process.env.TURN_URL && process.env.TURN_USERNAME && process.env.TURN_CREDENTIAL) {
    servers.push({
      urls: process.env.TURN_URL.split(',').map((u) => u.trim()).filter(Boolean),
      username: process.env.TURN_USERNAME,
      credential: process.env.TURN_CREDENTIAL
    });
    turnActive = true;
  }

  // Option C: Metered.ca Free/Paid Dynamic TURN API
  if (process.env.METERED_APP_NAME && process.env.METERED_API_KEY) {
    try {
      const meteredUrl = `https://${process.env.METERED_APP_NAME}.metered.live/api/v1/turn/credentials?apiKey=${encodeURIComponent(process.env.METERED_API_KEY)}`;
      const resp = await fetch(meteredUrl);
      if (resp.ok) {
        const list = await resp.json();
        if (Array.isArray(list) && list.length > 0) {
          servers = [...DEFAULT_STUN_SERVERS, ...list];
          turnActive = true;
        }
      }
    } catch (_) {
      // Fallback to STUN servers if Metered API is unreachable
    }
  }

  cachedIceServers = { iceServers: servers, turnActive };
  cachedIceExpiresAt = now + 10 * 60 * 1000; // Cache for 10 minutes
  return cachedIceServers;
}

// ================= ADMIN LIVE MONITOR & LOGS (SECRET-KEY ONLY) =================
const DEFAULT_ADMIN_HASH = 'ccd32a74b95800954234cdd5a5d5ee651670459d25a61911c99d05969967fc5f';
const ADMIN_SECRET_HASH = process.env.ADMIN_SECRET
  ? crypto.createHash('sha256').update(process.env.ADMIN_SECRET).digest('hex')
  : DEFAULT_ADMIN_HASH;
const ADMIN_LOGS = [];
const MAX_ADMIN_LOGS = 200;

function pushAdminLog(type, client, detail = '') {
  ADMIN_LOGS.unshift({
    ts: Date.now(),
    time: new Date().toISOString(),
    type,
    ip: client?.ip || '—',
    playerName: client?.playerName || 'Lobby Visitor',
    deviceId: client?.deviceId ? String(client.deviceId).slice(0, 12) : '—',
    detail: String(detail || '').slice(0, 140)
  });
  if (ADMIN_LOGS.length > MAX_ADMIN_LOGS) {
    ADMIN_LOGS.length = MAX_ADMIN_LOGS;
  }
}

function parseDeviceLabel(ua) {
  const s = String(ua || '');
  if (!s) return 'Unknown';
  if (/PokerMamaAndroid|wv\)/i.test(s) && /Android/i.test(s)) return 'Android App';
  if (/Electron/i.test(s)) return /Mac/i.test(s) ? 'Mac App' : 'Windows App';
  if (/iPhone/i.test(s)) return 'iPhone';
  if (/iPad/i.test(s)) return 'iPad';
  if (/Android/i.test(s)) return 'Android Browser';
  if (/Macintosh|Mac OS/i.test(s)) return 'macOS Browser';
  if (/Windows/i.test(s)) return 'Windows Browser';
  if (/Linux/i.test(s)) return 'Linux Browser';
  return 'Web Client';
}

function isAdminAuthorized(req) {
  let provided = '';
  if (typeof req.headers['x-admin-key'] === 'string') {
    provided = req.headers['x-admin-key'].trim();
  } else if (typeof req.headers.authorization === 'string' && req.headers.authorization.startsWith('Bearer ')) {
    provided = req.headers.authorization.slice(7).trim();
  } else {
    try {
      const parsed = new URL(req.url || '/', 'http://localhost');
      provided = (parsed.searchParams.get('key') || '').trim();
    } catch (_) {}
  }
  if (!provided || !ADMIN_SECRET_HASH) return false;
  const a = crypto.createHash('sha256').update(provided).digest();
  const b = Buffer.from(ADMIN_SECRET_HASH, 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function buildAdminLiveSnapshot() {
  const now = Date.now();
  const onlineUsers = [];
  for (const [sockId, c] of wss.clients.entries()) {
    if (c.closed || c.socket.destroyed) continue;
    const sess = socketSessionMap.get(sockId);
    let location = 'Lobby';
    let resolvedName = c.playerName || '';
    if (sess && sess.roomId) {
      const room = rooms.get(sess.roomId);
      const modeTag = room?.gameType === '29' ? '29' : 'Poker';
      location = `${modeTag} Room ${sess.roomId}`;
      if (room?.game?.players) {
        const pl = room.game.players.find((p) => p.id === sess.playerId);
        if (pl?.name) resolvedName = pl.name;
      }
    }
    onlineUsers.push({
      socketId: sockId.slice(0, 8),
      playerName: resolvedName || 'Lobby Visitor',
      ip: c.ip || '—',
      deviceId: c.deviceId ? String(c.deviceId).slice(0, 14) : '—',
      deviceLabel: parseDeviceLabel(c.userAgent),
      location,
      connectedAt: c.connectedAt || now,
      onlineSeconds: Math.max(0, Math.floor((now - (c.connectedAt || now)) / 1000))
    });
  }

  const activeRooms = [];
  for (const [roomId, room] of rooms.entries()) {
    const players = (room.game?.players || []).map((p) => ({
      name: p.name,
      isBot: Boolean(p.isBot),
      team: p.team || null
    }));
    activeRooms.push({
      roomId,
      gameType: room.gameType === '29' ? '29' : 'Poker',
      phase: room.game?.phase || 'LOBBY',
      humanCount: room.clients ? room.clients.size : 0,
      players
    });
  }

  return {
    serverTime: new Date().toISOString(),
    uptimeSeconds: Math.floor(process.uptime()),
    uniqueOnline: wss.getUniqueOnlineCount(),
    totalSockets: onlineUsers.length,
    onlineUsers,
    activeRooms,
    logs: ADMIN_LOGS.slice(0, 150)
  };
}

const ADMIN_DASHBOARD_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="robots" content="noindex,nofollow" />
  <title>POKER MAMA — Admin Live Monitor</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #090d14; color: #f1f5f9; min-height: 100vh; padding: 20px; }
    .wrap { max-width: 1120px; margin: 0 auto; }
    .login-box { max-width: 380px; margin: 12vh auto; background: #111827; border: 1px solid #263244; border-radius: 14px; padding: 26px; box-shadow: 0 20px 50px rgba(0,0,0,.5); }
    .login-box h1 { font-size: 1.2rem; color: #f4c95d; margin-bottom: 6px; }
    .login-box p { font-size: 0.82rem; color: #94a3b8; margin-bottom: 16px; }
    input { width: 100%; padding: 11px 13px; border-radius: 9px; border: 1px solid #334155; background: #0b111b; color: #fff; font-size: 0.92rem; margin-bottom: 12px; }
    button { padding: 9px 15px; border-radius: 9px; border: 1px solid #334155; background: #1e293b; color: #f8fafc; font-weight: 700; font-size: 0.84rem; cursor: pointer; }
    button.gold { background: linear-gradient(135deg, #f4c95d, #d49b27); color: #161005; border: none; }
    button.active { background: #1d4ed8; border-color: #60a5fa; }
    .err { color: #f87171; font-size: 0.8rem; margin-top: 8px; min-height: 18px; }
    .hidden { display: none !important; }
    .head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 18px; padding-bottom: 14px; border-bottom: 1px solid #1e293b; }
    .head h2 { font-size: 1.15rem; color: #f4c95d; }
    .stats { display: flex; flex-wrap: wrap; gap: 10px; margin-bottom: 16px; }
    .stat { background: #111827; border: 1px solid #1f2937; border-radius: 10px; padding: 10px 16px; min-width: 130px; }
    .stat span { display: block; font-size: 0.7rem; color: #94a3b8; text-transform: uppercase; letter-spacing: .06em; }
    .stat strong { font-size: 1.25rem; color: #fff; }
    .tabs { display: flex; gap: 8px; margin-bottom: 14px; }
    .card { background: #111827; border: 1px solid #1f2937; border-radius: 12px; overflow: hidden; margin-bottom: 16px; }
    .card-title { padding: 11px 16px; font-size: 0.86rem; font-weight: 700; background: #0f172a; border-bottom: 1px solid #1f2937; color: #cbd5e1; }
    table { width: 100%; border-collapse: collapse; font-size: 0.82rem; }
    th, td { text-align: left; padding: 10px 14px; border-bottom: 1px solid #1f2937; }
    th { color: #94a3b8; font-size: 0.72rem; text-transform: uppercase; letter-spacing: .05em; }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; color: #93c5fd; }
    .pill { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 0.72rem; font-weight: 700; background: rgba(16,185,129,.18); color: #6ee7b7; }
    .pill.room { background: rgba(244,201,93,.16); color: #fde68a; }
    .pill.log { background: rgba(56,189,248,.16); color: #7dd3fc; }
    .scroll { overflow-x: auto; }
  </style>
</head>
<body>
  <div class="wrap">
    <div id="login-view" class="login-box">
      <h1>Admin Live Monitor</h1>
      <p>Enter your secret Admin Key to view live online players, IP addresses, and server logs.</p>
      <input id="key-input" type="password" placeholder="Admin Secret Key" autocomplete="off" />
      <button id="btn-login" class="gold" style="width:100%">Unlock Admin Panel</button>
      <div id="login-err" class="err"></div>
    </div>

    <div id="dash-view" class="hidden">
      <div class="head">
        <h2>POKER MAMA &bull; Admin Live Monitor &amp; Logs</h2>
        <div style="display:flex;gap:8px;align-items:center">
          <span id="last-sync" style="font-size:.76rem;color:#94a3b8"></span>
          <button id="btn-refresh">Refresh</button>
          <button id="btn-logout">Lock</button>
        </div>
      </div>

      <div class="stats">
        <div class="stat"><span>Unique Online</span><strong id="st-online">0</strong></div>
        <div class="stat"><span>Active Sockets</span><strong id="st-sockets">0</strong></div>
        <div class="stat"><span>Active Rooms</span><strong id="st-rooms">0</strong></div>
        <div class="stat"><span>Server Uptime</span><strong id="st-uptime">0s</strong></div>
      </div>

      <div class="tabs">
        <button id="tab-live" class="active">Live Online &amp; IPs</button>
        <button id="tab-logs">Logs Tab</button>
      </div>

      <div id="pane-live">
        <div class="card">
          <div class="card-title">Connected Players (Live)</div>
          <div class="scroll">
            <table>
              <thead><tr><th>Player Name</th><th>IP Address</th><th>Device</th><th>Location</th><th>Online For</th></tr></thead>
              <tbody id="tbl-users"></tbody>
            </table>
          </div>
        </div>
        <div class="card">
          <div class="card-title">Active Tables (Poker &amp; 29)</div>
          <div class="scroll">
            <table>
              <thead><tr><th>Room Code</th><th>Game</th><th>Phase</th><th>Players</th></tr></thead>
              <tbody id="tbl-rooms"></tbody>
            </table>
          </div>
        </div>
      </div>

      <div id="pane-logs" class="hidden">
        <div class="card">
          <div class="card-title">Recent Server Activity Logs (Last 150 Events)</div>
          <div class="scroll">
            <table>
              <thead><tr><th>Time</th><th>Event</th><th>Player</th><th>IP Address</th><th>Details</th></tr></thead>
              <tbody id="tbl-logs"></tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  </div>
  <script>
    const esc = (s) => String(s || '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    const fmtSec = (s) => s < 60 ? s + 's' : Math.floor(s/60) + 'm ' + (s%60) + 's';
    let adminKey = sessionStorage.getItem('pm_admin_key') || '';
    let pollTimer = null;

    async function loadLive() {
      if (!adminKey) return;
      const resp = await fetch('/api/admin/live', { headers: { 'x-admin-key': adminKey } });
      if (resp.status === 401) {
        sessionStorage.removeItem('pm_admin_key');
        adminKey = '';
        if (pollTimer) clearInterval(pollTimer);
        document.getElementById('dash-view').classList.add('hidden');
        document.getElementById('login-view').classList.remove('hidden');
        document.getElementById('login-err').textContent = 'Invalid Admin Secret Key.';
        return;
      }
      const d = await resp.json();
      document.getElementById('login-view').classList.add('hidden');
      document.getElementById('dash-view').classList.remove('hidden');
      document.getElementById('st-online').textContent = d.uniqueOnline;
      document.getElementById('st-sockets').textContent = d.totalSockets;
      document.getElementById('st-rooms').textContent = (d.activeRooms || []).length;
      document.getElementById('st-uptime').textContent = fmtSec(d.uptimeSeconds || 0);
      document.getElementById('last-sync').textContent = 'Updated ' + new Date().toLocaleTimeString();

      const uRows = (d.onlineUsers || []).map((u) =>
        '<tr><td><strong>' + esc(u.playerName) + '</strong></td>' +
        '<td class="mono">' + esc(u.ip) + '</td>' +
        '<td>' + esc(u.deviceLabel) + '</td>' +
        '<td><span class="pill ' + (u.location === 'Lobby' ? '' : 'room') + '">' + esc(u.location) + '</span></td>' +
        '<td>' + fmtSec(u.onlineSeconds) + '</td></tr>'
      ).join('') || '<tr><td colspan="5" style="color:#64748b">No connected users right now.</td></tr>';
      document.getElementById('tbl-users').innerHTML = uRows;

      const rRows = (d.activeRooms || []).map((r) =>
        '<tr><td class="mono">' + esc(r.roomId) + '</td><td>' + esc(r.gameType) + '</td><td>' + esc(r.phase) + '</td><td>' +
        (r.players || []).map((p) => esc(p.name) + (p.isBot ? ' (Bot)' : '')).join(', ') + '</td></tr>'
      ).join('') || '<tr><td colspan="4" style="color:#64748b">No active tables right now.</td></tr>';
      document.getElementById('tbl-rooms').innerHTML = rRows;

      const lRows = (d.logs || []).map((l) =>
        '<tr><td class="mono">' + esc(new Date(l.ts).toLocaleTimeString()) + '</td>' +
        '<td><span class="pill log">' + esc(l.type) + '</span></td>' +
        '<td>' + esc(l.playerName) + '</td>' +
        '<td class="mono">' + esc(l.ip) + '</td>' +
        '<td>' + esc(l.detail) + '</td></tr>'
      ).join('') || '<tr><td colspan="5" style="color:#64748b">No logs yet.</td></tr>';
      document.getElementById('tbl-logs').innerHTML = lRows;
    }

    document.getElementById('btn-login').onclick = () => {
      const k = document.getElementById('key-input').value.trim();
      if (!k) return;
      adminKey = k;
      sessionStorage.setItem('pm_admin_key', k);
      document.getElementById('login-err').textContent = '';
      loadLive();
      if (pollTimer) clearInterval(pollTimer);
      pollTimer = setInterval(loadLive, 5000);
    };
    document.getElementById('key-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') document.getElementById('btn-login').click();
    });
    document.getElementById('btn-refresh').onclick = loadLive;
    document.getElementById('btn-logout').onclick = () => {
      sessionStorage.removeItem('pm_admin_key');
      adminKey = '';
      if (pollTimer) clearInterval(pollTimer);
      document.getElementById('dash-view').classList.add('hidden');
      document.getElementById('login-view').classList.remove('hidden');
    };
    document.getElementById('tab-live').onclick = () => {
      document.getElementById('tab-live').classList.add('active');
      document.getElementById('tab-logs').classList.remove('active');
      document.getElementById('pane-live').classList.remove('hidden');
      document.getElementById('pane-logs').classList.add('hidden');
    };
    document.getElementById('tab-logs').onclick = () => {
      document.getElementById('tab-logs').classList.add('active');
      document.getElementById('tab-live').classList.remove('active');
      document.getElementById('pane-logs').classList.remove('hidden');
      document.getElementById('pane-live').classList.add('hidden');
    };
    if (adminKey) {
      loadLive();
      pollTimer = setInterval(loadLive, 5000);
    }
  </script>
</body>
</html>`;

// ================= HTTP + REST API SERVER =================
const httpServer = http.createServer(async (req, res) => {
  const urlPath = (req.url || '/').split('?')[0];
  const method = req.method || 'GET';

  // Production security headers (allows microphone for Voice Chat on same origin)
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'microphone=(self)');

  // Optional HTTPS enforcement behind reverse proxies (Render, Railway, Cloudflare, Fly.io)
  if (
    process.env.FORCE_HTTPS === 'true' &&
    req.headers['x-forwarded-proto'] === 'http' &&
    req.headers.host &&
    urlPath !== '/api/health'
  ) {
    res.writeHead(301, { Location: `https://${req.headers.host}${req.url || '/'}` });
    res.end();
    return;
  }

  // 1) Health & System Diagnostics API (GET & HEAD for Render/Railway/UptimeRobot)
  if (urlPath === '/api/health' && (method === 'GET' || method === 'HEAD')) {
    if (method === 'HEAD') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end();
      return;
    }
    return sendJSON(res, 200, {
      status: 'ok',
      uptimeSeconds: Math.floor((Date.now() - SERVER_START_TIME) / 1000),
      activeRooms: rooms.size,
      onlinePlayers: wss.clients.size,
      totalHandsPlayed: statsStorage.data.totalHandsPlayed,
      persistenceMode: statsStorage.persistenceMode,
      turnConfigured: Boolean(
        process.env.TURN_URL || process.env.METERED_API_KEY || process.env.ICE_SERVERS_JSON
      ),
      csprng: 'Node crypto.randomInt (OS Entropy)'
    });
  }

  // 1b) Dynamic WebRTC ICE (STUN + TURN) Config API for Voice Chat
  if (urlPath === '/api/ice-config' && method === 'GET') {
    const cfg = await resolveIceServers();
    return sendJSON(res, 200, cfg);
  }

  // 1c) Admin-Only Secret-Key Live Monitor & Logs Dashboard (zero links in public UI)
  if (urlPath === '/admin' && method === 'GET') {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      'X-Robots-Tag': 'noindex, nofollow'
    });
    res.end(ADMIN_DASHBOARD_HTML);
    return;
  }

  if (urlPath === '/api/admin/live' && method === 'GET') {
    if (!isAdminAuthorized(req)) {
      return sendJSON(res, 401, { error: 'Unauthorized: invalid or missing Admin Secret Key.' });
    }
    return sendJSON(res, 200, buildAdminLiveSnapshot());
  }

  // 2) Live Public Tables API (for Online Browser & Matchmaking)
  if (urlPath === '/api/rooms' && method === 'GET') {
    return sendJSON(res, 200, {
      rooms: getPublicRoomsList(),
      onlinePlayers: wss.getUniqueOnlineCount()
    });
  }

  // 3) Global Persistent Leaderboard API
  if (urlPath === '/api/leaderboard' && method === 'GET') {
    return sendJSON(res, 200, {
      totalHandsPlayed: statsStorage.data.totalHandsPlayed,
      leaderboard: statsStorage.getLeaderboard(25)
    });
  }

  // 3b) Player Profile, XP, Casino Tier & Achievements API
  if (urlPath.startsWith('/api/profile/') && method === 'GET') {
    const playerName = decodeURIComponent(urlPath.replace('/api/profile/', '').trim());
    return sendJSON(res, 200, {
      profile: statsStorage.getProfile(playerName)
    });
  }

  // 4) Room Hand History API
  if (urlPath.startsWith('/api/history/') && method === 'GET') {
    const roomId = urlPath.replace('/api/history/', '').trim().toUpperCase();
    const room = rooms.get(roomId);
    if (!room) {
      return sendJSON(res, 404, { error: 'Room not found' });
    }
    return sendJSON(res, 200, {
      roomId,
      handHistory: room.game.handHistory
    });
  }

  // 5) Cryptographic Provably-Fair Shuffle Verification API
  if (urlPath === '/api/verify-shuffle' && method === 'POST') {
    try {
      const { deckOrder, salt, commitmentHash } = await readJsonBody(req);
      if (!Array.isArray(deckOrder) || deckOrder.length !== 52 || !salt || !commitmentHash) {
        return sendJSON(res, 400, { verified: false, error: 'Missing deckOrder (52 cards), salt, or commitmentHash' });
      }
      const uniqueCards = new Set(deckOrder);
      const computedHash = crypto
        .createHash('sha256')
        .update(`${deckOrder.join(',')}|${salt}`)
        .digest('hex');

      const verified = uniqueCards.size === 52 && computedHash === commitmentHash;
      return sendJSON(res, 200, {
        verified,
        uniqueCardCount: uniqueCards.size,
        computedHash,
        commitmentHash
      });
    } catch (err) {
      return sendJSON(res, 400, { verified: false, error: err.message });
    }
  }

  // Static files from public/
  const safeRelPath = path
    .normalize(urlPath === '/' ? '/index.html' : urlPath)
    .replace(/^(\.\.[/\\])+/, '');
  const filePath = path.join(PUBLIC_DIR, safeRelPath);

  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  try {
    const stat = await fs.promises.stat(filePath);
    let cached = staticAssetCache.get(filePath);
    if (!cached || cached.mtimeMs !== stat.mtimeMs) {
      const raw = await fs.promises.readFile(filePath);
      const ext = path.extname(filePath).toLowerCase();
      const mime = MIME_TYPES[ext] || 'application/octet-stream';
      const gz = zlib.gzipSync(raw, { level: 6 });
      const br = zlib.brotliCompressSync
        ? zlib.brotliCompressSync(raw, {
            params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 }
          })
        : null;
      cached = { mtimeMs: stat.mtimeMs, raw, gz, br, mime };
      staticAssetCache.set(filePath, cached);
    }

    const isVersioned = /[?&]v=/.test(req.url || '');
    const cacheHeader = isVersioned
      ? 'public, max-age=86400'
      : 'no-store, no-cache, must-revalidate';
    const enc = req.headers['accept-encoding'] || '';
    if (cached.br && /\bbr\b/i.test(enc)) {
      res.writeHead(200, {
        'Content-Type': cached.mime,
        'Content-Encoding': 'br',
        'Vary': 'Accept-Encoding',
        'Cache-Control': cacheHeader
      });
      res.end(cached.br);
    } else if (/\bgzip\b/i.test(enc)) {
      res.writeHead(200, {
        'Content-Type': cached.mime,
        'Content-Encoding': 'gzip',
        'Vary': 'Accept-Encoding',
        'Cache-Control': cacheHeader
      });
      res.end(cached.gz);
    } else {
      res.writeHead(200, {
        'Content-Type': cached.mime,
        'Cache-Control': cacheHeader
      });
      res.end(cached.raw);
    }
  } catch (_) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not Found');
  }
});

// ================= WEBSOCKET SERVER =================
const wss = new WSServer(httpServer);

const ALLOWED_AVATARS = new Set(['😎', '🦊', '🦁', '🦅', '👑', '🐉', '🎩', '💎', '♠️', '♥️', '♦️', '♣️']);
function sanitizeAvatar(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return ALLOWED_AVATARS.has(trimmed) ? trimmed : null;
}

function createNewRoomForClient(client, opts) {
  leaveCurrentRoom(client);

  const maxPlayers = Math.min(22, Math.max(2, Number(opts.maxPlayers) || 4));
  const startingCoins = Math.max(10, Math.min(100000, Number(opts.startingCoins) || 100));
  const playerName = (opts.playerName || 'Player 1').trim().slice(0, 18) || 'Player 1';
  const fillWithBots = Boolean(opts.fillWithBots);
  const useBlinds = Boolean(opts.useBlinds);
  const isPublic = opts.isPublic !== false;

  const roomId = generateRoomCode();
  const playerId = client.id;
  const game = new PokerGame(roomId, {
    maxPlayers,
    startingCoins,
    useBlinds,
    isPublic,
    turnDurationMs: 30000,
    onHandComplete: (players, winners) => statsStorage.recordHand(players, winners)
  });
  const playerAvatar = sanitizeAvatar(opts.avatar);
  game.addPlayer({ id: playerId, name: playerName, isBot: false, avatar: playerAvatar });

  const room = {
    game,
    hostId: playerId,
    isQuickMatch: Boolean(opts.isQuickMatch),
    clients: new Map([[playerId, client]]),
    spectators: new Map(), // clientId -> { ws, name }
    voicePeers: new Map(), // playerId -> { muted: boolean }
    botTimer: null,
    turnTimer: null,
    runoutTimer: null
  };
  rooms.set(roomId, room);
  socketSessionMap.set(client.id, { roomId, playerId });

  if (fillWithBots) {
    while (game.players.length < game.maxPlayers) {
      const botId = `bot_${crypto.randomBytes(4).toString('hex')}`;
      const botName = pickBotName(game.players.map((p) => p.name));
      game.addPlayer({ id: botId, name: botName, isBot: true });
    }
    game.startHand({ animatedRunout: true });
    broadcastEvent(room, { type: 'action_sfx', action: 'deal' });
  }

  broadcastRoomState(room);
  client.sendJSON({ type: 'voice_state', peers: serializeVoicePeers(room) });
  scheduleNextStep(room);
  return room;
}

function createNew29RoomForClient(client, opts = {}) {
  leaveCurrentRoom(client);

  const playerName = (opts.playerName || 'Player 1').trim().slice(0, 18) || 'Player 1';
  const playerAvatar = sanitizeAvatar(opts.avatar);
  const fillWithBots = Boolean(opts.fillWithBots);
  const targetScore = Math.min(12, Math.max(3, Math.floor(Number(opts.targetScore) || 6)));
  const isPublic = opts.isPublic !== false;

  const roomId = generateRoomCode();
  const game = new TwentyNineGame(roomId, { targetScore, isPublic });

  const playerId = client.id;
  game.addPlayer({ id: playerId, name: playerName, isBot: false, avatar: playerAvatar });

  const room = {
    gameType: '29',
    game,
    hostId: playerId,
    isQuickMatch: false,
    clients: new Map([[playerId, client]]),
    spectators: new Map(),
    voicePeers: new Map(),
    botTimer: null,
    turnTimer: null,
    runoutTimer: null,
    nextHandTimer: null
  };

  rooms.set(roomId, room);
  socketSessionMap.set(client.id, { roomId, playerId });

  if (fillWithBots) {
    game.fillBots();
    game.startRound();
  }

  broadcastRoomState(room);
  client.sendJSON({ type: 'voice_state', peers: serializeVoicePeers(room) });
  scheduleNextStep(room);
  return room;
}

function serializeVoicePeers(room) {
  if (!room || !room.voicePeers) return [];
  const list = [];
  for (const [id, info] of room.voicePeers.entries()) {
    list.push({ id, muted: Boolean(info.muted) });
  }
  return list;
}

function broadcastOnlineCount() {
  const onlinePlayers = wss.getUniqueOnlineCount();
  const activeTables = getPublicRoomsList().length;
  const payload = { type: 'online_count', onlinePlayers, activeTables };
  for (const c of wss.clients.values()) {
    if (!c.closed && !c.socket.destroyed) {
      c.sendJSON(payload);
    }
  }
}

wss.on('connection', (client) => {
  client.sendJSON({ type: 'connected', clientId: client.id });
  pushAdminLog('connect', client, parseDeviceLabel(client.userAgent));
  broadcastOnlineCount();

  client.on('message', (msg) => {
    if (!msg || typeof msg.type !== 'string') return;
    if (isRateLimited(client.id, msg.type)) {
      client.sendJSON({ type: 'error', message: 'Too many requests. Please slow down.' });
      return;
    }

    if (typeof msg.playerName === 'string' && msg.playerName.trim()) {
      client.playerName = msg.playerName.trim().slice(0, 24);
    }

    switch (msg.type) {
      case 'identify_device': {
        const devId = String(msg.deviceId || '').trim().slice(0, 64);
        if (devId) {
          client.deviceId = devId;
          broadcastOnlineCount();
        }
        if (client.playerName) {
          pushAdminLog('online', client, `Lobby (${parseDeviceLabel(client.userAgent)})`);
        }
        break;
      }

      case 'hb':
        break;

      case 'ping_latency': {
        client.sendJSON({ type: 'pong_latency', ts: Number(msg.ts) || Date.now() });
        break;
      }

      case 'create_room': {
        if (msg.gameType === '29') {
          const r = createNew29RoomForClient(client, msg);
          pushAdminLog('create_29', client, `Created 29 Room ${r?.roomId || ''}`);
        } else {
          const r = createNewRoomForClient(client, msg);
          pushAdminLog('create_poker', client, `Created Poker Room ${r?.roomId || ''}`);
        }
        break;
      }

      case 't29_create_room': {
        const r = createNew29RoomForClient(client, msg);
        pushAdminLog('create_29', client, `Created 29 Room ${r?.roomId || ''}`);
        break;
      }

      case 'quick_match': {
        // Smart Matchmaking: find an open public table with matching coins first, else any open public table, else create one!
        const preferredCoins = Math.max(10, Number(msg.startingCoins) || 100);
        const preferredPlayers = Math.min(22, Math.max(2, Number(msg.maxPlayers) || 4));
        const playerName = (msg.playerName || 'Player').trim().slice(0, 18) || 'Player';
        const playerAvatar = sanitizeAvatar(msg.avatar);

        let matchedRoom = null;
        for (const room of rooms.values()) {
          if ((room.gameType || 'poker') !== 'poker') continue;
          const g = room.game;
          if (room.isQuickMatch && g.phase === PHASES.LOBBY && g.players.length < g.maxPlayers) {
            if (g.startingCoins === preferredCoins) {
              matchedRoom = room;
              break;
            }
            if (!matchedRoom) matchedRoom = room;
          }
        }

        if (matchedRoom) {
          leaveCurrentRoom(client);
          const playerId = client.id;
          const res = matchedRoom.game.addPlayer({ id: playerId, name: playerName, isBot: false, avatar: playerAvatar });
          if (!res.error) {
            matchedRoom.clients.set(playerId, client);
            socketSessionMap.set(client.id, { roomId: matchedRoom.game.roomId, playerId });
            matchedRoom.game.addLog(`⚡ ${playerName} joined via Quick Match!`);
            // Auto-start if table is now full!
            if (matchedRoom.game.players.length >= matchedRoom.game.maxPlayers) {
              matchedRoom.game.startHand({ animatedRunout: true });
              broadcastEvent(matchedRoom, { type: 'action_sfx', action: 'deal' });
            }
            broadcastRoomState(matchedRoom);
            client.sendJSON({ type: 'voice_state', peers: serializeVoicePeers(matchedRoom) });
            scheduleNextStep(matchedRoom);
            break;
          }
        }

        // No open Quick Match room found -> create a new Quick Match room
        createNewRoomForClient(client, {
          playerName,
          avatar: playerAvatar,
          maxPlayers: preferredPlayers,
          startingCoins: preferredCoins,
          useBlinds: Boolean(msg.useBlinds),
          isPublic: true,
          isQuickMatch: true,
          fillWithBots: false
        });
        break;
      }

      case 'spectate_room': {
        const roomId = String(msg.roomId || '').trim().toUpperCase();
        const viewerName = (msg.playerName || 'Spectator').trim().slice(0, 18) || 'Spectator';
        const room = rooms.get(roomId);
        if (!room) {
          client.sendJSON({ type: 'error', message: `Room "${roomId}" not found.` });
          return;
        }
        leaveCurrentRoom(client);
        if (!room.spectators) room.spectators = new Map();
        room.spectators.set(client.id, { ws: client, name: viewerName });
        socketSessionMap.set(client.id, { roomId, playerId: client.id, isSpectator: true });
        room.game.addLog(`👁️ ${viewerName} is watching the table.`);
        broadcastRoomState(room);
        client.sendJSON({ type: 'voice_state', peers: serializeVoicePeers(room) });
        break;
      }

      case 'join_room': {
        const roomId = String(msg.roomId || '').trim().toUpperCase();
        const playerName = (msg.playerName || 'Player').trim().slice(0, 18) || 'Player';
        const playerAvatar = sanitizeAvatar(msg.avatar);
        const room = rooms.get(roomId);

        if (!room) {
          client.sendJSON({ type: 'error', message: `Room "${roomId}" not found.` });
          return;
        }

        leaveCurrentRoom(client);
        pushAdminLog('join_room', client, `Joined ${room.gameType === '29' ? '29' : 'Poker'} Room ${roomId}`);
        const playerId = client.id;
        const result = room.game.addPlayer({ id: playerId, name: playerName, isBot: false, avatar: playerAvatar });
        if (result.error) {
          // If game already started or full, automatically let them watch as a live Spectator!
          if (room.game.phase !== PHASES.LOBBY) {
            if (!room.spectators) room.spectators = new Map();
            room.spectators.set(client.id, { ws: client, name: playerName });
            socketSessionMap.set(client.id, { roomId, playerId: client.id, isSpectator: true });
            room.game.addLog(`👁️ ${playerName} joined as a live spectator.`);
            broadcastRoomState(room);
            client.sendJSON({ type: 'voice_state', peers: serializeVoicePeers(room) });
            break;
          }
          client.sendJSON({ type: 'error', message: result.error });
          return;
        }

        room.clients.set(playerId, client);
        socketSessionMap.set(client.id, { roomId, playerId });
        broadcastRoomState(room);
        client.sendJSON({ type: 'voice_state', peers: serializeVoicePeers(room) });
        break;
      }

      case 'update_starting_coins': {
        const ctx = getSessionContext(client.id);
        if (!ctx) {
          client.sendJSON({ type: 'session_expired', message: 'Session refreshed. Please join or create a table.' });
          return;
        }
        if (ctx.room.hostId !== ctx.playerId) {
          client.sendJSON({ type: 'error', message: 'Only the table host can change starting coins.' });
          return;
        }
        if (ctx.room.game.phase !== PHASES.LOBBY) {
          client.sendJSON({ type: 'error', message: 'Starting coins can only be changed before the game starts.' });
          return;
        }
        const nextCoins = Math.floor(Number(msg.startingCoins));
        if (!Number.isFinite(nextCoins) || nextCoins < 10 || nextCoins > 100000) {
          client.sendJSON({ type: 'error', message: 'Please enter starting coins between 10 and 100,000.' });
          return;
        }
        ctx.room.game.startingCoins = nextCoins;
        ctx.room.game.players.forEach((p) => {
          p.coins = nextCoins;
          p.totalBuyIn = nextCoins;
        });
        ctx.room.game.addLog(`🪙 Host set starting coins to ${nextCoins} 🪙.`);
        broadcastRoomState(ctx.room);
        break;
      }

      case 'update_max_players': {
        const ctx = getSessionContext(client.id);
        if (!ctx) {
          client.sendJSON({ type: 'session_expired', message: 'Session refreshed. Please join or create a table.' });
          return;
        }
        if (ctx.room.hostId !== ctx.playerId) {
          client.sendJSON({ type: 'error', message: 'Only the table host can change max players.' });
          return;
        }
        if (ctx.room.game.phase !== PHASES.LOBBY) {
          client.sendJSON({ type: 'error', message: 'Max players can only be changed before the game starts.' });
          return;
        }
        const nextMax = Math.floor(Number(msg.maxPlayers));
        if (!Number.isFinite(nextMax) || nextMax < 2 || nextMax > 22) {
          client.sendJSON({ type: 'error', message: 'Please enter a player limit between 2 and 22.' });
          return;
        }
        if (nextMax < ctx.room.game.players.length) {
          client.sendJSON({
            type: 'error',
            message: `Cannot set below currently seated players (${ctx.room.game.players.length}).`
          });
          return;
        }
        ctx.room.game.maxPlayers = nextMax;
        ctx.room.game.addLog(`👥 Host updated table size to ${nextMax} players.`);
        broadcastRoomState(ctx.room);
        break;
      }

      case 'add_bot': {
        const ctx = getSessionContext(client.id);
        if (!ctx) {
          client.sendJSON({ type: 'session_expired', message: 'Session refreshed. Please join or create a table.' });
          return;
        }
        if (ctx.room.hostId !== ctx.playerId) {
          client.sendJSON({ type: 'error', message: 'Only the table host can add AI bots.' });
          return;
        }
        const botId = `bot_${crypto.randomBytes(4).toString('hex')}`;
        const botName = pickBotName(ctx.room.game.players.map((p) => p.name));
        const res = ctx.room.game.addPlayer({ id: botId, name: botName, isBot: true });
        if (res.error) {
          client.sendJSON({ type: 'error', message: res.error });
          return;
        }
        broadcastRoomState(ctx.room);
        break;
      }

      case 'remove_bot': {
        const ctx = getSessionContext(client.id);
        if (!ctx) {
          client.sendJSON({ type: 'session_expired', message: 'Session refreshed. Please join or create a table.' });
          return;
        }
        if (ctx.room.hostId !== ctx.playerId) return;
        const bot = [...ctx.room.game.players].reverse().find((p) => p.isBot);
        if (bot) {
          ctx.room.game.removePlayer(bot.id);
          broadcastRoomState(ctx.room);
        }
        break;
      }

      case 'start_game': {
        const ctx = getSessionContext(client.id);
        if (!ctx) {
          client.sendJSON({ type: 'session_expired', message: 'Session refreshed. Please join or create a table.' });
          return;
        }
        if (ctx.room.hostId !== ctx.playerId) {
          client.sendJSON({ type: 'error', message: 'Only the host can start the game.' });
          return;
        }
        if (ctx.room.gameType === '29') {
          if (ctx.room.game.players.length < 4) {
            ctx.room.game.fillBots();
          }
          const res = ctx.room.game.startRound();
          if (res.error) {
            client.sendJSON({ type: 'error', message: res.error });
            return;
          }
          broadcastRoomState(ctx.room);
          scheduleNextStep(ctx.room);
          break;
        }
        if (!ctx.room.game.canStartGame()) {
          client.sendJSON({ type: 'error', message: 'Need at least 2 players to start.' });
          return;
        }
        ctx.room.game.startHand({ animatedRunout: true });
        broadcastEvent(ctx.room, { type: 'action_sfx', action: 'deal' });
        broadcastRoomState(ctx.room);
        scheduleNextStep(ctx.room);
        break;
      }

      case 't29_switch_team': {
        const ctx = getSessionContext(client.id);
        if (!ctx || ctx.room.gameType !== '29') return;
        if (ctx.room.hostId !== ctx.playerId) {
          client.sendJSON({ type: 'error', message: 'Only the room host can pair teams.' });
          return;
        }
        const res = ctx.room.game.togglePlayerTeam(msg.targetPlayerId);
        if (res.error) {
          client.sendJSON({ type: 'error', message: res.error });
          return;
        }
        broadcastRoomState(ctx.room);
        break;
      }

      case 't29_random_pairs': {
        const ctx = getSessionContext(client.id);
        if (!ctx || ctx.room.gameType !== '29') return;
        if (ctx.room.hostId !== ctx.playerId) {
          client.sendJSON({ type: 'error', message: 'Only the room host can randomize teams.' });
          return;
        }
        const res = ctx.room.game.randomizePairs();
        if (res.error) {
          client.sendJSON({ type: 'error', message: res.error });
          return;
        }
        broadcastRoomState(ctx.room);
        break;
      }

      case 't29_bid': {
        const ctx = getSessionContext(client.id);
        if (!ctx || ctx.room.gameType !== '29') return;
        const res = ctx.room.game.handleBid(ctx.playerId, msg.action, msg.amount);
        if (res.error) {
          client.sendJSON({ type: 'error', message: res.error });
          return;
        }
        broadcastRoomState(ctx.room);
        scheduleNextStep(ctx.room);
        break;
      }

      case 't29_set_trump': {
        const ctx = getSessionContext(client.id);
        if (!ctx || ctx.room.gameType !== '29') return;
        const res = ctx.room.game.handleSetTrump(ctx.playerId, msg.suit);
        if (res.error) {
          client.sendJSON({ type: 'error', message: res.error });
          return;
        }
        broadcastRoomState(ctx.room);
        scheduleNextStep(ctx.room);
        break;
      }

      case 't29_reveal_trump': {
        const ctx = getSessionContext(client.id);
        if (!ctx || ctx.room.gameType !== '29') return;
        const res = ctx.room.game.handleRevealTrump(ctx.playerId);
        if (res.error) {
          client.sendJSON({ type: 'error', message: res.error });
          return;
        }
        broadcastRoomState(ctx.room);
        scheduleNextStep(ctx.room);
        break;
      }

      case 't29_declare_pair': {
        const ctx = getSessionContext(client.id);
        if (!ctx || ctx.room.gameType !== '29') return;
        const res = ctx.room.game.handleDeclarePair(ctx.playerId);
        if (res.error) {
          client.sendJSON({ type: 'error', message: res.error });
          return;
        }
        broadcastRoomState(ctx.room);
        scheduleNextStep(ctx.room);
        break;
      }

      case 't29_play_card': {
        const ctx = getSessionContext(client.id);
        if (!ctx || ctx.room.gameType !== '29') return;
        const res = ctx.room.game.handlePlayCard(ctx.playerId, msg.cardCode, { pauseBetweenTricks: true });
        if (res.error) {
          client.sendJSON({ type: 'error', message: res.error });
          return;
        }
        broadcastRoomState(ctx.room);
        scheduleNextStep(ctx.room);
        break;
      }

      case 't29_next_round': {
        const ctx = getSessionContext(client.id);
        if (!ctx || ctx.room.gameType !== '29') return;
        if (ctx.room.game.phase !== T29_PHASES.ROUND_END && ctx.room.game.phase !== T29_PHASES.MATCH_OVER) return;
        clearRoomTimers(ctx.room);
        const res = ctx.room.game.startRound();
        if (res.error) {
          client.sendJSON({ type: 'error', message: res.error });
          return;
        }
        broadcastRoomState(ctx.room);
        scheduleNextStep(ctx.room);
        break;
      }

      case 'player_action': {
        const ctx = getSessionContext(client.id);
        if (!ctx) {
          client.sendJSON({ type: 'session_expired', message: 'Session refreshed. Please join or create a table.' });
          return;
        }
        const { action, amount } = msg;
        const res = ctx.room.game.handleAction(ctx.playerId, action, amount, {
          animatedRunout: true
        });
        if (res.error) {
          client.sendJSON({ type: 'error', message: res.error });
          return;
        }
        const actor = ctx.room.game.players.find((p) => p.id === ctx.playerId);
        broadcastEvent(ctx.room, {
          type: 'action_sfx',
          action,
          playerId: ctx.playerId,
          playerName: actor ? actor.name : '',
          spokenText: res.spokenText || action
        });
        broadcastRoomState(ctx.room);
        scheduleNextStep(ctx.room);
        break;
      }

      case 'rebuy': {
        const ctx = getSessionContext(client.id);
        if (!ctx) {
          client.sendJSON({ type: 'session_expired', message: 'Session refreshed. Please join or create a table.' });
          return;
        }
        const res = ctx.room.game.rebuyPlayer(ctx.playerId);
        if (res.error) {
          client.sendJSON({ type: 'error', message: res.error });
          return;
        }
        broadcastEvent(ctx.room, { type: 'action_sfx', action: 'call' });
        broadcastRoomState(ctx.room);
        break;
      }

      case 'next_hand': {
        const ctx = getSessionContext(client.id);
        if (!ctx) {
          client.sendJSON({ type: 'session_expired', message: 'Session refreshed. Please join or create a table.' });
          return;
        }
        if (ctx.isSpectator) return;
        if (ctx.room.game.phase !== PHASES.SHOWDOWN) return;
        ctx.room.game.startHand({ animatedRunout: true });
        broadcastEvent(ctx.room, { type: 'action_sfx', action: 'deal' });
        broadcastRoomState(ctx.room);
        scheduleNextStep(ctx.room);
        break;
      }

      case 'restart_game': {
        const ctx = getSessionContext(client.id);
        if (!ctx) {
          client.sendJSON({ type: 'session_expired', message: 'Session refreshed. Please join or create a table.' });
          return;
        }
        if (ctx.isSpectator || ctx.room.hostId !== ctx.playerId) return;
        clearRoomTimers(ctx.room);
        // Purge disconnected human players so ghost seats don't stall the rematch
        ctx.room.game.players = ctx.room.game.players.filter((p) => p.isBot || p.connected);
        ctx.room.game.players.forEach((p, i) => {
          p.seat = i;
          p.coins = ctx.room.game.startingCoins;
          p.totalBuyIn = ctx.room.game.startingCoins;
          p.loanGiven = 0;
          p.loanTaken = 0;
          p.eliminated = false;
          p.folded = false;
          p.allIn = false;
          p.winStreak = 0;
          p.holeCards = [];
          p.roundBet = 0;
          p.totalHandBet = 0;
          p.lastAction = '';
          p.stats = { handsPlayed: 0, handsWon: 0, biggestPot: 0 };
        });
        ctx.room.game.loanRequests = [];
        ctx.room.game.loanLedger = [];
        ctx.room.game.endGameVote = null;
        ctx.room.game.finalSettlement = null;
        ctx.room.game.handNumber = 0;
        ctx.room.game.champion = null;
        ctx.room.game.dealerIndex = -1;
        ctx.room.game.phase = PHASES.LOBBY;
        if (ctx.room.game.players.length >= 2) {
          ctx.room.game.startHand({ animatedRunout: true });
          broadcastEvent(ctx.room, { type: 'action_sfx', action: 'deal' });
        }
        broadcastRoomState(ctx.room);
        scheduleNextStep(ctx.room);
        break;
      }

      case 'emote': {
        const ctx = getSessionContext(client.id);
        if (!ctx) {
          client.sendJSON({ type: 'session_expired', message: 'Table session expired (server restarted). Returning to lobby.' });
          return;
        }
        if (ctx.isSpectator) return;
        const text = String(msg.text || '').trim().slice(0, 24);
        if (!text) return;
        broadcastEvent(ctx.room, {
          type: 'player_emote',
          playerId: ctx.playerId,
          text
        });

        // Playful AI bot reaction reply (60% chance) when playing with bots
        const activeBots = ctx.room.game.players.filter((p) => p.isBot && !p.eliminated);
        if (activeBots.length > 0 && crypto.randomInt(0, 100) < 60) {
          const responder = activeBots[crypto.randomInt(0, activeBots.length)];
          const replies = ['😎 Bring it!', '🔥 Let\'s play!', '😂 Haha GG', '👏 Nice!', '🤔 Hmm...'];
          const replyText = replies[crypto.randomInt(0, replies.length)];
          const roomIdSnap = ctx.roomId;
          setTimeout(() => {
            const liveRoom = rooms.get(roomIdSnap);
            if (!liveRoom) return;
            broadcastEvent(liveRoom, {
              type: 'player_emote',
              playerId: responder.id,
              text: replyText
            });
          }, 750 + crypto.randomInt(0, 450));
        }
        break;
      }

      case 'chat': {
        const ctx = getSessionContext(client.id);
        if (!ctx) {
          client.sendJSON({ type: 'session_expired', message: 'Table session expired (server restarted). Returning to lobby.' });
          return;
        }
        const text = String(msg.text || '').trim().slice(0, 140);
        if (!text) return;
        let sender = ctx.room.game.players.find((p) => p.id === ctx.playerId);
        if (!sender && ctx.isSpectator && ctx.room.spectators) {
          const spec = ctx.room.spectators.get(ctx.playerId);
          if (spec) sender = { name: `${spec.name} (Spectator)`, avatar: '👁️' };
        }
        if (!sender) return;
        const timeStr = new Date().toLocaleTimeString('en-US', {
          hour12: false,
          hour: '2-digit',
          minute: '2-digit'
        });
        broadcastEvent(ctx.room, {
          type: 'chat_message',
          sender: sender.name,
          avatar: sender.avatar,
          text,
          time: timeStr
        });

        // Friendly AI bot reply when chatting in a bot table
        const bots = ctx.room.game.players.filter((p) => p.isBot && !p.eliminated);
        if (bots.length > 0 && ctx.room.clients.size === 1) {
          const bot = bots[crypto.randomInt(0, bots.length)];
          const lower = text.toLowerCase();
          let reply = 'Good luck at the table! ♠️';
          if (/\b(hi|hello|hey|salam|assalamu)\b/.test(lower)) reply = `Hey ${sender.name}! Ready to play? 😊`;
          else if (/\b(bluff|lie|fake)\b/.test(lower)) reply = 'Haha, you never know! 😎';
          else if (/\b(gg|nice|good|well)\b/.test(lower)) reply = 'Nice hand! Let\'s keep going 🔥';
          else if (/\b(all in|allin|raise)\b/.test(lower)) reply = 'Bold move! Let\'s see those cards 👀';

          const roomIdSnap = ctx.roomId;
          setTimeout(() => {
            const liveRoom = rooms.get(roomIdSnap);
            if (!liveRoom) return;
            broadcastEvent(liveRoom, {
              type: 'chat_message',
              sender: bot.name,
              avatar: bot.avatar,
              text: reply,
              time: new Date().toLocaleTimeString('en-US', {
                hour12: false,
                hour: '2-digit',
                minute: '2-digit'
              })
            });
          }, 900 + crypto.randomInt(0, 500));
        }
        break;
      }

      case 'voice_join': {
        const ctx = getSessionContext(client.id);
        if (!ctx) {
          client.sendJSON({ type: 'session_expired', message: 'Session refreshed. Please join or create a table.' });
          return;
        }
        const { room, playerId } = ctx;
        pushAdminLog('voice_join', client, `Joined Voice in Room ${ctx.roomId}`);
        if (!room.voicePeers) room.voicePeers = new Map();
        const existingPeers = [...room.voicePeers.keys()].filter((id) => id !== playerId);
        room.voicePeers.set(playerId, { muted: false });

        // Tell joining client who is already in voice chat so it creates WebRTC offers to them
        client.sendJSON({ type: 'voice_joined', peers: existingPeers });

        const player = room.game.players.find((p) => p.id === playerId);
        const spec = room.spectators ? room.spectators.get(playerId) : null;
        const joinerName = player ? player.name : spec ? `${spec.name} (Spectator)` : 'Player';
        const peersPayload = serializeVoicePeers(room);
        broadcastEvent(room, { type: 'voice_state', peers: peersPayload });
        for (const [cid, ws] of room.clients.entries()) {
          if (cid !== playerId) {
            ws.sendJSON({ type: 'voice_user_joined', playerId, name: joinerName });
          }
        }
        if (room.spectators) {
          for (const [sid, s] of room.spectators.entries()) {
            if (sid !== playerId) {
              s.ws.sendJSON({ type: 'voice_user_joined', playerId, name: joinerName });
            }
          }
        }
        break;
      }

      case 'voice_leave': {
        const ctx = getSessionContext(client.id);
        if (!ctx) return;
        const { room, playerId } = ctx;
        if (room.voicePeers && room.voicePeers.delete(playerId)) {
          broadcastEvent(room, { type: 'voice_user_left', playerId });
          broadcastEvent(room, { type: 'voice_state', peers: serializeVoicePeers(room) });
        }
        break;
      }

      case 'voice_mute': {
        const ctx = getSessionContext(client.id);
        if (!ctx) return;
        const { room, playerId } = ctx;
        if (room.voicePeers && room.voicePeers.has(playerId)) {
          room.voicePeers.set(playerId, { muted: Boolean(msg.muted) });
          broadcastEvent(room, { type: 'voice_state', peers: serializeVoicePeers(room) });
        }
        break;
      }

      case 'voice_signal': {
        const ctx = getSessionContext(client.id);
        if (!ctx) return;
        const { room, playerId } = ctx;
        const targetId = String(msg.targetId || '');
        if (!targetId || targetId === playerId || !msg.data) return;
        const targetWs =
          room.clients.get(targetId) ||
          (room.spectators && room.spectators.get(targetId)?.ws);
        if (targetWs) {
          targetWs.sendJSON({
            type: 'voice_signal',
            fromId: playerId,
            data: msg.data
          });
        }
        break;
      }

      case 'voice_audio': {
        const ctx = getSessionContext(client.id);
        if (!ctx) return;
        const { room, playerId } = ctx;
        if (!room.voicePeers || !room.voicePeers.has(playerId)) return;
        if (room.voicePeers.get(playerId).muted) return;
        if (typeof msg.d !== 'string' || msg.d.length === 0 || msg.d.length > 16000) return;

        const sr = Math.min(24000, Math.max(8000, Number(msg.sr) || 12000));
        const targets = Array.isArray(msg.targets) ? msg.targets : null;
        const payload = { type: 'voice_audio', fromId: playerId, sr, d: msg.d };

        const sendToPeer = (peerId) => {
          if (peerId === playerId || !room.voicePeers.has(peerId)) return;
          const ws = room.clients.get(peerId) || (room.spectators && room.spectators.get(peerId)?.ws);
          if (ws) ws.sendJSON(payload);
        };

        if (targets) {
          for (const tid of targets) sendToPeer(String(tid));
        } else {
          for (const peerId of room.voicePeers.keys()) sendToPeer(peerId);
        }
        break;
      }

      case 'loan_request': {
        const ctx = getSessionContext(client.id);
        if (!ctx) {
          client.sendJSON({ type: 'session_expired', message: 'Session refreshed. Please join or create a table.' });
          return;
        }
        if (ctx.isSpectator) return;
        const res = ctx.room.game.createLoanRequest(ctx.playerId, msg.lenderId, msg.amount, msg.note);
        if (res.error) {
          client.sendJSON({ type: 'error', message: res.error });
          return;
        }
        broadcastEvent(ctx.room, {
          type: 'loan_notify',
          message: `🤝 ${res.request.requesterName} asked ${res.request.lenderName} for ${res.request.requestedAmount} 🪙 loan!`
        });
        broadcastRoomState(ctx.room);

        // If lender is an AI Bot, auto-respond with Accept or realistic Counter-Offer negotiation!
        const lender = ctx.room.game.players.find((p) => p.id === res.request.lenderId);
        if (lender && lender.isBot) {
          const roomIdSnap = ctx.roomId;
          const reqIdSnap = res.request.id;
          setTimeout(() => {
            const liveRoom = rooms.get(roomIdSnap);
            if (!liveRoom) return;
            const liveLender = liveRoom.game.players.find((p) => p.id === lender.id);
            if (!liveLender) return;
            const reqAmt = res.request.requestedAmount;
            let botRes;
            if (reqAmt <= Math.max(5, Math.floor(liveLender.coins * 0.25))) {
              botRes = liveRoom.game.respondLoanRequest(liveLender.id, reqIdSnap, 'accept');
              if (botRes.ok) {
                broadcastEvent(liveRoom, { type: 'action_sfx', action: 'call' });
                broadcastEvent(liveRoom, {
                  type: 'loan_notify',
                  message: `✅ ${liveLender.name} accepted & lent ${reqAmt} 🪙!`
                });
              }
            } else {
              const counterAmt = Math.max(1, Math.min(liveLender.coins, Math.floor(reqAmt * 0.65)));
              botRes = liveRoom.game.respondLoanRequest(liveLender.id, reqIdSnap, 'counter', counterAmt);
              if (botRes.ok) {
                broadcastEvent(liveRoom, {
                  type: 'loan_notify',
                  message: `💬 ${liveLender.name} counter-offered ${counterAmt} 🪙 instead of ${reqAmt} 🪙!`
                });
              }
            }
            broadcastRoomState(liveRoom);
          }, 1100);
        }
        break;
      }

      case 'loan_respond': {
        const ctx = getSessionContext(client.id);
        if (!ctx) {
          client.sendJSON({ type: 'session_expired', message: 'Session refreshed. Please join or create a table.' });
          return;
        }
        if (ctx.isSpectator) return;
        const res = ctx.room.game.respondLoanRequest(
          ctx.playerId,
          String(msg.requestId || ''),
          String(msg.decision || ''),
          msg.counterAmount
        );
        if (res.error) {
          client.sendJSON({ type: 'error', message: res.error });
          return;
        }
        if (res.status === 'ACCEPTED') {
          broadcastEvent(ctx.room, { type: 'action_sfx', action: 'call' });
          broadcastEvent(ctx.room, {
            type: 'loan_notify',
            message: `✅ Loan Deal! ${res.ledgerEntry.fromName} lent ${res.ledgerEntry.amount} 🪙 to ${res.ledgerEntry.toName}.`
          });
        } else if (res.status === 'COUNTER_OFFERED' || res.status === 'PENDING_LENDER') {
          broadcastEvent(ctx.room, {
            type: 'loan_notify',
            message: `💬 Negotiation updated: new offer ${res.request.currentOfferAmount} 🪙!`
          });
          // If player countered back to an AI Bot lender, bot decides!
          const lender = ctx.room.game.players.find((p) => p.id === res.request.lenderId);
          if (res.status === 'PENDING_LENDER' && lender && lender.isBot) {
            const roomIdSnap = ctx.roomId;
            const reqIdSnap = res.request.id;
            setTimeout(() => {
              const liveRoom = rooms.get(roomIdSnap);
              if (!liveRoom) return;
              const liveLender = liveRoom.game.players.find((p) => p.id === lender.id);
              if (!liveLender) return;
              const okToLend = res.request.currentOfferAmount <= Math.max(10, Math.floor(liveLender.coins * 0.5));
              const botRes = liveRoom.game.respondLoanRequest(
                liveLender.id,
                reqIdSnap,
                okToLend ? 'accept' : 'reject'
              );
              if (botRes.ok) {
                if (okToLend) broadcastEvent(liveRoom, { type: 'action_sfx', action: 'call' });
                broadcastEvent(liveRoom, {
                  type: 'loan_notify',
                  message: okToLend
                    ? `✅ ${liveLender.name} accepted your negotiated offer of ${res.request.currentOfferAmount} 🪙!`
                    : `❌ ${liveLender.name} declined the negotiated offer.`
                });
                broadcastRoomState(liveRoom);
              }
            }, 950);
          }
        } else if (res.status === 'REJECTED') {
          broadcastEvent(ctx.room, {
            type: 'loan_notify',
            message: `❌ Loan request declined.`
          });
        }
        broadcastRoomState(ctx.room);
        break;
      }

      case 'end_game_request': {
        const ctx = getSessionContext(client.id);
        if (!ctx) {
          client.sendJSON({ type: 'session_expired', message: 'Session refreshed. Please join or create a table.' });
          return;
        }
        if (ctx.isSpectator) return;
        const res = ctx.room.game.initiateEndGameVote(ctx.playerId);
        if (res.error) {
          client.sendJSON({ type: 'error', message: res.error });
          return;
        }
        if (res.ended) {
          clearRoomTimers(ctx.room);
        }
        broadcastRoomState(ctx.room);
        break;
      }

      case 'end_game_vote': {
        const ctx = getSessionContext(client.id);
        if (!ctx) {
          client.sendJSON({ type: 'session_expired', message: 'Session refreshed. Please join or create a table.' });
          return;
        }
        if (ctx.isSpectator) return;
        const res = ctx.room.game.castEndGameVote(ctx.playerId, Boolean(msg.accept));
        if (res.error) {
          client.sendJSON({ type: 'error', message: res.error });
          return;
        }
        if (res.ended) {
          clearRoomTimers(ctx.room);
        } else if (res.cancelled) {
          broadcastEvent(ctx.room, {
            type: 'loan_notify',
            message: `🎲 ${res.byName} wants to keep playing — End Game cancelled.`
          });
        }
        broadcastRoomState(ctx.room);
        break;
      }

      case 'leave_room': {
        pushAdminLog('leave_room', client, 'Left table to Lobby');
        leaveCurrentRoom(client);
        client.sendJSON({ type: 'left_room' });
        break;
      }

      default:
        break;
    }
  });

  client.on('close', () => {
    pushAdminLog('disconnect', client, 'Disconnected');
    rateLimitMap.delete(client.id);
    leaveCurrentRoom(client);
    broadcastOnlineCount();
  });
});

function getSessionContext(socketId) {
  const session = socketSessionMap.get(socketId);
  if (!session) return null;
  const room = rooms.get(session.roomId);
  if (!room) return null;
  return { room, roomId: session.roomId, playerId: session.playerId, isSpectator: Boolean(session.isSpectator) };
}

function leaveCurrentRoom(client) {
  const session = socketSessionMap.get(client.id);
  if (!session) return;
  socketSessionMap.delete(client.id);

  const { roomId, playerId, isSpectator } = session;
  const room = rooms.get(roomId);
  if (!room) return;

  const wasInVoice = room.voicePeers && room.voicePeers.delete(playerId);

  if (isSpectator) {
    if (room.spectators) room.spectators.delete(playerId);
    if (wasInVoice) {
      broadcastEvent(room, { type: 'voice_user_left', playerId });
      broadcastEvent(room, { type: 'voice_state', peers: serializeVoicePeers(room) });
    }
    broadcastRoomState(room);
    return;
  }
  room.clients.delete(playerId);
  room.game.removePlayer(playerId);

  if (room.hostId === playerId) {
    const nextHuman = [...room.clients.keys()][0];
    room.hostId = nextHuman || null;
  }

  if (room.clients.size === 0) {
    cleanupRoomIfEmpty(roomId);
  } else {
    if (wasInVoice) {
      broadcastEvent(room, { type: 'voice_user_left', playerId });
      broadcastEvent(room, { type: 'voice_state', peers: serializeVoicePeers(room) });
    }
    broadcastRoomState(room);
    scheduleNextStep(room);
  }
}

const HOST = process.env.HOST || '0.0.0.0';

httpServer.listen(PORT, HOST, () => {
  console.log(`\n♠️ ♥️  POOKER Enterprise Server running at http://localhost:${PORT}  ♦️ ♣️`);
  console.log(`🔒 CSPRNG Cryptographic Shuffle + SHA-256 Verify API: ACTIVE`);
  console.log(`💾 Stats Persistence Mode: ${statsStorage.persistenceMode.toUpperCase()}`);
  console.log(`🎙️  WebRTC Voice Chat Signaling + ICE/TURN API: ACTIVE\n`);
});

async function gracefulShutdown(signal) {
  console.log(`\n[${signal}] Saving stats and shutting down cleanly...`);
  try {
    await statsStorage.flushNow();
  } catch (_) {}
  httpServer.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2500);
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('unhandledRejection', (err) => {
  console.error('[Non-fatal unhandledRejection]', err && err.message ? err.message : err);
});
