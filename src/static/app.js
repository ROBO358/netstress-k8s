'use strict';

const WARMUP_S  = 2;
const WIN_S     = 1;
const TURN_S    = 10;
const CHART_S   = 60;
const CHUNK_MB  = 32;
const SAMPLE_MS = 100;
const CHART_MS  = 300;
// Browsers open at most 6 HTTP/1.1 connections per host, and the LAN gateway speaks HTTP/1.1 only.
const MAX_STREAMS_EACH_WAY = 3;

const LABELS = { ping: '遅延', dl: '下り', ul: '上り' };

const $ = id => document.getElementById(id);
const form = $('form');

const chart = {
  span: TURN_S, // seconds, 0 = unlimited
  dl: [],
  ul: [],

  init() {
    for (let i = 0; i <= 4; i++) {
      $('plot').insertAdjacentHTML('beforeend', `<span class="tick-y" style="top:${i * 25}%"></span>`);
    }
    for (let i = 0; i <= 5; i++) {
      $('plot').insertAdjacentHTML('beforeend', `<span class="tick-x" style="left:${i * 20}%"></span>`);
    }
    this.draw();
  },

  // Lines of an earlier run stay for comparison as long as they share the time axis.
  start(span) {
    if (span !== this.span || !span) {
      this.dl = [];
      this.ul = [];
    }
    this.span = span;
  },

  draw() {
    const latest = Math.max(0, ...[this.dl, this.ul].map(s => s.at(-1)?.t ?? 0));
    const to     = this.span || Math.max(10, Math.ceil(latest / 10) * 10);
    const from   = Math.max(0, to - CHART_S);
    for (const s of [this.dl, this.ul]) {
      while (s.length > 1 && s[1].t <= from) s.shift();
    }

    const peak  = Math.max(1, ...this.dl.map(p => p.mbps), ...this.ul.map(p => p.mbps));
    const power = 10 ** Math.floor(Math.log10(peak / 4));
    const step  = [1, 2, 2.5, 5, 10].map(m => m * power).find(s => s * 4 >= peak);

    const x = t => (t - from) / (to - from) * 100;
    for (const kind of ['dl', 'ul']) {
      $(`line-${kind}`).setAttribute('points',
        this[kind].map(p => `${x(p.t).toFixed(2)},${(100 - p.mbps / step * 25).toFixed(2)}`).join(' '));
    }
    document.querySelectorAll('.tick-y').forEach((el, i) => { el.textContent = +(step * (4 - i)).toPrecision(3); });
    document.querySelectorAll('.tick-x').forEach((el, i) => { el.textContent = `${from + (to - from) * i / 5}秒`; });
    $('warmup').hidden = from > 0;
    $('warmup').style.width = `${x(WARMUP_S)}%`;
  },
};

class Meter {
  bytes = 0;
  ring  = [{ t: 0, b: 0 }];
  base  = null;

  add(bytes) { this.bytes += bytes; }

  tick(t) {
    this.ring.push({ t, b: this.bytes });
    while (this.ring.length > 2 && t - this.ring[1].t >= WIN_S) this.ring.shift();
    if (!this.base && t >= WARMUP_S) this.base = { t, b: this.bytes };
  }

  live() { return this.#mbps(this.ring[0], this.ring.at(-1)); }

  average(t) {
    // stopped during the warmup or right after it: too little is left, so average over everything
    const from = this.base && t - this.base.t >= WIN_S ? this.base : { t: 0, b: 0 };
    return this.#mbps(from, { t, b: this.bytes });
  }

  #mbps(a, b) { return b.t > a.t ? (b.b - a.b) * 8 / (b.t - a.t) / 1e6 : 0; }
}

function show(kind, value, note, isError = false) {
  $(`val-${kind}`).textContent = value;
  $(`note-${kind}`).textContent = note;
  $(`card-${kind}`).classList.toggle('error', isError);
}

// Shows the outcome of one test. Throws when the run must not go on: after a failure, and after the user's stop.
async function test(kind, signal, body) {
  show(kind, '—', '計測中');
  try {
    const [value, note] = await body();
    show(kind, value, note);
  } catch (e) {
    if (signal.aborted) {
      show(kind, '—', '停止');
    } else {
      const reason = e instanceof TypeError ? 'サーバーと通信できませんでした' : e.message;
      show(kind, '—', `⚠ 失敗: ${reason}`, true);
      throw e;
    }
  } finally {
    $(`status-${kind}`).textContent =
      `${LABELS[kind]} ${$(`val-${kind}`).parentElement.textContent} ${$(`note-${kind}`).textContent}`;
  }
  signal.throwIfAborted();
}

function checkStatus(status) {
  if (status < 200 || status > 299) throw new Error(`サーバーが${status}を返しました`);
}

const ping = signal => test('ping', signal, async () => {
  const rtts = [];
  for (let i = 0; i <= 10; i++) {
    const t0 = performance.now();
    checkStatus((await fetch('/ping', { cache: 'no-store', signal })).status);
    if (i > 0) rtts.push(performance.now() - t0); // the first one may include the connection setup
    await new Promise(r => setTimeout(r, 50));
  }
  const jitter = rtts.slice(1).reduce((sum, rtt, i) => sum + Math.abs(rtt - rtts[i]), 0) / (rtts.length - 1);
  return [Math.min(...rtts).toFixed(1), `最小値・ジッター ${jitter.toFixed(1)} ms`];
});

// Unlike setTimeout, a message is not throttled while the tab is in the background.
const yieldToEventLoop = () => new Promise(resolve => {
  const { port1, port2 } = new MessageChannel();
  port1.onmessage = () => { port1.close(); resolve(); };
  port2.postMessage(null);
});

async function download(meter, signal) {
  const resp = await fetch('/download?size=0', { cache: 'no-store', signal });
  checkStatus(resp.status);
  const reader = resp.body.getReader();
  let yielded = performance.now();
  while (true) {
    const { done, value } = await reader.read();
    if (done) throw new Error('サーバーが送信を打ち切りました');
    meter.add(value.length);
    // On a fast link read() always has data ready and resolves as a microtask, which starves timers and the UI.
    if (performance.now() - yielded > 16) {
      await yieldToEventLoop();
      yielded = performance.now();
    }
  }
}

let payload = null;

function preparePayload() {
  if (payload) return;
  const data = new Uint8Array(CHUNK_MB * 1024 * 1024);
  const max = 65536; // limit of getRandomValues
  for (let i = 0; i < data.length; i += max) crypto.getRandomValues(data.subarray(i, i + max));
  payload = new Blob([data]); // send() would copy an array on the main thread each time and hold up the download
}

const uploadOnce = (meter, signal) => new Promise((resolve, reject) => {
  const xhr = new XMLHttpRequest();
  const abort = () => xhr.abort();
  let loaded = 0;
  xhr.open('POST', '/upload');
  xhr.setRequestHeader('Content-Type', 'application/octet-stream');
  xhr.upload.onprogress = e => { meter.add(e.loaded - loaded); loaded = e.loaded; };
  xhr.onload = () => {
    try { resolve(checkStatus(xhr.status)); } catch (e) { reject(e); }
  };
  xhr.onerror = () => reject(new TypeError('network error'));
  xhr.onabort = () => reject(signal.reason);
  xhr.onloadend = () => signal.removeEventListener('abort', abort);
  signal.addEventListener('abort', abort);
  xhr.send(payload);
});

async function upload(meter, signal) {
  while (!signal.aborted) await uploadOnce(meter, signal);
}

// seconds = 0 runs until the signal aborts
const measure = (kind, seconds, streams, signal) => test(kind, signal, async () => {
  if (kind === 'ul') preparePayload();
  const transfer = kind === 'dl' ? download : upload;
  const meter    = new Meter();
  const over     = new AbortController();
  const stop     = AbortSignal.any([signal, over.signal, ...(seconds ? [AbortSignal.timeout(seconds * 1000)] : [])]);
  const t0       = performance.now();
  const elapsed  = () => (performance.now() - t0) / 1000;
  const samples  = chart[kind] = [];
  chart.draw();

  const timer = setInterval(() => {
    const t = elapsed();
    meter.tick(t);
    show(kind, meter.live().toFixed(1),
      seconds ? `計測中・残り${Math.max(0, Math.ceil(seconds - t))}秒` : `計測中・${Math.floor(t)}秒経過`);
    if (t - (samples.at(-1)?.t ?? 0) >= CHART_MS / 1000) {
      samples.push({ t, mbps: meter.live() });
      chart.draw();
    }
  }, SAMPLE_MS);

  try {
    await Promise.all(Array.from({ length: streams }, () => transfer(meter, stop)));
  } catch (e) {
    if (!stop.aborted) throw e;
  } finally {
    clearInterval(timer);
    over.abort(); // when one stream fails, the others must not go on
  }

  const t = elapsed();
  if (!meter.bytes && !signal.aborted) throw new Error('データが流れませんでした');
  return [meter.bytes ? meter.average(t).toFixed(1) : '—', `${signal.aborted ? '停止' : '完了'}・${Math.round(t)}秒`];
});

async function measureAll(seconds, streams, signal) {
  await ping(signal);
  if (form.simultaneous.checked) {
    await Promise.all(['dl', 'ul'].map(kind => measure(kind, seconds, streams, signal)));
    return;
  }
  // Without a time limit the first direction would never end, so they take turns until the user stops them.
  do {
    await measure('dl', seconds || TURN_S, streams, signal);
    await measure('ul', seconds || TURN_S, streams, signal);
  } while (!seconds);
}

let running = null;

function setRunning(controller) {
  running = controller;
  $('config').disabled = !!controller;
  for (const kind of Object.keys(LABELS)) $(`btn-${kind}`).disabled = !!controller;
  $('btn-all').textContent = controller ? '停止' : 'すべて計測';
}

async function run(job, chartSpan) {
  const controller = new AbortController();
  const pressed = document.activeElement;
  setRunning(controller);
  if (pressed.matches(':disabled')) $('btn-all').focus(); // a control that gets disabled drops the focus
  if (chartSpan !== undefined) chart.start(chartSpan);
  try {
    await job(controller.signal);
  } catch (e) {
    if (!controller.signal.aborted) console.error(e);
  } finally {
    controller.abort(); // nothing may outlive the run, the stop button is gone from here on
    setRunning(null);
    if (document.activeElement === $('btn-all')) pressed.focus();
  }
}

const seconds = () => Number(form.duration.value);
const streams = () => Number(form.streams.value);

function syncForm() {
  const simultaneous = form.simultaneous.checked;
  for (const radio of form.streams) {
    radio.disabled = simultaneous && radio.value > MAX_STREAMS_EACH_WAY;
    if (radio.disabled && radio.checked) form.streams.value = MAX_STREAMS_EACH_WAY;
  }
  $('hint').textContent = [
    simultaneous && `同時に測るときの並列数は、下りと上りで各${MAX_STREAMS_EACH_WAY}本までです。`,
    !simultaneous && !seconds() && `「すべて計測」では、停止するまで下りと上りを${TURN_S}秒ずつ交互に測ります。`,
  ].filter(Boolean).join('');
}

form.addEventListener('change', syncForm);
form.addEventListener('submit', e => {
  e.preventDefault();
  if (running) {
    running.abort();
    return;
  }
  const span = seconds() || (form.simultaneous.checked ? 0 : TURN_S);
  run(signal => measureAll(seconds(), streams(), signal), span);
});
$('btn-ping').addEventListener('click', () => run(ping));
for (const kind of ['dl', 'ul']) {
  $(`btn-${kind}`).addEventListener('click', () => run(signal => measure(kind, seconds(), streams(), signal), seconds()));
}

const protocol = performance.getEntriesByType('navigation')[0]?.nextHopProtocol ?? '';
$('connection').textContent = [location.host, { h2: 'HTTP/2', h3: 'HTTP/3' }[protocol] ?? protocol.toUpperCase()]
  .filter(Boolean).join('・');
syncForm();
chart.init();
