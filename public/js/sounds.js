/* sounds.js — buzzer sounds.
 *
 * Defaults are synthesised, not shipped as files: nothing to download, nothing
 * to decode at the worst possible moment, and the host can render byte-identical
 * copies locally so a player's chosen default needs no network transfer at all.
 * Everything is pre-rendered into AudioBuffers at unlock, so pressing the buzzer
 * is a createBufferSource + start(), which is microseconds, not milliseconds.
 *
 * Custom sounds live on the player's own device in IndexedDB and are decoded
 * once on load.
 */
window.BZ = window.BZ || {};

BZ.Sound = (function () {
  const DEFAULTS = [
    { id: 'classic', label: 'Classic buzz' },
    { id: 'ding',    label: 'Ding' },
    { id: 'honk',    label: 'Honk' },
    { id: 'boing',   label: 'Boing' },
    { id: 'airhorn', label: 'Air horn' },
    { id: 'beep',    label: 'Beep' },
    { id: 'zap',     label: 'Zap' },
    { id: 'siren',   label: 'Siren' },
  ];

  let ctx = null;
  let master = null;
  const buffers = new Map();   // id -> AudioBuffer
  let custom = null;           // { buffer, label, mime, bytes }
  let ready = false;

  function unlocked() { return !!ctx && ctx.state === 'running'; }

  /* Must be called from inside a real user gesture (a tap), or iOS stays mute. */
  async function unlock() {
    if (!ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return false;
      ctx = new AC({ latencyHint: 'interactive' });
      master = ctx.createGain();
      master.gain.value = 1;
      master.connect(ctx.destination);
    }
    if (ctx.state === 'suspended') { try { await ctx.resume(); } catch { /* blocked */ } }
    // A zero-length blip tied to the gesture convinces stubborn iOS builds.
    try {
      const s = ctx.createBufferSource();
      s.buffer = ctx.createBuffer(1, 1, ctx.sampleRate);
      s.connect(master); s.start(0);
    } catch { /* fine */ }
    if (!ready) { await renderAll(); ready = true; }
    return unlocked();
  }

  /* ------------------------------------------------------------ synthesis -- */
  function render(seconds, draw) {
    const rate = (ctx && ctx.sampleRate) || 44100;
    const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    const off = new OAC(1, Math.ceil(rate * seconds), rate);
    const out = off.createGain();
    out.gain.value = 0.9;
    out.connect(off.destination);
    draw(off, out);
    return off.startRendering();
  }

  function osc(c, dest, type, freq, t0, t1, peak, curve) {
    const o = c.createOscillator();
    const g = c.createGain();
    o.type = type;
    if (Array.isArray(freq)) {
      o.frequency.setValueAtTime(freq[0], t0);
      if (curve === 'exp') o.frequency.exponentialRampToValueAtTime(Math.max(1, freq[1]), t1);
      else o.frequency.linearRampToValueAtTime(freq[1], t1);
    } else {
      o.frequency.setValueAtTime(freq, t0);
    }
    g.gain.setValueAtTime(0, t0);
    g.gain.linearRampToValueAtTime(peak, t0 + 0.006);
    g.gain.exponentialRampToValueAtTime(0.0001, t1);
    o.connect(g); g.connect(dest);
    o.start(t0); o.stop(t1 + 0.02);
    return o;
  }

  function noiseBuffer(c, seconds) {
    const n = Math.ceil(c.sampleRate * seconds);
    const b = c.createBuffer(1, n, c.sampleRate);
    const d = b.getChannelData(0);
    for (let i = 0; i < n; i++) d[i] = Math.random() * 2 - 1;
    return b;
  }

  const RECIPES = {
    // Harsh two-tone square: the sound every quiz show uses.
    classic: () => render(0.62, (c, out) => {
      const shaper = c.createWaveShaper();
      const curve = new Float32Array(256);
      for (let i = 0; i < 256; i++) { const x = (i / 255) * 2 - 1; curve[i] = Math.tanh(x * 3); }
      shaper.curve = curve;
      shaper.connect(out);
      osc(c, shaper, 'square', 182, 0, 0.55, 0.42);
      osc(c, shaper, 'square', 91, 0, 0.55, 0.38);
      osc(c, shaper, 'sawtooth', 365, 0, 0.3, 0.1);
    }),

    ding: () => render(1.4, (c, out) => {
      osc(c, out, 'sine', 988, 0, 1.3, 0.5);
      osc(c, out, 'sine', 1976, 0, 0.85, 0.2);
      osc(c, out, 'sine', 2964, 0, 0.5, 0.09);
    }),

    honk: () => render(0.7, (c, out) => {
      osc(c, out, 'square', 233, 0, 0.22, 0.4);
      osc(c, out, 'square', 175, 0, 0.22, 0.35);
      osc(c, out, 'square', 233, 0.3, 0.6, 0.4);
      osc(c, out, 'square', 175, 0.3, 0.6, 0.35);
    }),

    boing: () => render(0.7, (c, out) => {
      osc(c, out, 'sine', [520, 70], 0, 0.55, 0.65, 'exp');
      osc(c, out, 'triangle', [260, 35], 0, 0.5, 0.3, 'exp');
    }),

    airhorn: () => render(1.0, (c, out) => {
      [0.996, 1, 1.005].forEach((d, i) => {
        osc(c, out, 'sawtooth', 311 * d, 0, 0.88, i === 1 ? 0.3 : 0.22);
        osc(c, out, 'sawtooth', 466 * d, 0, 0.88, 0.16);
      });
    }),

    beep: () => render(0.3, (c, out) => {
      osc(c, out, 'triangle', 1046, 0, 0.2, 0.55);
      osc(c, out, 'sine', 2093, 0, 0.16, 0.12);
    }),

    zap: () => render(0.45, (c, out) => {
      const src = c.createBufferSource();
      src.buffer = noiseBuffer(c, 0.4);
      const bp = c.createBiquadFilter();
      bp.type = 'bandpass'; bp.Q.value = 6;
      bp.frequency.setValueAtTime(4200, 0);
      bp.frequency.exponentialRampToValueAtTime(220, 0.38);
      const g = c.createGain();
      g.gain.setValueAtTime(0.85, 0);
      g.gain.exponentialRampToValueAtTime(0.0001, 0.4);
      src.connect(bp); bp.connect(g); g.connect(out);
      src.start(0);
    }),

    siren: () => render(1.1, (c, out) => {
      const o = c.createOscillator();
      const g = c.createGain();
      o.type = 'sine';
      o.frequency.setValueAtTime(620, 0);
      [0.26, 0.52, 0.78, 1.0].forEach((t, i) => {
        o.frequency.linearRampToValueAtTime(i % 2 ? 620 : 1180, t);
      });
      g.gain.setValueAtTime(0, 0);
      g.gain.linearRampToValueAtTime(0.5, 0.03);
      g.gain.setValueAtTime(0.5, 0.9);
      g.gain.exponentialRampToValueAtTime(0.0001, 1.05);
      o.connect(g); g.connect(out);
      o.start(0); o.stop(1.08);
    }),
  };

  async function renderAll() {
    for (const d of DEFAULTS) {
      if (buffers.has(d.id)) continue;
      try { buffers.set(d.id, await RECIPES[d.id]()); } catch (e) { console.warn('render failed', d.id, e); }
    }
  }

  /* ------------------------------------------------------------- playback -- */
  function playBuffer(buf, gain) {
    if (!buf || !ctx || ctx.state !== 'running') return false;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    if (gain !== undefined && gain !== 1) {
      const g = ctx.createGain();
      g.gain.value = gain;
      src.connect(g); g.connect(master);
    } else {
      src.connect(master);
    }
    src.start(0);
    return true;
  }

  /* The hot path: called straight out of the pointerdown handler. */
  function play(choice, gain) {
    if (!choice) return playBuffer(buffers.get('classic'), gain);
    if (choice.kind === 'custom') {
      if (choice.buffer) return playBuffer(choice.buffer, gain);
      return playBuffer(buffers.get('classic'), gain);
    }
    return playBuffer(buffers.get(choice.id || choice) || buffers.get('classic'), gain);
  }

  function playDefault(id, gain) { return playBuffer(buffers.get(id), gain); }

  /* --------------------------------------------------------- custom sounds -- */
  const DB_NAME = 'buzzer-live';
  const STORE = 'sounds';

  function idb() {
    return new Promise((res, rej) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
      };
      req.onsuccess = () => res(req.result);
      req.onerror = () => rej(req.error);
    });
  }

  async function idbPut(key, value) {
    const db = await idb();
    return new Promise((res, rej) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put(value, key);
      tx.oncomplete = () => res(true);
      tx.onerror = () => rej(tx.error);
    });
  }

  async function idbGet(key) {
    const db = await idb();
    return new Promise((res) => {
      const tx = db.transaction(STORE, 'readonly');
      const r = tx.objectStore(STORE).get(key);
      r.onsuccess = () => res(r.result || null);
      r.onerror = () => res(null);
    });
  }

  async function idbDel(key) {
    const db = await idb();
    return new Promise((res) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).delete(key);
      tx.oncomplete = () => res(true);
      tx.onerror = () => res(false);
    });
  }

  const MAX_BYTES = 2 * 1024 * 1024;

  async function setCustom(file) {
    if (!file) throw new Error('No file given.');
    if (file.size > MAX_BYTES) throw new Error('That file is ' + (file.size / 1048576).toFixed(1) + 'MB. Keep it under 2MB.');
    const bytes = await file.arrayBuffer();
    if (!ctx) await unlock();
    let buffer;
    try {
      buffer = await ctx.decodeAudioData(bytes.slice(0));
    } catch {
      throw new Error('That file could not be decoded. Try an MP3, M4A, WAV or OGG.');
    }
    if (buffer.duration > 8) throw new Error('That clip is ' + buffer.duration.toFixed(1) + 's. Keep it under 8 seconds.');
    const label = (file.name || 'Custom').replace(/\.[^.]+$/, '').slice(0, 24);
    custom = { buffer, label, mime: file.type || 'audio/mpeg', bytes };
    await idbPut('custom', { bytes, label, mime: custom.mime });
    return custom;
  }

  async function loadCustom() {
    const rec = await idbGet('custom');
    if (!rec) return null;
    if (!ctx) return { label: rec.label, mime: rec.mime, bytes: rec.bytes, buffer: null };
    try {
      const buffer = await ctx.decodeAudioData(rec.bytes.slice(0));
      custom = { buffer, label: rec.label, mime: rec.mime, bytes: rec.bytes };
      return custom;
    } catch { return null; }
  }

  async function clearCustom() { custom = null; await idbDel('custom'); }

  function getCustom() { return custom; }

  /* Base64 for shipping a custom clip to the host screen, if the player opts in. */
  function customBase64() {
    if (!custom || !custom.bytes) return null;
    const b = new Uint8Array(custom.bytes);
    let s = '';
    for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
    return btoa(s);
  }

  async function decodeBase64(b64, _mime) {
    if (!ctx) return null;
    const bin = atob(b64);
    const buf = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
    try { return await ctx.decodeAudioData(buf.buffer); } catch { return null; }
  }

  // iOS suspends the context when the page goes to the background.
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && ctx && ctx.state === 'suspended') ctx.resume().catch(() => {});
  });

  return {
    DEFAULTS, unlock, unlocked, play, playDefault, playBuffer,
    setCustom, loadCustom, clearCustom, getCustom, customBase64, decodeBase64,
    ctx: () => ctx,
  };
})();
