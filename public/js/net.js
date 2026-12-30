/* net.js — websocket plus the clock-sync estimator everything else depends on.
 *
 * The server and each phone both run monotonic millisecond clocks that start at
 * different moments. To compare press times across phones we need the offset
 * between them, measured the way NTP does it:
 *
 *   client sends c0 ──────────▶ server stamps s
 *   client receives at c1 ◀─────
 *   round trip = c1 - c0        offset = s - (c0 + c1) / 2
 *
 * The midpoint assumption (the packet took the same time each way) is wrong on
 * any single sample, so we take many, throw away everything but the fastest
 * round trips — those have the least room to be asymmetric — and use the median
 * of what is left. On typical home Wi-Fi this lands within 2-5ms.
 */
window.BZ = window.BZ || {};

BZ.Net = (function () {
  const WINDOW = 40;      // samples kept
  const BURST = 12;       // samples taken on connect
  const BURST_GAP = 55;   // ms between burst samples
  const KEEP_GAP = 8000;  // ms between top-up samples once settled

  let ws = null;
  let url = '';
  let hello = null;
  let samples = [];
  let offset = 0;
  let rtt = 0;
  let synced = false;
  let burstLeft = 0;
  let timer = null;
  let reconnectDelay = 400;
  let closedByUs = false;

  const handlers = { message: [], open: [], close: [], clock: [] };
  const emit = (k, v) => handlers[k].forEach((fn) => { try { fn(v); } catch (e) { console.error(e); } });

  const perf = () => performance.now();

  /* The current best guess at what the server's clock reads right now. */
  function serverNow() { return perf() + offset; }

  /* Convert a locally captured performance.now() stamp to the server timeline. */
  function toServer(localTs) { return localTs + offset; }

  function estimate() {
    if (!samples.length) return;
    const best = Math.min(...samples.map((s) => s.rtt));
    const good = samples.filter((s) => s.rtt <= best * 1.5 + 6);
    const offs = good.map((s) => s.offset).sort((a, b) => a - b);
    const mid = Math.floor(offs.length / 2);
    offset = offs.length % 2 ? offs[mid] : (offs[mid - 1] + offs[mid]) / 2;
    rtt = best;
    synced = good.length >= 4 && best < 600;
    emit('clock', { offset, rtt, synced, samples: samples.length });
    report();
  }

  let reportTimer = null;
  function report() {
    if (reportTimer) return;
    reportTimer = setTimeout(() => {
      reportTimer = null;
      send({ t: 'clock', rtt, synced });
    }, 600);
  }

  function sample() {
    if (!ws || ws.readyState !== 1) return;
    ws.send(JSON.stringify({ t: 'sync', c: perf() }));
  }

  function onSync(msg) {
    const c1 = perf();
    const r = c1 - msg.c;
    if (r < 0 || r > 4000) return;
    samples.push({ rtt: r, offset: msg.s - (msg.c + c1) / 2, at: c1 });
    if (samples.length > WINDOW) samples.shift();
    estimate();

    if (burstLeft > 0) {
      burstLeft--;
      timer = setTimeout(sample, BURST_GAP);
    } else {
      clearTimeout(timer);
      timer = setTimeout(sample, KEEP_GAP);
    }
  }

  function send(obj) {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
  }

  function connect(wsUrl, helloMsg) {
    url = wsUrl; hello = helloMsg; closedByUs = false;
    open();
  }

  function open() {
    try { ws = new WebSocket(url); } catch { scheduleReconnect(); return; }

    ws.onopen = () => {
      reconnectDelay = 400;
      samples = [];
      burstLeft = BURST;
      send(hello);
      sample();
      emit('open', {});
    };

    ws.onmessage = (ev) => {
      let msg; try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.t === 'sync') { onSync(msg); return; }
      emit('message', msg);
    };

    ws.onclose = () => {
      clearTimeout(timer);
      emit('close', {});
      if (!closedByUs) scheduleReconnect();
    };

    ws.onerror = () => { /* onclose follows */ };
  }

  function scheduleReconnect() {
    setTimeout(open, reconnectDelay);
    reconnectDelay = Math.min(5000, reconnectDelay * 1.7);
  }

  function resync() {
    samples = [];
    burstLeft = BURST;
    clearTimeout(timer);
    sample();
  }

  function close() { closedByUs = true; if (ws) ws.close(); }

  return {
    connect, close, send, resync, serverNow, toServer,
    on: (k, fn) => { if (handlers[k]) handlers[k].push(fn); },
    stats: () => ({ offset, rtt, synced, samples: samples.length }),
    live: () => !!ws && ws.readyState === 1,
  };
})();

/* Build the websocket URL for whatever host served this page. */
BZ.wsUrl = function () {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return proto + '//' + location.host + '/';
};
