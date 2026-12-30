/* play.js — the phone buzzer.
 *
 * The one rule in here: nothing slow happens between the thumb landing and the
 * timestamp being taken. performance.now() is the first statement of the press
 * handler, before any state checks, sound, or network work. Everything the
 * player sees and hears fires locally off that press; the server's verdict
 * arrives a few hundred milliseconds later and only ever refines the ranking.
 */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const el = {
    joinScreen: $('joinScreen'), playScreen: $('playScreen'),
    joinCode: $('joinCode'), roomPick: $('roomPick'), roomCode: $('roomCode'),
    name: $('name'), phone: $('phone'), joinBtn: $('joinBtn'),
    meName: $('meName'), meSub: $('meSub'), meScore: $('meScore'), liveDot: $('liveDot'),
    teamBadge: $('teamBadge'),
    buzzer: $('buzzer'), verdictBig: $('verdictBig'), verdictSmall: $('verdictSmall'),
    clockInfo: $('clockInfo'), soundInfo: $('soundInfo'),
    settingsSheet: $('settingsSheet'), openSettings: $('openSettings'), closeSettings: $('closeSettings'),
    editName: $('editName'), saveName: $('saveName'),
    teamSection: $('teamSection'), teamGrid: $('teamGrid'),
    soundList: $('soundList'), customFile: $('customFile'), customRow: $('customRow'),
    customLabel: $('customLabel'), testCustom: $('testCustom'), dropCustom: $('dropCustom'),
    recWrap: $('recWrap'), recBtn: $('recBtn'), recStatus: $('recStatus'), recHint: $('recHint'),
    shareSound: $('shareSound'), vibrateOn: $('vibrateOn'), leaveBtn: $('leaveBtn'),
    toast: $('toast'),
  };

  const LS = {
    get: (k, d) => { try { const v = localStorage.getItem('bz.' + k); return v === null ? d : v; } catch { return d; } },
    set: (k, v) => { try { localStorage.setItem('bz.' + k, v); } catch { /* private mode */ } },
  };

  let room = (new URLSearchParams(location.search).get('r') || LS.get('room', '') || '').toUpperCase();
  let me = { pid: null, name: '', score: 0, team: null, teamName: null };
  let round = { n: 0, state: 'idle', openAt: 0, closeAt: 0, manualLock: false };
  let mode = 'solo';
  let teams = [];
  let selfJoin = true;
  let h2h = null;
  let myBuzz = null;        // { round, at, rank, reaction, delta }
  let teamResult = null;    // team mode: how my team placed, even if I never pressed
  let falseStart = null;    // { round, penalty, until }
  let joined = false;
  let sound = null;         // { kind, id, label }

  /* ------------------------------------------------------------- toast -- */
  let toastTimer = null;
  function say(msg, bad) {
    el.toast.textContent = msg;
    el.toast.className = 'show' + (bad ? ' bad' : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.toast.className = ''; }, 2800);
  }

  /* -------------------------------------------------------- join screen -- */
  el.name.value = LS.get('name', '');
  el.phone.value = LS.get('phone', '');
  el.roomCode.value = room;
  el.joinCode.textContent = room || '—';
  if (room) el.roomPick.classList.add('hide');

  el.roomCode.addEventListener('input', () => {
    el.roomCode.value = el.roomCode.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
    room = el.roomCode.value;
    el.joinCode.textContent = room || '—';
  });
  el.name.addEventListener('keydown', (e) => { if (e.key === 'Enter') el.phone.focus(); });
  el.phone.addEventListener('keydown', (e) => { if (e.key === 'Enter') doJoin(); });
  el.joinBtn.addEventListener('click', doJoin);

  async function doJoin() {
    const name = el.name.value.trim();
    const phone = el.phone.value.trim();
    room = (room || el.roomCode.value || '').toUpperCase();
    if (!room) { say('Enter the room code from the host screen.', true); return; }
    if (!name) { say('Enter a name so the host knows who buzzed.', true); el.name.focus(); return; }
    if (phone.replace(/[^0-9]/g, '').length < 4) { say('Enter a phone number (at least 4 digits).', true); el.phone.focus(); return; }

    LS.set('name', name); LS.set('phone', phone); LS.set('room', room);

    // This click is the user gesture that lets iOS make noise later.
    el.joinBtn.disabled = true;
    el.joinBtn.textContent = 'Starting sound…';
    await BZ.Sound.unlock();
    await restoreSound();
    el.joinBtn.textContent = 'Connecting…';

    BZ.Net.connect(BZ.wsUrl(), { t: 'hello', role: 'player', room, name, phone });
  }

  /* ---------------------------------------------------------- the press -- */
  function onPress(ev) {
    const localTs = performance.now();   // keep this first
    if (ev) { ev.preventDefault(); ev.stopPropagation(); }
    if (!joined) return;

    const st = round.state;
    const blocked = st === 'locked'
      || (h2h && !inDuel())
      || (mode === 'teams' && !me.team)
      || (myBuzz && myBuzz.round === round.n)
      || (falseStart && falseStart.round === round.n && falseStart.penalty === 'round')
      || (falseStart && falseStart.until > BZ.Net.serverNow());
    if (blocked) return;

    const at = BZ.Net.toServer(localTs);
    const early = (st === 'idle' || st === 'countdown') && at < round.openAt - 5;

    // Local feedback, before the packet leaves.
    BZ.Sound.play(sound, 1);
    if (el.vibrateOn.checked && navigator.vibrate) { try { navigator.vibrate(early ? [20, 40, 20] : 55); } catch { /* unsupported */ } }
    el.buzzer.classList.add('pressed');
    setTimeout(() => el.buzzer.classList.remove('pressed'), 110);

    if (!early) {
      myBuzz = { round: round.n, at, rank: null, reaction: Math.max(0, at - round.openAt) };
      paint();
    } else {
      el.verdictBig.textContent = 'TOO EARLY';
      el.verdictBig.style.color = 'var(--warn)';
    }

    BZ.Net.send({ t: 'buzz', round: round.n, at });
  }

  el.buzzer.addEventListener('pointerdown', onPress);
  el.buzzer.addEventListener('contextmenu', (e) => e.preventDefault());
  // Laptop players get the space bar.
  window.addEventListener('keydown', (e) => {
    if (!joined || el.settingsSheet.classList.contains('hide') === false) return;
    if (e.code === 'Space' || e.key === ' ') { if (!e.repeat) onPress(e); }
  });

  function inDuel() {
    if (!h2h) return true;
    if (mode === 'teams') return !!me.team && h2h.includes(me.team);
    return h2h.includes(me.pid);
  }

  /* ----------------------------------------------------------- painting -- */
  function buzzerState() {
    if (!joined) return 'idle';
    if (falseStart && falseStart.round === round.n && falseStart.penalty === 'round') return 'penalty';
    if (falseStart && falseStart.until > BZ.Net.serverNow()) return 'penalty';
    if (h2h && !inDuel()) return 'spectating';
    if (mode === 'teams' && !me.team) return 'spectating';
    if (myBuzz && myBuzz.round === round.n) return 'buzzed';
    if (round.state === 'open' || round.state === 'resolving') return 'open';
    if (round.state === 'countdown') return 'countdown';
    if (round.state === 'locked') return 'locked';
    return 'idle';
  }

  function paint() {
    const st = buzzerState();
    el.buzzer.dataset.state = st;
    el.buzzer.disabled = (st === 'locked' || st === 'spectating');

    let label = 'WAIT';
    let small = '';
    let big = '';

    switch (st) {
      case 'open':
        label = 'BUZZ';
        small = round.closeAt ? '' : 'Go!';
        break;
      case 'countdown':
        label = '…';
        small = 'Get ready — buzzing now costs you.';
        break;
      case 'buzzed': {
        const rank = myBuzz.rank;
        const teammate = myBuzz.by;
        label = teammate ? 'TEAM IN' : (rank === 1 ? 'FIRST' : rank ? '#' + rank : 'IN!');
        if (rank === 1) {
          big = teammate ? 'Your team was first' : 'You were first';
          el.verdictBig.style.color = 'var(--go)';
        } else if (rank) {
          big = '#' + rank;
          el.verdictBig.style.color = 'var(--ink)';
        }
        small = myBuzz.reaction != null
          ? Math.round(myBuzz.reaction) + ' ms reaction'
            + (myBuzz.delta ? ' · ' + Math.round(myBuzz.delta) + ' ms behind' : '')
          : 'Buzzed — waiting on the host.';
        if (teammate) small = teammate + ' got there first · ' + small;
        break;
      }
      case 'penalty': {
        label = 'PENALTY';
        const left = falseStart && falseStart.until ? Math.max(0, falseStart.until - BZ.Net.serverNow()) : 0;
        small = left > 0
          ? 'Too early. Locked out for ' + (left / 1000).toFixed(1) + 's.'
          : 'Too early. Out for this question.';
        el.verdictBig.style.color = 'var(--warn)';
        big = 'TOO EARLY';
        break;
      }
      case 'spectating':
        label = 'WATCHING';
        small = mode === 'teams' && !me.team
          ? 'Pick a team in settings to join in.'
          : 'Head-to-head in progress — you sit this one out.';
        break;
      case 'locked':
        label = 'LOCKED';
        small = round.endedReason === 'timeout' ? "Time's up." : 'Buzzers closed.';
        if (teamResult && teamResult.round === round.n) {
          label = teamResult.rank === 1 ? 'TEAM IN' : '#' + teamResult.rank;
          big = teamResult.rank === 1 ? 'Your team was first' : 'Team placed #' + teamResult.rank;
          el.verdictBig.style.color = teamResult.rank === 1 ? 'var(--go)' : 'var(--ink)';
          small = teamResult.name + ' buzzed · ' + Math.round(teamResult.reaction) + ' ms'
            + (teamResult.delta ? ' · ' + Math.round(teamResult.delta) + ' ms behind' : '');
        }
        break;
      default:
        label = 'WAIT';
        small = 'Waiting for the host to arm the buzzer.';
    }

    el.buzzer.textContent = label;
    if (!big) el.verdictBig.textContent = '';
    else el.verdictBig.textContent = big;
    el.verdictSmall.textContent = small;

    el.meName.textContent = me.name || '—';
    el.meScore.textContent = me.score;

    if (mode === 'teams' && me.team) {
      const t = teams.find((x) => x.tid === me.team);
      el.teamBadge.classList.remove('hide');
      el.teamBadge.textContent = t ? t.name + ' · ' + t.score : me.teamName || 'Team';
      if (t) el.teamBadge.style.borderColor = t.colour;
    } else {
      el.teamBadge.classList.add('hide');
    }
  }

  /* The clock-driven bits: countdown digits and the question timer. */
  function tick() {
    if (joined) {
      const nowS = BZ.Net.serverNow();

      if (round.state === 'countdown' && !(myBuzz && myBuzz.round === round.n)) {
        const left = round.openAt - nowS;
        const st = buzzerState();
        if (st === 'countdown') {
          el.buzzer.textContent = left > 3200 ? 'READY' : String(Math.max(1, Math.ceil(left / 1000)));
        }
      }

      if (round.closeAt && (round.state === 'open' || round.state === 'resolving')) {
        const left = Math.max(0, round.closeAt - nowS);
        const cur = buzzerState();
        if (cur === 'open') el.verdictSmall.textContent = (left / 1000).toFixed(1) + 's left';
      }

      if (falseStart && falseStart.until && falseStart.until <= nowS) {
        falseStart = null;
        paint();
      } else if (buzzerState() === 'penalty' && falseStart && falseStart.until) {
        const left = Math.max(0, falseStart.until - nowS);
        el.verdictSmall.textContent = 'Too early. Locked out for ' + (left / 1000).toFixed(1) + 's.';
      }
    }
    requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);

  /* ------------------------------------------------------------- socket -- */
  BZ.Net.on('open', () => { el.liveDot.className = 'dot on'; });
  BZ.Net.on('close', () => {
    el.liveDot.className = 'dot off';
    el.meSub.textContent = 'reconnecting…';
  });

  BZ.Net.on('clock', (c) => {
    el.clockInfo.textContent = 'sync ' + (c.synced ? '±' + Math.max(1, Math.round(c.rtt / 2)) + 'ms' : 'measuring…')
      + ' · ping ' + Math.round(c.rtt) + 'ms';
    if (joined) el.meSub.textContent = c.synced ? 'ready' : 'syncing clock…';
  });

  BZ.Net.on('message', (m) => {
    switch (m.t) {
      case 'welcome':
        joined = true;
        me.pid = m.pid;
        me.name = m.you.name;
        me.score = m.you.score;
        me.team = m.you.team;
        me.teamName = m.you.teamName;
        mode = m.mode || 'solo';
        teams = m.teams || [];
        selfJoin = m.selfJoin !== false;
        el.joinScreen.classList.add('hide');
        el.playScreen.classList.remove('hide');
        el.editName.value = me.name;
        LS.set('room', m.room);
        pushSound();
        renderTeams();
        paint();
        break;

      case 'you':
        if (m.name !== undefined) { me.name = m.name; el.editName.value = m.name; }
        if (m.score !== undefined) me.score = m.score;
        if (m.team !== undefined) me.team = m.team;
        if (m.teamName !== undefined) me.teamName = m.teamName;
        renderTeams();
        paint();
        break;

      case 'round': {
        const fresh = m.n !== round.n;
        round = m;
        mode = m.mode || mode;
        h2h = m.h2h;
        if (fresh) { myBuzz = null; teamResult = null; falseStart = null; el.verdictBig.style.color = ''; }
        paint();
        break;
      }

      case 'teams':
        teams = m.teams || [];
        mode = m.mode || mode;
        selfJoin = m.selfJoin !== false;
        renderTeams();
        paint();
        break;

      case 'buzzes': {
        const list = m.list || [];
        // Teammates who never pressed still want to know how their team did.
        if (mode === 'teams' && me.team) {
          const t = list.find((b) => b.team === me.team);
          teamResult = t
            ? { round: round.n, rank: t.rank, name: t.name, reaction: t.reaction, delta: t.delta }
            : null;
        }
        if (!myBuzz) { paint(); break; }
        // In team mode the slot belongs to the team, so look it up by team and
        // note whether a teammate was the one who actually got there.
        const mine = (mode === 'teams' && me.team)
          ? list.find((b) => b.team === me.team)
          : list.find((b) => b.pid === me.pid);
        if (mine) {
          myBuzz.rank = mine.rank;
          myBuzz.reaction = mine.reaction;
          myBuzz.delta = mine.delta;
          myBuzz.by = mine.pid === me.pid ? null : mine.name;
        }
        paint();
        break;
      }

      case 'buzzed':
        if (myBuzz && myBuzz.round === m.round) myBuzz.at = m.at;
        break;

      case 'falsestart':
        falseStart = { round: m.round, penalty: m.penalty, until: m.until || 0 };
        if (m.penalty === 'none') {
          say('Too early — no penalty set.', true);
          falseStart = null;
        } else {
          say(m.earlyBy ? 'Too early by ' + m.earlyBy + 'ms' : 'Too early', true);
        }
        paint();
        break;

      case 'rejected': {
        const why = {
          locked: 'Buzzers are locked.',
          'player-locked': 'The host has locked you out.',
          spectating: 'Not your head-to-head.',
          'no-team': 'Pick a team first.',
          penalty: 'You are serving a penalty.',
          already: 'You already buzzed.',
          'team-already': 'A teammate already buzzed.',
          'not-armed': 'Not armed yet.',
          closed: 'Buzzers closed.',
        }[m.why] || 'Buzz not counted.';
        say(why, true);
        if (m.why === 'already' || m.why === 'team-already') { /* keep local state */ }
        else if (myBuzz && myBuzz.round === m.round) { myBuzz = null; paint(); }
        break;
      }

      case 'settings':
        break;

      case 'nosuchroom':
        say('Room ' + m.room + ' does not exist.', true);
        el.joinBtn.disabled = false;
        el.joinBtn.textContent = 'Join';
        break;

      case 'kicked':
        say('The host removed you from the room.', true);
        setTimeout(() => location.href = '/', 1400);
        break;

      case 'replaced':
        say('You joined from another device.', true);
        break;

      case 'error':
        say(m.msg || 'Something went wrong.', true);
        el.joinBtn.disabled = false;
        el.joinBtn.textContent = 'Join';
        break;

      default:
        break;
    }
  });

  /* ------------------------------------------------------------- sounds -- */
  function renderSounds() {
    el.soundList.innerHTML = '';
    const custom = BZ.Sound.getCustom();
    const opts = BZ.Sound.DEFAULTS.map((d) => ({ kind: 'default', id: d.id, label: d.label }));
    if (custom) opts.unshift({ kind: 'custom', id: 'custom', label: custom.label + ' (yours)' });

    for (const o of opts) {
      const b = document.createElement('button');
      b.className = 'sound-opt' + (sound && sound.kind === o.kind && (o.kind === 'custom' || sound.id === o.id) ? ' sel' : '');
      b.innerHTML = '<span class="ellipsis">' + escapeHtml(o.label) + '</span><span class="play">▶</span>';
      b.addEventListener('click', async () => {
        await BZ.Sound.unlock();
        sound = o.kind === 'custom'
          ? { kind: 'custom', label: o.label, buffer: BZ.Sound.getCustom() && BZ.Sound.getCustom().buffer }
          : { kind: 'default', id: o.id, label: o.label };
        LS.set('sound', JSON.stringify({ kind: o.kind, id: o.id }));
        BZ.Sound.play(sound, 1);
        pushSound();
        renderSounds();
        el.soundInfo.textContent = 'sound · ' + o.label;
      });
      el.soundList.appendChild(b);
    }
    el.soundInfo.textContent = 'sound · ' + (sound ? sound.label : 'Classic buzz');
  }

  async function restoreSound() {
    const custom = await BZ.Sound.loadCustom();
    if (custom) {
      el.customRow.style.display = 'flex';
      el.customLabel.textContent = custom.label;
    }
    let saved = null;
    try { saved = JSON.parse(LS.get('sound', 'null')); } catch { /* ignore */ }
    if (saved && saved.kind === 'custom' && custom) {
      sound = { kind: 'custom', label: custom.label, buffer: custom.buffer };
    } else if (saved && saved.kind === 'default') {
      const d = BZ.Sound.DEFAULTS.find((x) => x.id === saved.id);
      sound = { kind: 'default', id: saved.id, label: d ? d.label : 'Classic buzz' };
    } else {
      sound = { kind: 'default', id: 'classic', label: 'Classic buzz' };
    }
    renderSounds();
  }

  /* Tell the server what to play on the host screen. Default sounds are
   * synthesised there, so only custom clips actually travel. */
  function pushSound() {
    if (!sound) return;
    if (sound.kind === 'default') {
      BZ.Net.send({ t: 'sound', kind: 'default', id: sound.id, label: sound.label });
      return;
    }
    if (!el.shareSound.checked) {
      BZ.Net.send({ t: 'sound', kind: 'default', id: 'classic', label: 'Classic buzz' });
      return;
    }
    const b64 = BZ.Sound.customBase64();
    if (b64 && b64.length < 2_700_000) {
      BZ.Net.send({ t: 'sound', kind: 'custom', data: b64, mime: sound.mime || 'audio/mpeg', label: sound.label });
    } else {
      BZ.Net.send({ t: 'sound', kind: 'default', id: 'classic', label: 'Classic buzz' });
      if (b64) say('Your clip is too big to send to the host screen; it still plays on your phone.');
    }
  }

  /* Shared by the recorder and the file picker: a clip is a clip once stored. */
  function adoptCustom(c, played) {
    el.customRow.style.display = 'flex';
    el.customLabel.textContent = c.label;
    sound = { kind: 'custom', label: c.label, buffer: c.buffer, mime: c.mime };
    // An ephemeral recording leaves no pointer behind: there would be nothing
    // for it to point at next time the page loads.
    if (c.ephemeral) LS.set('sound', JSON.stringify({ kind: 'default', id: 'classic' }));
    else LS.set('sound', JSON.stringify({ kind: 'custom', id: 'custom' }));
    if (!played) BZ.Sound.play(sound, 1);
    pushSound();
    renderSounds();
  }

  el.customFile.addEventListener('change', async () => {
    const f = el.customFile.files && el.customFile.files[0];
    if (!f) return;
    try {
      await BZ.Sound.unlock();
      const c = await BZ.Sound.setCustom(f);
      adoptCustom(c);
      say('Saved to this phone.');
    } catch (e) {
      say(e.message || 'Could not load that file.', true);
    }
    el.customFile.value = '';
  });

  /* ------------------------------------------------------ record a clip -- */
  /* The mic needs a secure context. Phones reach the host over plain http on a
   * LAN address, where navigator.mediaDevices does not exist at all, so say so
   * plainly and leave the file picker as the way in. */
  let recording = false;

  async function recordingUnavailable() {
    el.recBtn.disabled = true;
    el.recStatus.textContent = 'Not available on this connection';

    if (window.isSecureContext) {
      el.recHint.textContent = 'This browser cannot reach a microphone. Load a file instead.';
      return;
    }

    /* Plain http, so there is no microphone to ask for. The server may be
     * serving the same rooms over https — if so, point at it rather than
     * leaving a dead button and no explanation. */
    el.recHint.textContent = 'Recording needs an https page; this one is plain http. Load a file instead.';
    try {
      const info = await (await fetch('/api/lan')).json();
      if (!info.https) return;
      const bare = location.hostname;
      const secure = 'https://' + bare + ':' + info.httpsPort + '/?r=' + encodeURIComponent(room);
      el.recHint.textContent = 'Recording needs a secure page. ';
      const a = document.createElement('a');
      a.href = secure;
      a.textContent = 'Reopen over https';
      el.recHint.appendChild(a);
      el.recHint.appendChild(document.createTextNode(
        info.httpsTrusted ? ' to record.' : ' to record — you will have to tap through a certificate warning once.'
      ));
    } catch { /* keep the plain message */ }
  }

  if (!BZ.Sound.canRecord()) recordingUnavailable();

  el.recBtn.addEventListener('click', async () => {
    if (recording) return;
    if (!BZ.Sound.canRecord()) { recordingUnavailable(); return; }

    recording = true;
    el.recBtn.disabled = true;
    el.recStatus.textContent = 'Starting…';

    try {
      // Called first, with nothing awaited before it: Safari grants the mic
      // only while the tap that asked for it is still the active gesture.
      const blob = await BZ.Sound.recordClip(BZ.Sound.RECORD_MS, (done, total) => {
        el.recStatus.textContent = 'Recording ' + (done / 1000).toFixed(1) + 's / ' + (total / 1000).toFixed(1) + 's';
      });

      el.recStatus.textContent = 'Saving…';
      const c = await BZ.Sound.setCustom(blob, {
        label: 'My recording',
        maxSeconds: BZ.Sound.RECORD_MS / 1000,
        slack: 0.5,
        persist: false,
      });

      adoptCustom(c, true);
      el.recStatus.textContent = 'Ready — ' + c.buffer.duration.toFixed(1) + 's, this session only';
      BZ.Sound.playBuffer(c.buffer, 1);
      say('Recorded. It stays on this phone until you close the tab.');
    } catch (e) {
      el.recStatus.textContent = 'Tap to try again';
      say(e.message || 'Could not record.', true);
    } finally {
      recording = false;
      el.recBtn.disabled = !BZ.Sound.canRecord();
    }
  });

  el.testCustom.addEventListener('click', async () => {
    await BZ.Sound.unlock();
    const c = BZ.Sound.getCustom();
    if (c && c.buffer) BZ.Sound.playBuffer(c.buffer, 1); else say('No custom sound loaded.', true);
  });

  el.dropCustom.addEventListener('click', async () => {
    await BZ.Sound.clearCustom();
    el.customRow.style.display = 'none';
    sound = { kind: 'default', id: 'classic', label: 'Classic buzz' };
    LS.set('sound', JSON.stringify({ kind: 'default', id: 'classic' }));
    pushSound();
    renderSounds();
    say('Removed.');
  });

  el.shareSound.addEventListener('change', pushSound);

  /* -------------------------------------------------------------- teams -- */
  function renderTeams() {
    if (mode !== 'teams' || !teams.length) { el.teamSection.classList.add('hide'); return; }
    el.teamSection.classList.remove('hide');
    el.teamGrid.innerHTML = '';
    for (const t of teams) {
      const b = document.createElement('button');
      b.className = 'team-opt';
      b.style.borderColor = me.team === t.tid ? t.colour : 'var(--line)';
      if (me.team === t.tid) b.style.background = 'rgba(255,255,255,0.06)';
      b.innerHTML = '<span style="color:' + t.colour + '">' + escapeHtml(t.name) + '</span>'
        + '<span class="cnt">' + t.size + ' player' + (t.size === 1 ? '' : 's') + ' · ' + t.score + ' pts</span>';
      b.addEventListener('click', () => {
        if (!selfJoin) { say('The host assigns teams in this room.', true); return; }
        BZ.Net.send({ t: 'team', tid: t.tid });
      });
      el.teamGrid.appendChild(b);
    }
  }

  /* ----------------------------------------------------------- settings -- */
  el.openSettings.addEventListener('click', () => {
    el.settingsSheet.classList.remove('hide');
    renderSounds();
    renderTeams();
  });
  el.closeSettings.addEventListener('click', () => el.settingsSheet.classList.add('hide'));
  el.settingsSheet.addEventListener('click', (e) => { if (e.target === el.settingsSheet) el.settingsSheet.classList.add('hide'); });

  el.saveName.addEventListener('click', () => {
    const n = el.editName.value.trim();
    if (!n) { say('Names cannot be empty.', true); return; }
    LS.set('name', n);
    BZ.Net.send({ t: 'rename', name: n });
    say('Name updated.');
  });

  el.leaveBtn.addEventListener('click', () => { BZ.Net.close(); location.href = '/'; });

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  // Keep the screen awake while the buzzer is open, where the browser allows it.
  let wakeLock = null;
  async function keepAwake() {
    try {
      if ('wakeLock' in navigator && !wakeLock) {
        wakeLock = await navigator.wakeLock.request('screen');
        wakeLock.addEventListener('release', () => { wakeLock = null; });
      }
    } catch { /* not granted; nothing to do */ }
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) keepAwake(); });
  el.joinBtn.addEventListener('click', keepAwake);

  if (!room) el.roomPick.classList.remove('hide');
})();
