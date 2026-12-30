/* host.js — the host console. */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const el = {
    connDot: $('connDot'), connText: $('connText'), modePill: $('modePill'),
    stateBanner: $('stateBanner'), timerText: $('timerText'), roundNum: $('roundNum'),
    armBtn: $('armBtn'), armLabel: $('armLabel'), lockBtn: $('lockBtn'), unlockBtn: $('unlockBtn'), resetBtn: $('resetBtn'),
    buzzList: $('buzzList'), orderNote: $('orderNote'),
    duelPill: $('duelPill'), duelStart: $('duelStart'), duelEnd: $('duelEnd'), duelHint: $('duelHint'),
    roomCode: $('roomCode'), joinUrl: $('joinUrl'), qr: $('qr'),
    copyUrl: $('copyUrl'), newRoom: $('newRoom'), lanNote: $('lanNote'),
    roster: $('roster'), playerCount: $('playerCount'), clearScores: $('clearScores'),
    teamMode: $('teamMode'), selfJoin: $('selfJoin'), addTeam: $('addTeam'),
    autoTeams: $('autoTeams'), autoCount: $('autoCount'), teamList: $('teamList'),
    setWindow: $('setWindow'), setLead: $('setLead'), setTimer: $('setTimer'),
    setPenalty: $('setPenalty'), setPenaltyMs: $('setPenaltyMs'), setReopen: $('setReopen'),
    setHostSound: $('setHostSound'), enableAudio: $('enableAudio'),
    fullscreenBtn: $('fullscreenBtn'), toast: $('toast'),
  };

  let room = (new URLSearchParams(location.search).get('r') || '').toUpperCase();
  let players = [];
  let teams = [];
  let mode = 'solo';
  let h2h = null;
  let round = { n: 0, state: 'idle', openAt: 0, closeAt: 0 };
  let settings = {};
  let selected = [];                      // pids (solo) or tids (teams) picked for a duel
  const customBuffers = new Map();        // pid -> AudioBuffer
  const pendingSounds = new Map();        // pid -> { data, mime } not yet decoded
  let lastFirstBuzzRound = -1;

  let toastTimer = null;
  function say(msg, bad) {
    el.toast.textContent = msg;
    el.toast.className = 'show' + (bad ? ' bad' : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.toast.className = ''; }, 2800);
  }

  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  /* ----------------------------------------------------------- bootstrap -- */
  (async function boot() {
    if (!room) {
      try {
        const r = await fetch('/api/new-room');
        room = (await r.json()).code;
        history.replaceState({}, '', '/host?r=' + room);
      } catch {
        say('Could not reach the server.', true);
        return;
      }
    }
    try { localStorage.setItem('bz.hostRoom', room); } catch { /* ignore */ }
    el.roomCode.textContent = room;
    await setupJoinLink();
    BZ.Net.connect(BZ.wsUrl(), { t: 'hello', role: 'host', room });
  })();

  async function setupJoinLink() {
    let host = location.host;
    const isLocal = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host);
    let lan = [];
    let info = {};
    try {
      const r = await fetch('/api/lan');
      info = await r.json();
      lan = info.addresses || [];
      if (isLocal && lan.length) host = lan[0] + ':' + info.port;
    } catch { /* keep location.host */ }

    /* Hand out the https link when there is one. It is the only origin where a
     * phone can reach its microphone, so it is the link that makes every
     * feature work; plain http stays available underneath for anyone who would
     * rather not meet the certificate warning. */
    const bare = host.replace(/:\d+$/, '');
    const httpUrl = 'http://' + bare + ':' + (info.port || location.port) + '/?r=' + room;
    const secureUrl = info.https ? 'https://' + bare + ':' + info.httpsPort + '/?r=' + room : null;
    const url = secureUrl || (location.protocol === 'https:' ? location.protocol + '//' + host + '/?r=' + room : httpUrl);

    el.joinUrl.textContent = url;
    el.joinUrl.dataset.url = url;

    if (isLocal && !lan.length) {
      el.lanNote.textContent = 'No network address found, so only this computer can reach the room. Connect to Wi-Fi and reload.';
    } else if (secureUrl && !info.httpsTrusted) {
      el.lanNote.textContent = 'First visit on each phone shows a certificate warning — tap through it. '
        + 'Recording a buzzer only works on this link. Without recording: ' + httpUrl;
    } else if (secureUrl) {
      el.lanNote.textContent = 'Phones must be on the same Wi-Fi as this computer. Plain link: ' + httpUrl;
    } else if (lan.length > 1) {
      el.lanNote.textContent = 'If phones cannot reach that address, try: ' + lan.slice(1).map((a) => a + ':' + location.port).join(', ');
    } else {
      el.lanNote.textContent = 'Phones must be on the same Wi-Fi as this computer.';
    }

    try {
      const svg = await (await fetch('/api/qr?url=' + encodeURIComponent(url))).text();
      if (svg.trim().startsWith('<')) el.qr.innerHTML = svg;
    } catch { el.qr.textContent = ''; }
  }

  el.copyUrl.addEventListener('click', async () => {
    const url = el.joinUrl.dataset.url || '';
    try { await navigator.clipboard.writeText(url); say('Link copied.'); }
    catch { say(url, false); }
  });

  el.newRoom.addEventListener('click', async () => {
    if (players.length && !confirm('Start a new room? Everyone currently joined will be left behind on the old code.')) return;
    try { localStorage.removeItem('bz.hostRoom'); } catch { /* ignore */ }
    location.href = '/host';
  });

  /* -------------------------------------------------------------- audio -- */
  async function enableAudio() {
    const ok = await BZ.Sound.unlock();
    el.enableAudio.textContent = ok ? 'On' : 'Blocked';
    el.enableAudio.disabled = ok;
    if (ok) { BZ.Sound.playDefault(settings.hostSound || 'classic', 0.5); flushPendingSounds(); }
    return ok;
  }
  el.enableAudio.addEventListener('click', enableAudio);
  // Any click on the console counts as the gesture browsers want.
  document.addEventListener('click', function once() {
    BZ.Sound.unlock().then((ok) => {
      if (ok) {
        el.enableAudio.textContent = 'On'; el.enableAudio.disabled = true;
        flushPendingSounds();
      }
    });
    document.removeEventListener('click', once);
  }, { once: false });

  function populateHostSounds() {
    if (el.setHostSound.options.length) return;
    for (const d of BZ.Sound.DEFAULTS) {
      const o = document.createElement('option');
      o.value = d.id; o.textContent = d.label;
      el.setHostSound.appendChild(o);
    }
  }

  /* Hold on to the raw clip as well as the decoded one. If a decode fails for
   * any reason, the bytes are still here to try again once audio is up, rather
   * than the clip being gone for the night. */
  function takeSound(pid, data, mime) {
    pendingSounds.set(pid, { data, mime });
    BZ.Sound.decodeBase64(data, mime).then((buf) => {
      if (buf) { customBuffers.set(pid, buf); pendingSounds.delete(pid); }
    });
  }

  function flushPendingSounds() {
    for (const [pid, s] of [...pendingSounds]) takeSound(pid, s.data, s.mime);
  }

  function playFor(msg) {
    // A player's own clip wins; otherwise their chosen default; otherwise ours.
    const buf = customBuffers.get(msg.pid);
    if (buf) { BZ.Sound.playBuffer(buf, 1); return; }
    if (msg.sound && msg.sound.kind === 'default' && msg.sound.id) { BZ.Sound.playDefault(msg.sound.id, 1); return; }
    BZ.Sound.playDefault(settings.hostSound || 'classic', 1);
  }

  /* ------------------------------------------------------------ controls -- */
  const act = (a, extra) => BZ.Net.send(Object.assign({ t: 'host', a }, extra || {}));

  el.armBtn.addEventListener('click', () => act('arm'));
  el.lockBtn.addEventListener('click', () => act('lock'));
  el.unlockBtn.addEventListener('click', () => act('unlock'));
  el.resetBtn.addEventListener('click', () => act('reset'));
  el.clearScores.addEventListener('click', () => {
    if (confirm('Reset every score to zero?')) act('clearScores');
  });

  el.duelStart.addEventListener('click', () => {
    if (selected.length !== 2) { say('Pick exactly two.', true); return; }
    act('h2h', { pids: selected.slice() });
  });
  el.duelEnd.addEventListener('click', () => { selected = []; act('h2h', { pids: [] }); });

  window.addEventListener('keydown', (e) => {
    const tag = (e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'select' || tag === 'textarea') return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    switch (e.code) {
      case 'Space': e.preventDefault(); act('arm'); break;
      case 'KeyL': act('lock'); break;
      case 'KeyU': act('unlock'); break;
      case 'KeyR': act('reset'); break;
      case 'Escape': if (h2h) { selected = []; act('h2h', { pids: [] }); } break;
      default: break;
    }
  });

  el.fullscreenBtn.addEventListener('click', () => {
    if (document.fullscreenElement) document.exitFullscreen();
    else document.documentElement.requestFullscreen().catch(() => {});
  });

  /* ---------------------------------------------------------------- tabs -- */
  document.querySelectorAll('.tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('on', t === tab));
      document.querySelectorAll('[data-panel]').forEach((p) => {
        p.classList.toggle('hide', p.dataset.panel !== tab.dataset.tab);
      });
    });
  });

  /* ------------------------------------------------------------- settings -- */
  function pushSettings() {
    act('settings', {
      settings: {
        resolveWindowMs: Number(el.setWindow.value),
        armDelayMs: Number(el.setLead.value),
        questionSec: Number(el.setTimer.value),
        earlyPenalty: el.setPenalty.value,
        earlyPenaltyMs: Number(el.setPenaltyMs.value),
        reopenAfterResolve: el.setReopen.checked,
        hostSound: el.setHostSound.value,
        teamSelfJoin: el.selfJoin.checked,
      },
    });
  }
  ['setWindow', 'setLead', 'setTimer', 'setPenalty', 'setPenaltyMs', 'setReopen', 'setHostSound', 'selfJoin']
    .forEach((k) => el[k].addEventListener('change', pushSettings));

  function fillSettings(s) {
    settings = s;
    populateHostSounds();
    el.setWindow.value = s.resolveWindowMs;
    el.setLead.value = s.armDelayMs;
    el.setTimer.value = s.questionSec;
    el.setPenalty.value = s.earlyPenalty;
    el.setPenaltyMs.value = s.earlyPenaltyMs;
    el.setReopen.checked = !!s.reopenAfterResolve;
    el.setHostSound.value = s.hostSound || 'classic';
    el.selfJoin.checked = s.teamSelfJoin !== false;
  }

  el.teamMode.addEventListener('change', () => act('mode', { mode: el.teamMode.checked ? 'teams' : 'solo' }));
  el.addTeam.addEventListener('click', () => act('teamCreate', { name: '' }));
  el.autoTeams.addEventListener('click', () => {
    const n = Math.max(2, Math.min(12, Number(el.autoCount.value) || 2));
    if (!players.length) { say('Nobody has joined yet.', true); return; }
    if (!confirm('Shuffle all ' + players.length + ' players into ' + n + ' teams?')) return;
    act('autoTeams', { count: n });
  });

  /* ------------------------------------------------------------ rendering -- */
  const STATE_TEXT = {
    idle: 'BUZZERS CLOSED',
    countdown: 'GET READY…',
    open: 'BUZZERS OPEN',
    resolving: 'COLLECTING…',
    locked: 'LOCKED',
  };

  function renderState() {
    const st = round.state;
    el.stateBanner.dataset.state = st;
    let text = STATE_TEXT[st] || st.toUpperCase();
    if (st === 'locked' && round.endedReason === 'timeout') text = "TIME'S UP";
    if (st === 'locked' && round.manualLock) text = 'LOCKED BY HOST';
    el.stateBanner.textContent = text;
    el.roundNum.textContent = round.n;
    el.armLabel.textContent = st === 'idle' ? 'Arm buzzers' : 'Next question';
    el.modePill.textContent = mode === 'teams' ? 'Teams' : 'Solo';

    const on = !!h2h;
    el.duelPill.textContent = on ? 'live' : 'off';
    el.duelPill.className = 'pill ' + (on ? 'on' : '');
    el.duelStart.disabled = selected.length !== 2;
    el.duelHint.textContent = mode === 'teams'
      ? 'Pick exactly two teams in the Teams tab, then start the duel.'
      : 'Pick exactly two players in the Players tab, then start the duel.';
    el.duelStart.textContent = selected.length === 2 ? 'Start duel' : 'Start duel (' + selected.length + '/2 picked)';
  }

  function renderTimer() {
    if (!round.closeAt || (round.state !== 'open' && round.state !== 'resolving' && round.state !== 'countdown')) {
      el.timerText.textContent = settings.questionSec ? settings.questionSec + 's' : '—';
      el.timerText.classList.remove('low');
      return;
    }
    const left = Math.max(0, round.closeAt - BZ.Net.serverNow());
    el.timerText.textContent = (left / 1000).toFixed(1);
    el.timerText.classList.toggle('low', left < 5000);
  }

  function renderBuzzes(list) {
    if (!list || !list.length) {
      el.buzzList.innerHTML = '<p class="faint" style="margin:0;font-size:0.9rem;">Nobody has buzzed yet.</p>';
      el.orderNote.textContent = '';
      return;
    }
    el.buzzList.innerHTML = '';
    for (const b of list) {
      const row = document.createElement('div');
      row.className = 'buzz-row' + (b.rank === 1 ? ' first' : '');
      if (b.colour) row.style.borderLeftColor = b.colour;
      const who = mode === 'teams' && b.teamName
        ? '<div class="nm">' + esc(b.teamName) + '</div><div class="tm">buzzed by ' + esc(b.name) + '</div>'
        : '<div class="nm">' + esc(b.name) + '</div>' + (b.sound ? '<div class="tm">' + esc(b.sound.label || '') + '</div>' : '');
      row.innerHTML =
        '<div class="rank">' + b.rank + '</div>' +
        '<div class="grow" style="min-width:0">' + who + '</div>' +
        '<div class="times">' +
          '<div>' + b.reaction.toFixed(0) + ' ms</div>' +
          (b.delta ? '<div class="d">+' + b.delta.toFixed(0) + ' ms</div>' : '<div class="faint">first</div>') +
        '</div>';
      el.buzzList.appendChild(row);
    }
    const corrected = list.find((b) => b.corrected);
    el.orderNote.textContent = corrected
      ? 'Order corrected: ' + corrected.name + "'s packet arrived late but the press was first."
      : (round.state === 'resolving' ? 'collecting…' : '');
  }

  function renderRoster() {
    el.playerCount.textContent = players.length;
    if (!players.length) {
      el.roster.innerHTML = '<p class="faint" style="margin:0;font-size:0.9rem;">Nobody has joined yet.</p>';
      return;
    }
    el.roster.innerHTML = '';
    for (const p of players) {
      const row = document.createElement('div');
      const picked = mode === 'solo' && selected.includes(p.pid);
      row.className = 'roster-row' + (picked ? ' sel' : '');
      const team = teams.find((t) => t.tid === p.team);

      const bits = [];
      if (p.rtt) bits.push(p.rtt + 'ms');
      if (!p.synced) bits.push('syncing');
      if (p.penalised) bits.push('penalty');
      if (p.locked) bits.push('locked out');
      if (!p.inH2H) bits.push('watching');

      row.innerHTML =
        '<span class="dot ' + (p.connected ? 'on' : 'off') + '"></span>' +
        (team ? '<span class="swatch" style="background:' + team.colour + '"></span>' : '') +
        '<div class="grow" style="min-width:0">' +
          '<div class="nm ellipsis">' + esc(p.name) + '</div>' +
          '<div class="tm faint" style="font-size:0.74rem">' + esc(bits.join(' · ') || p.sound) + '</div>' +
        '</div>' +
        '<span class="score">' + p.score + '</span>';

      const plus = mkBtn('+1', () => act('score', { pid: p.pid, delta: 1 }));
      const minus = mkBtn('−1', () => act('score', { pid: p.pid, delta: -1 }));
      const lock = mkBtn(p.locked ? '🔓' : '🔒', () => act('playerLock', { pid: p.pid, on: !p.locked }));
      const kick = mkBtn('✕', () => { if (confirm('Remove ' + p.name + '?')) act('kick', { pid: p.pid }); });
      [plus, minus, lock, kick].forEach((b) => row.appendChild(b));

      if (mode === 'teams') {
        const sel = document.createElement('select');
        sel.className = 'input';
        sel.style.cssText = 'width:auto;min-height:30px;padding:3px 6px;font-size:0.8rem';
        sel.innerHTML = '<option value="">—</option>' + teams.map((t) =>
          '<option value="' + t.tid + '"' + (t.tid === p.team ? ' selected' : '') + '>' + esc(t.name) + '</option>').join('');
        sel.addEventListener('change', () => act('assign', { pid: p.pid, tid: sel.value }));
        sel.addEventListener('click', (e) => e.stopPropagation());
        row.appendChild(sel);
      } else {
        row.addEventListener('click', () => toggleSelect(p.pid));
        row.style.cursor = 'pointer';
      }

      el.roster.appendChild(row);
    }
  }

  function mkBtn(label, fn) {
    const b = document.createElement('button');
    b.className = 'btn sm ghost';
    b.textContent = label;
    b.addEventListener('click', (e) => { e.stopPropagation(); fn(); });
    return b;
  }

  function renderTeamList() {
    el.teamMode.checked = mode === 'teams';
    if (!teams.length) {
      el.teamList.innerHTML = '<p class="faint" style="margin:0;font-size:0.9rem;">No teams yet.</p>';
      return;
    }
    el.teamList.innerHTML = '';
    for (const t of teams) {
      const card = document.createElement('div');
      const picked = mode === 'teams' && selected.includes(t.tid);
      card.className = 'team-card' + (picked ? ' sel' : '');
      card.style.borderLeftColor = t.colour;
      card.innerHTML =
        '<div class="grow" style="min-width:0">' +
          '<div style="font-weight:700;color:' + t.colour + '">' + esc(t.name) + '</div>' +
          '<div class="faint" style="font-size:0.76rem">' + t.online + '/' + t.size + ' online' +
            (t.members.length ? ' · ' + esc(t.members.slice(0, 4).join(', ')) + (t.members.length > 4 ? ' +' + (t.members.length - 4) : '') : '') +
          '</div>' +
        '</div>' +
        '<span class="tscore">' + t.score + '</span>';
      card.appendChild(mkBtn('+1', () => act('teamScore', { tid: t.tid, delta: 1 })));
      card.appendChild(mkBtn('−1', () => act('teamScore', { tid: t.tid, delta: -1 })));
      card.appendChild(mkBtn('✎', () => {
        const n = prompt('Team name', t.name);
        if (n) act('teamRename', { tid: t.tid, name: n });
      }));
      card.appendChild(mkBtn('✕', () => {
        if (confirm('Delete ' + t.name + '? Its players become unassigned.')) act('teamDelete', { tid: t.tid });
      }));
      if (mode === 'teams') {
        card.style.cursor = 'pointer';
        card.addEventListener('click', () => toggleSelect(t.tid));
      }
      el.teamList.appendChild(card);
    }
  }

  function toggleSelect(id) {
    const i = selected.indexOf(id);
    if (i >= 0) selected.splice(i, 1);
    else { if (selected.length >= 2) selected.shift(); selected.push(id); }
    renderRoster(); renderTeamList(); renderState();
  }

  function tick() { renderTimer(); requestAnimationFrame(tick); }
  requestAnimationFrame(tick);

  /* -------------------------------------------------------------- socket -- */
  BZ.Net.on('open', () => { el.connDot.className = 'dot on'; el.connText.textContent = 'live'; });
  BZ.Net.on('close', () => { el.connDot.className = 'dot off'; el.connText.textContent = 'reconnecting'; });

  BZ.Net.on('message', (m) => {
    switch (m.t) {
      case 'welcome':
        fillSettings(m.settings);
        el.roomCode.textContent = m.room;
        break;

      case 'roster':
        players = m.players || [];
        teams = m.teams || [];
        mode = m.mode || mode;
        h2h = m.h2h;
        // Drop selections that no longer exist.
        selected = selected.filter((id) => (mode === 'teams' ? teams.some((t) => t.tid === id) : players.some((p) => p.pid === id)));
        renderRoster(); renderTeamList(); renderState();
        break;

      case 'round':
        round = m;
        mode = m.mode || mode;
        h2h = m.h2h;
        renderState(); renderTimer();
        break;

      case 'buzzes':
        renderBuzzes(m.list);
        renderState();
        break;

      case 'firstbuzz':
        if (round.n !== lastFirstBuzzRound) {
          lastFirstBuzzRound = round.n;
          playFor(m);
        }
        break;

      case 'playersound':
        if (!m.data) { customBuffers.delete(m.pid); pendingSounds.delete(m.pid); break; }
        takeSound(m.pid, m.data, m.mime);
        break;

      case 'event':
        if (m.kind === 'falsestart') {
          say(m.name + ' buzzed early' + (m.penalty === 'none' ? '' : ' — penalised'), true);
          BZ.Sound.playDefault('boing', 0.6);
        }
        break;

      case 'settings':
        fillSettings(m.settings);
        break;

      case 'error':
        say(m.msg || 'Error', true);
        break;

      default:
        break;
    }
  });
})();
