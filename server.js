'use strict';

/*
 * buzzer-live — low-latency party buzzer
 *
 * Timing model (the whole point of this app):
 *   Who wins is NOT decided by which packet reaches the server first. Phone Wi-Fi
 *   jitter is 10-80ms and differs per handset, so packet order is mostly a test of
 *   signal strength. Instead:
 *     1. Every client keeps a running estimate of the offset between its own
 *        monotonic clock (performance.now) and this server's monotonic clock,
 *        measured NTP-style over the websocket.
 *     2. On press, the client stamps the moment locally and sends that stamp.
 *     3. The server opens a short collection window on the first buzz, then
 *        orders everyone in it by their corrected press time.
 *   The player's own phone shows/plays feedback instantly off the local press,
 *   so it *feels* like 0ms even though the authoritative order settles ~300ms later.
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { WebSocketServer } = require('ws');
const { ensureCert } = require('./tls-cert');

let QRCode = null;
try { QRCode = require('qrcode'); } catch { /* QR is optional */ }

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');

/* https runs alongside http, not instead of it: phones need a secure origin
 * before a browser will give them a microphone, but plain http stays for
 * anyone who would rather not meet a certificate warning. HTTPS=0 turns it
 * off entirely. */
const HTTPS_ENABLED = process.env.HTTPS !== '0';
const HTTPS_PORT = Number(process.env.HTTPS_PORT) || 3443;
const CERT_DIR = path.join(__dirname, '.certs');

/* ---------------------------------------------------------------- clock -- */
// Monotonic server clock in milliseconds. Never jumps when the OS clock does.
const EPOCH_WALL = Date.now();
const EPOCH_HR = process.hrtime.bigint();
const now = () => EPOCH_WALL + Number(process.hrtime.bigint() - EPOCH_HR) / 1e6;

/* ----------------------------------------------------------------- util -- */
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no I/O/0/1
function makeCode(len = 4) {
  let out = '';
  for (let i = 0; i < len; i++) {
    out += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
  }
  return out;
}

function normalisePhone(raw) {
  const digits = String(raw || '').replace(/[^0-9]/g, '');
  return digits.slice(-15);
}

function cleanName(raw) {
  return String(raw || '').replace(/\s+/g, ' ').trim().slice(0, 24);
}

function lanAddresses() {
  const out = [];
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const ni of ifaces[name] || []) {
      if (ni.family === 'IPv4' && !ni.internal) out.push(ni.address);
    }
  }
  // 192.168.* first: that is almost always the one phones can reach.
  out.sort((a, b) => (b.startsWith('192.168.') ? 1 : 0) - (a.startsWith('192.168.') ? 1 : 0));
  return out;
}

/* ----------------------------------------------------------------- state -- */
const DEFAULT_SETTINGS = {
  resolveWindowMs: 300,   // how long to collect buzzes before ranking them
  armDelayMs: 700,        // lead time so every phone opens at the same instant
  countdown: true,        // show 3-2-1 during the lead time
  questionSec: 0,         // 0 = no question timer
  earlyPenalty: 'round',  // 'none' | 'ms' | 'round'
  earlyPenaltyMs: 2000,
  reopenAfterResolve: false, // auto-unlock for players who have not buzzed yet
  hostSound: 'classic',
  maxPlayers: 80,            // comfortably above 10 solo, or 5 teams of 5
  teamSelfJoin: true,        // players pick their own team as they join
};

const TEAM_COLOURS = ['#e8453c', '#2f7ae5', '#1fa463', '#f0a202', '#8e44ad', '#17a2b8', '#d6336c', '#6b7a3a'];

const rooms = new Map();

function createRoom(code) {
  const room = {
    code,
    createdAt: now(),
    hosts: new Set(),
    players: new Map(),
    settings: { ...DEFAULT_SETTINGS },
    mode: 'solo',         // 'solo' | 'teams'
    teams: new Map(),     // tid -> { tid, name, colour, score }
    h2h: null,            // duel: [pidA, pidB] in solo mode, [tidA, tidB] in team mode
    manualLock: false,    // host pressed Lock
    round: newRound(0),
  };
  rooms.set(code, room);
  return room;
}

let teamSeq = 0;
function createTeam(room, name) {
  const tid = 't' + (++teamSeq);
  const team = {
    tid,
    name: cleanName(name) || 'Team ' + (room.teams.size + 1),
    colour: TEAM_COLOURS[room.teams.size % TEAM_COLOURS.length],
    score: 0,
  };
  room.teams.set(tid, team);
  return team;
}

function newRound(n) {
  return {
    n,
    state: 'idle',  // idle | countdown | open | resolving | locked
    openAt: 0,
    closeAt: 0,     // 0 = no timer
    buzzes: [],
    resolveTimer: null,
    openTimer: null,
    closeTimer: null,
    endedReason: null,
  };
}

function clearRoundTimers(round) {
  for (const key of ['resolveTimer', 'openTimer', 'closeTimer']) {
    if (round[key]) { clearTimeout(round[key]); round[key] = null; }
  }
}

/* ------------------------------------------------------------ messaging -- */
function send(ws, obj) {
  if (ws && ws.readyState === 1) {
    try { ws.send(JSON.stringify(obj)); } catch { /* socket died mid-write */ }
  }
}

function toHosts(room, obj) {
  for (const ws of room.hosts) send(ws, obj);
}

function toPlayers(room, obj) {
  for (const p of room.players.values()) send(p.ws, obj);
}

function toAll(room, obj) {
  toHosts(room, obj);
  toPlayers(room, obj);
}

/* -------------------------------------------------------------- shaping -- */
function playerPublic(room, p) {
  return {
    pid: p.pid,
    name: p.name,
    phone: p.phone ? '***' + p.phone.slice(-4) : '',
    score: p.score,
    connected: p.ws && p.ws.readyState === 1,
    rtt: Math.round(p.rtt || 0),
    synced: !!p.synced,
    locked: !!p.locked,
    penalised: p.penaltyUntil > now() || p.penaltyRound === room.round.n,
    penaltyUntil: p.penaltyUntil > now() ? p.penaltyUntil : 0,
    sound: p.sound ? p.sound.label : 'Classic',
    team: p.team || null,
    inH2H: inDuel(room, p),
  };
}

// A duel is player-vs-player in solo mode and team-vs-team in team mode, so
// membership for a player follows whichever id space the room is using.
function inDuel(room, p) {
  if (!room.h2h) return true;
  if (room.mode === 'teams') return !!p.team && room.h2h.includes(p.team);
  return room.h2h.includes(p.pid);
}

function teamPublic(room, t) {
  const members = [...room.players.values()].filter((p) => p.team === t.tid);
  return {
    tid: t.tid,
    name: t.name,
    colour: t.colour,
    score: t.score,
    size: members.length,
    online: members.filter((p) => p.ws && p.ws.readyState === 1).length,
    members: members.map((p) => p.name),
    inH2H: !room.h2h || room.h2h.includes(t.tid),
  };
}

// In the hot path the host only needs a label. Custom clip bytes are shipped
// once, separately, and cached there by player id.
function soundMeta(s) {
  if (!s) return null;
  return { kind: s.kind, id: s.id || null, label: s.label || null };
}

function roster(room) {
  const list = [...room.players.values()]
    .sort((a, b) => b.score - a.score || a.joinedAt - b.joinedAt)
    .map((p) => playerPublic(room, p));
  const teams = [...room.teams.values()]
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .map((t) => teamPublic(room, t));
  return { t: 'roster', players: list, teams, mode: room.mode, h2h: room.h2h };
}

function roundState(room) {
  const r = room.round;
  return {
    t: 'round',
    n: r.n,
    state: r.state,
    openAt: r.openAt,
    closeAt: r.closeAt,
    manualLock: room.manualLock,
    mode: room.mode,
    h2h: room.h2h,
    endedReason: r.endedReason,
    serverNow: now(),
  };
}

function buzzList(room) {
  const r = room.round;
  const sorted = [...r.buzzes].sort((a, b) => a.at - b.at);
  const first = sorted.length ? sorted[0].at : 0;
  return sorted.map((b, i) => {
    const p = room.players.get(b.pid);
    return {
      rank: i + 1,
      pid: b.pid,
      name: p ? p.name : b.name,
      at: b.at,
      reaction: Math.max(0, Math.round((b.at - r.openAt) * 10) / 10),
      delta: Math.round((b.at - first) * 10) / 10,
      rtt: Math.round(b.rtt || 0),
      corrected: !!b.corrected,
      sound: soundMeta(b.sound),
      team: b.team || null,
      teamName: b.team && room.teams.has(b.team) ? room.teams.get(b.team).name : null,
      colour: b.team && room.teams.has(b.team) ? room.teams.get(b.team).colour : null,
    };
  });
}

function pushRoom(room) {
  const r = roster(room);
  toAll(room, roundState(room));
  toHosts(room, r);
  toPlayers(room, { t: 'teams', teams: r.teams, mode: room.mode, selfJoin: room.settings.teamSelfJoin });
  toAll(room, { t: 'buzzes', list: buzzList(room), state: room.round.state });
}

/* ----------------------------------------------------------- round flow -- */
function armRound(room) {
  const r = room.round;
  clearRoundTimers(r);
  room.round = newRound(r.n + 1);
  const nr = room.round;
  room.manualLock = false;

  // Clear per-round penalties and buzz locks, keep scores.
  for (const p of room.players.values()) {
    if (p.penaltyRound !== undefined && p.penaltyRound < nr.n) p.penaltyRound = -1;
  }

  const lead = Math.max(0, Math.min(5000, room.settings.armDelayMs));
  nr.state = lead > 0 ? 'countdown' : 'open';
  nr.openAt = now() + lead;
  nr.closeAt = room.settings.questionSec > 0
    ? nr.openAt + room.settings.questionSec * 1000
    : 0;

  if (lead > 0) {
    nr.openTimer = setTimeout(() => {
      if (room.round !== nr || nr.state !== 'countdown') return;
      nr.state = 'open';
      toAll(room, roundState(room));
    }, lead);
  }

  if (nr.closeAt) {
    nr.closeTimer = setTimeout(() => {
      if (room.round !== nr) return;
      if (nr.state === 'open') endRound(room, 'timeout');
    }, nr.closeAt - now());
  }

  pushRoom(room);
}

function endRound(room, reason) {
  const r = room.round;
  clearRoundTimers(r);
  r.state = 'locked';
  r.endedReason = reason || 'locked';
  pushRoom(room);
}

function resolveRound(room, roundRef) {
  const r = room.round;
  if (r !== roundRef || r.state !== 'resolving') return;
  clearRoundTimers(r);

  // Flag anyone whose packet arrived out of order — the host sees that the
  // ranking was corrected rather than first-packet-wins.
  const byArrival = [...r.buzzes].sort((a, b) => a.recv - b.recv);
  const byPress = [...r.buzzes].sort((a, b) => a.at - b.at);
  if (byArrival.length > 1 && byArrival[0].pid !== byPress[0].pid) {
    byPress[0].corrected = true;
  }

  r.state = room.settings.reopenAfterResolve ? 'open' : 'locked';
  r.endedReason = r.state === 'locked' ? 'buzzed' : null;
  pushRoom(room);
}

/* ---------------------------------------------------------------- buzzes -- */
function canBuzz(room, p) {
  const r = room.round;
  if (room.manualLock) return 'locked';
  if (p.locked) return 'player-locked';
  if (!inDuel(room, p)) return 'spectating';
  if (room.mode === 'teams' && !p.team) return 'no-team';
  if (p.penaltyRound === r.n) return 'penalty';
  if (p.penaltyUntil > now()) return 'penalty';
  if (r.buzzes.some((b) => b.pid === p.pid)) return 'already';
  // A team buzzes as one unit: the first member in takes the team's slot.
  if (room.mode === 'teams' && r.buzzes.some((b) => b.team && b.team === p.team)) return 'team-already';
  if (r.state === 'idle') return 'not-armed';
  if (r.state === 'locked') return 'closed';
  return null;
}

function applyEarlyPenalty(room, p) {
  const mode = room.settings.earlyPenalty;
  if (mode === 'round') {
    p.penaltyRound = room.round.n;
    return { mode, until: 0 };
  }
  if (mode === 'ms') {
    p.penaltyUntil = now() + Math.max(0, room.settings.earlyPenaltyMs);
    return { mode, until: p.penaltyUntil };
  }
  return { mode: 'none', until: 0 };
}

function handleBuzz(room, p, msg) {
  const r = room.round;
  const recv = now();

  // Clamp the client's claimed press time. It can never be in the future, and
  // it can never be earlier than the packet could physically have been sent.
  const halfTrip = Math.min(Math.max(Number(p.rtt) || 0, 0) / 2, 500);
  let at = Number(msg.at);
  if (!Number.isFinite(at)) at = recv;
  at = Math.min(at, recv);
  at = Math.max(at, recv - halfTrip - 60);

  // Pressed before the round opened => false start.
  const openAt = r.openAt || Infinity;
  if ((r.state === 'countdown' || r.state === 'idle') && at < openAt - 5) {
    const pen = applyEarlyPenalty(room, p);
    send(p.ws, {
      t: 'falsestart',
      round: r.n,
      penalty: pen.mode,
      until: pen.until,
      earlyBy: r.state === 'countdown' ? Math.round(openAt - at) : null,
    });
    toHosts(room, { t: 'event', kind: 'falsestart', pid: p.pid, name: p.name, penalty: pen.mode });
    toHosts(room, roster(room));
    return;
  }

  const why = canBuzz(room, p);
  if (why) { send(p.ws, { t: 'rejected', round: r.n, why }); return; }

  at = Math.max(at, r.openAt);

  const entry = {
    pid: p.pid,
    name: p.name,
    team: p.team || null,
    at,
    recv,
    rtt: p.rtt || 0,
    sound: p.sound || null,
  };
  r.buzzes.push(entry);

  // Instant provisional feedback so the host screen and speakers react now,
  // while the authoritative ranking settles after the collection window.
  if (r.buzzes.length === 1) {
    toHosts(room, {
      t: 'firstbuzz',
      pid: p.pid,
      name: p.name,
      team: p.team || null,
      teamName: p.team && room.teams.has(p.team) ? room.teams.get(p.team).name : null,
      sound: soundMeta(p.sound),
      reaction: Math.max(0, Math.round(at - r.openAt)),
    });
  }

  send(p.ws, { t: 'buzzed', round: r.n, at, provisional: r.buzzes.length });

  if (r.state === 'open') {
    r.state = 'resolving';
    clearTimeout(r.closeTimer); r.closeTimer = null;
    const win = Math.max(0, Math.min(2000, room.settings.resolveWindowMs));
    toAll(room, roundState(room));
    if (win === 0) resolveRound(room, r);
    else r.resolveTimer = setTimeout(() => resolveRound(room, r), win);
  }

  toHosts(room, { t: 'buzzes', list: buzzList(room), state: r.state, partial: true });
}

/* ----------------------------------------------------------- host actions -- */
function handleHostAction(room, ws, msg) {
  const s = room.settings;
  switch (msg.a) {
    case 'arm':
      armRound(room);
      break;

    case 'lock':
      room.manualLock = true;
      endRound(room, 'locked');
      break;

    case 'unlock':
      room.manualLock = false;
      if (room.round.state === 'locked') {
        room.round.state = 'open';
        room.round.endedReason = null;
        if (room.round.closeAt && room.round.closeAt > now()) {
          room.round.closeTimer = setTimeout(() => {
            if (room.round.state === 'open') endRound(room, 'timeout');
          }, room.round.closeAt - now());
        }
      }
      pushRoom(room);
      break;

    case 'reset': {
      clearRoundTimers(room.round);
      room.round = newRound(room.round.n);
      room.manualLock = false;
      for (const p of room.players.values()) { p.penaltyRound = -1; p.penaltyUntil = 0; }
      pushRoom(room);
      break;
    }

    case 'score': {
      const p = room.players.get(msg.pid);
      if (p) { p.score += Number(msg.delta) || 0; toHosts(room, roster(room)); send(p.ws, { t: 'you', score: p.score }); }
      break;
    }

    case 'clearScores':
      for (const p of room.players.values()) { p.score = 0; send(p.ws, { t: 'you', score: 0 }); }
      toHosts(room, roster(room));
      break;

    case 'playerLock': {
      const p = room.players.get(msg.pid);
      if (p) { p.locked = !!msg.on; pushRoom(room); }
      break;
    }

    case 'rename': {
      const p = room.players.get(msg.pid);
      const name = cleanName(msg.name);
      if (p && name) { p.name = name; pushRoom(room); send(p.ws, { t: 'you', name }); }
      break;
    }

    case 'kick': {
      const p = room.players.get(msg.pid);
      if (p) {
        send(p.ws, { t: 'kicked' });
        if (p.ws) try { p.ws.close(4001, 'removed'); } catch { /* already gone */ }
        room.players.delete(msg.pid);
        pushRoom(room);
      }
      break;
    }

    case 'h2h': {
      const pool = room.mode === 'teams' ? room.teams : room.players;
      const ids = Array.isArray(msg.pids) ? msg.pids.filter((x) => pool.has(x)).slice(0, 2) : [];
      room.h2h = ids.length === 2 ? ids : null;
      // Starting a duel clears the board so the two start level.
      clearRoundTimers(room.round);
      room.round = newRound(room.round.n);
      room.manualLock = false;
      for (const p of room.players.values()) { p.penaltyRound = -1; p.penaltyUntil = 0; }
      pushRoom(room);
      break;
    }

    case 'mode': {
      if (msg.mode === 'solo' || msg.mode === 'teams') {
        room.mode = msg.mode;
        room.h2h = null;
        if (room.mode === 'teams' && room.teams.size === 0) {
          createTeam(room, 'Team 1');
          createTeam(room, 'Team 2');
        }
        clearRoundTimers(room.round);
        room.round = newRound(room.round.n);
        room.manualLock = false;
        pushRoom(room);
      }
      break;
    }

    case 'teamCreate':
      if (room.teams.size < 12) createTeam(room, msg.name);
      pushRoom(room);
      break;

    case 'teamRename': {
      const t = room.teams.get(msg.tid);
      const name = cleanName(msg.name);
      if (t && name) { t.name = name; pushRoom(room); }
      break;
    }

    case 'teamDelete': {
      if (room.teams.delete(msg.tid)) {
        for (const p of room.players.values()) {
          if (p.team === msg.tid) { p.team = null; send(p.ws, { t: 'you', team: null, teamName: null }); }
        }
        if (room.h2h && room.h2h.includes(msg.tid)) room.h2h = null;
        pushRoom(room);
      }
      break;
    }

    case 'teamScore': {
      const t = room.teams.get(msg.tid);
      if (t) { t.score += Number(msg.delta) || 0; pushRoom(room); }
      break;
    }

    case 'assign': {
      const p = room.players.get(msg.pid);
      if (p) {
        p.team = room.teams.has(msg.tid) ? msg.tid : null;
        send(p.ws, { t: 'you', team: p.team, teamName: p.team ? room.teams.get(p.team).name : null });
        pushRoom(room);
      }
      break;
    }

    case 'autoTeams': {
      const count = Math.max(2, Math.min(12, Number(msg.count) || 2));
      room.teams.clear();
      for (let i = 0; i < count; i++) createTeam(room, 'Team ' + (i + 1));
      const tids = [...room.teams.keys()];
      const shuffled = [...room.players.values()].sort(() => Math.random() - 0.5);
      shuffled.forEach((p, i) => {
        p.team = tids[i % tids.length];
        send(p.ws, { t: 'you', team: p.team, teamName: room.teams.get(p.team).name });
      });
      room.h2h = null;
      room.mode = 'teams';
      pushRoom(room);
      break;
    }

    case 'settings': {
      const next = msg.settings || {};
      if (typeof next.teamSelfJoin === 'boolean') s.teamSelfJoin = next.teamSelfJoin;
      if (Number.isFinite(next.maxPlayers)) s.maxPlayers = Math.max(2, Math.min(200, next.maxPlayers));
      if (Number.isFinite(next.resolveWindowMs)) s.resolveWindowMs = Math.max(0, Math.min(2000, next.resolveWindowMs));
      if (Number.isFinite(next.armDelayMs)) s.armDelayMs = Math.max(0, Math.min(5000, next.armDelayMs));
      if (Number.isFinite(next.questionSec)) s.questionSec = Math.max(0, Math.min(600, next.questionSec));
      if (Number.isFinite(next.earlyPenaltyMs)) s.earlyPenaltyMs = Math.max(0, Math.min(30000, next.earlyPenaltyMs));
      if (typeof next.countdown === 'boolean') s.countdown = next.countdown;
      if (typeof next.reopenAfterResolve === 'boolean') s.reopenAfterResolve = next.reopenAfterResolve;
      if (['none', 'ms', 'round'].includes(next.earlyPenalty)) s.earlyPenalty = next.earlyPenalty;
      if (typeof next.hostSound === 'string') s.hostSound = next.hostSound.slice(0, 32);
      toAll(room, { t: 'settings', settings: s });
      pushRoom(room);
      break;
    }

    default:
      send(ws, { t: 'error', msg: 'unknown host action: ' + msg.a });
  }
}

/* ------------------------------------------------------------ http server -- */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function serveFile(res, filePath) {
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('Not found'); return; }
    res.writeHead(200, {
      'content-type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'cache-control': 'no-cache',
    });
    res.end(data);
  });
}

function handleRequest(req, res) {
  const url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  let pathname = decodeURIComponent(url.pathname);

  if (pathname === '/api/time') {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ now: now() }));
    return;
  }

  if (pathname === '/api/new-room') {
    let code = makeCode();
    while (rooms.has(code)) code = makeCode();
    createRoom(code);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ code }));
    return;
  }

  if (pathname === '/api/room-exists') {
    const code = String(url.searchParams.get('code') || '').toUpperCase();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ exists: rooms.has(code) }));
    return;
  }

  if (pathname === '/api/qr') {
    const target = url.searchParams.get('url') || '';
    if (!QRCode) { res.writeHead(501, { 'content-type': 'text/plain' }); res.end('qrcode not installed'); return; }
    QRCode.toString(target, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' })
      .then((svg) => { res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'no-cache' }); res.end(svg); })
      .catch(() => { res.writeHead(500, { 'content-type': 'text/plain' }); res.end('qr failed'); });
    return;
  }

  if (pathname === '/api/lan') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      addresses: lanAddresses(),
      port: PORT,
      https: tls.on,
      httpsPort: tls.on ? HTTPS_PORT : null,
      httpsTrusted: tls.on ? !!tls.trusted : false,
    }));
    return;
  }

  if (pathname === '/') pathname = '/index.html';
  if (pathname === '/host') pathname = '/host.html';
  if (pathname === '/play' || pathname === '/join') pathname = '/play.html';

  const filePath = path.join(PUBLIC_DIR, path.normalize(pathname).replace(/^(\.\.[/\\])+/, ''));
  if (!filePath.startsWith(PUBLIC_DIR)) { res.writeHead(403); res.end('Forbidden'); return; }
  serveFile(res, filePath);
}

const server = http.createServer(handleRequest);

/* One certificate, read once at boot. tls.secure is what the pages ask about. */
const tls = (() => {
  if (!HTTPS_ENABLED) return { on: false, reason: 'HTTPS=0' };
  const r = ensureCert(CERT_DIR, lanAddresses());
  if (!r || r.error) return { on: false, reason: (r && r.error) || 'no certificate' };
  return {
    on: true, key: r.key, cert: r.cert,
    method: r.method, trusted: r.trusted,
    caInstalled: r.caInstalled, caRoot: r.caRoot,
  };
})();

const secureServer = tls.on
  ? https.createServer({ key: tls.key, cert: tls.cert }, handleRequest)
  : null;

/* ------------------------------------------------------------- websocket -- */
/* noServer, so one set of room logic serves both listeners: a phone on https
 * and a laptop on http land in the same room with the same clock. */
const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 4 * 1024 * 1024 });

function acceptUpgrade(req, socket, head) {
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
}
server.on('upgrade', acceptUpgrade);
if (secureServer) secureServer.on('upgrade', acceptUpgrade);

wss.on('connection', (ws) => {
  ws.isAlive = true;
  let room = null;
  let player = null;
  let isHost = false;

  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (!msg || typeof msg.t !== 'string') return;

    // Clock sync is answered before anything else and never blocks on state.
    if (msg.t === 'sync') {
      send(ws, { t: 'sync', c: msg.c, s: now() });
      return;
    }

    if (msg.t === 'hello') {
      const code = String(msg.room || '').toUpperCase().slice(0, 8);
      room = rooms.get(code);
      if (!room) {
        if (msg.role === 'host' && code) room = createRoom(code);
        else { send(ws, { t: 'nosuchroom', room: code }); return; }
      }

      if (msg.role === 'host') {
        isHost = true;
        room.hosts.add(ws);
        send(ws, { t: 'welcome', role: 'host', room: room.code, settings: room.settings, serverNow: now() });
        pushRoom(room);
        // Catch a late-opening or reloaded host up on custom clips already chosen.
        for (const p of room.players.values()) {
          if (p.sound && p.sound.kind === 'custom') {
            send(ws, { t: 'playersound', pid: p.pid, mime: p.sound.mime, data: p.sound.data, label: p.sound.label });
          }
        }
        return;
      }

      const phone = normalisePhone(msg.phone);
      const name = cleanName(msg.name) || 'Player';
      if (!phone || phone.length < 4) { send(ws, { t: 'error', msg: 'A phone number of at least 4 digits is needed.' }); return; }
      const pid = phone;

      const existing = room.players.get(pid);
      if (!existing && room.players.size >= room.settings.maxPlayers) {
        send(ws, { t: 'error', msg: 'This room is full (' + room.settings.maxPlayers + ' phones).' });
        return;
      }
      if (existing) {
        // Same phone rejoining: keep score, team and socket slot.
        if (existing.ws && existing.ws !== ws && existing.ws.readyState === 1) {
          send(existing.ws, { t: 'replaced' });
          try { existing.ws.close(4002, 'replaced'); } catch { /* already gone */ }
        }
        existing.ws = ws;
        existing.name = cleanName(msg.name) || existing.name;
        existing.lastSeen = now();
        player = existing;
      } else {
        player = {
          pid, phone, name,
          score: 0,
          ws,
          rtt: 0,
          synced: false,
          locked: false,
          penaltyUntil: 0,
          penaltyRound: -1,
          sound: null,
          team: null,
          joinedAt: now(),
          lastSeen: now(),
        };
        room.players.set(pid, player);
      }

      send(ws, {
        t: 'welcome',
        role: 'player',
        room: room.code,
        pid,
        you: {
          pid,
          name: player.name,
          score: player.score,
          team: player.team || null,
          teamName: player.team && room.teams.has(player.team) ? room.teams.get(player.team).name : null,
        },
        mode: room.mode,
        teams: [...room.teams.values()].map((t) => teamPublic(room, t)),
        selfJoin: room.settings.teamSelfJoin,
        settings: room.settings,
        serverNow: now(),
      });
      toAll(room, roundState(room));
      toHosts(room, roster(room));
      send(ws, { t: 'buzzes', list: buzzList(room), state: room.round.state });
      return;
    }

    if (!room) return;

    if (isHost) {
      if (msg.t === 'host') handleHostAction(room, ws, msg);
      return;
    }

    if (!player) return;
    player.lastSeen = now();

    switch (msg.t) {
      case 'buzz':
        handleBuzz(room, player, msg);
        break;

      case 'clock':
        // Client reporting its own measured round-trip and sync confidence.
        if (Number.isFinite(msg.rtt)) player.rtt = Math.max(0, Math.min(5000, msg.rtt));
        player.synced = !!msg.synced;
        toHosts(room, roster(room));
        break;

      case 'team': {
        if (!room.settings.teamSelfJoin) { send(ws, { t: 'error', msg: 'The host assigns teams in this room.' }); break; }
        if (room.teams.has(msg.tid)) {
          player.team = msg.tid;
          send(ws, { t: 'you', team: player.team, teamName: room.teams.get(player.team).name });
          pushRoom(room);
        }
        break;
      }

      case 'rename': {
        const name = cleanName(msg.name);
        if (name) { player.name = name; send(ws, { t: 'you', name }); toHosts(room, roster(room)); }
        break;
      }

      case 'sound': {
        // Default sounds are synthesised identically on the host, so only a
        // label travels. Custom uploads carry their bytes once, capped.
        if (msg.kind === 'default') {
          player.sound = { kind: 'default', id: String(msg.id || 'classic').slice(0, 24), label: String(msg.label || msg.id || 'Classic').slice(0, 24) };
        } else if (msg.kind === 'custom' && typeof msg.data === 'string' && msg.data.length < 2_800_000) {
          player.sound = { kind: 'custom', mime: String(msg.mime || 'audio/mpeg').slice(0, 40), data: msg.data, label: cleanName(msg.label) || 'Custom' };
        } else if (msg.kind === 'none') {
          player.sound = null;
        }
        // Ship the bytes to the host once, now, rather than on every buzz.
        if (player.sound && player.sound.kind === 'custom') {
          toHosts(room, { t: 'playersound', pid: player.pid, mime: player.sound.mime, data: player.sound.data, label: player.sound.label });
        } else {
          toHosts(room, { t: 'playersound', pid: player.pid, data: null });
        }
        toHosts(room, roster(room));
        break;
      }

      default:
        break;
    }
  });

  ws.on('close', () => {
    if (!room) return;
    if (isHost) { room.hosts.delete(ws); return; }
    if (player && player.ws === ws) {
      player.ws = null;
      toHosts(room, roster(room));
    }
  });

  ws.on('error', () => { /* close handler does the cleanup */ });
});

// Drop sockets that stop answering, so the roster's dots mean something.
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) { try { ws.terminate(); } catch { /* gone */ } continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch { /* gone */ }
  }
}, 15000);

// Reap rooms that have been empty for an hour.
const reaper = setInterval(() => {
  const cutoff = now() - 60 * 60 * 1000;
  for (const [code, room] of rooms) {
    const live = room.hosts.size > 0 || [...room.players.values()].some((p) => p.ws && p.ws.readyState === 1);
    if (!live && room.createdAt < cutoff) rooms.delete(code);
  }
}, 10 * 60 * 1000);

server.on('close', () => { clearInterval(heartbeat); clearInterval(reaper); });

server.listen(PORT, () => {
  const addrs = lanAddresses();
  const line = (s) => console.log('  ' + s);
  console.log('\n  buzzer-live is up\n');
  line('Host console:  http://localhost:' + PORT + '/host');
  for (const a of addrs) line('Phones join:   http://' + a + ':' + PORT + '/');
  if (!addrs.length) line('No LAN address found — phones will need a tunnel or a deployed copy.');

  if (tls.on) {
    console.log('');
    line('Secure (needed to record a buzzer on a phone):');
    for (const a of addrs) line('               https://' + a + ':' + HTTPS_PORT + '/');
    line('               certificate: ' + tls.method + (tls.trusted ? ' (trusted here)' : ''));
    if (tls.caInstalled === false) {
      // mkcert made the certificate but its CA is not in the trust store yet.
      line('');
      line('               mkcert\'s CA is not trusted yet. One command, needs your password:');
      line('                 mkcert -install');
      if (tls.caRoot) line('               For phones, install: ' + tls.caRoot + '/rootCA.pem');
    } else if (!tls.trusted) {
      line('               Browsers warn once per device; tap through to continue.');
      if (tls.method.startsWith('TLS_CERT')) {
        line('               Nothing trusts the certificate you supplied.');
      } else {
        line('               To remove the warning: brew install mkcert && mkcert -install,');
        line('               then delete .certs/ and restart.');
      }
    } else if (tls.caRoot) {
      line('               For phones, install: ' + tls.caRoot + '/rootCA.pem');
    }
  } else {
    console.log('');
    line('No https (' + tls.reason + ') — phones cannot record a buzzer sound.');
  }

  console.log('\n  Keep phones and this computer on the same Wi-Fi. Ctrl+C to stop.\n');
});

if (secureServer) {
  secureServer.on('error', (e) => {
    console.error('  https failed to start: ' + e.message + ' (http is unaffected)');
  });
  secureServer.listen(HTTPS_PORT);
  secureServer.on('close', () => { clearInterval(heartbeat); clearInterval(reaper); });
}
