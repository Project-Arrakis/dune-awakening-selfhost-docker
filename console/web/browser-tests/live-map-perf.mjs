// Live Map performance test (#1871). Run after `npm run build`:
//
//   node browser-tests/live-map-perf.mjs
//
// It reports numbers and never fails on slowness. It exits non-zero only when the
// numbers would be wrong: the map did not draw the expected markers, or the page
// threw.
//
// It drives a real Chrome over the DevTools protocol with Node's own WebSocket, so
// it needs no package. CHROMIUM_PATH selects the browser. Every request goes to a
// local server in this file that serves dist/ and answers /api/ with generated,
// fictional data: it never talks to a Console.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(process.env.CONSOLE_BROWSER_DIST || fileURLToPath(new URL('../dist', import.meta.url)));
const SAMPLES = Number(process.env.PERF_SAMPLES || 5);
const IDLE_MS = Number(process.env.PERF_IDLE_MS || 30_000);

// ---- synthetic data ---------------------------------------------------------------------------
// Share of the drawn markers, in percent. The static atlas (seeds and dune.markers) is the larger
// part in the API and the live actors the smaller; the repository holds no real counts, so these
// shares are an assumption, not a measurement of a server. Hazards are left out: Hagga Basin draws
// them as areas, never as markers.
const MIX = {
  player: 1, vehicle: 7, base: 8, storage: 4, spice_active: 1, flour_sand: 1,
  spice: 2, ore: 33, flora: 14, scrap: 10, poi: 10, enemy: 6, trainer: 1, house_representative: 1, fortress: 1
};
const ACTOR_TYPES = ['player', 'vehicle', 'base', 'storage'];
const LIVE_TYPES = new Set([...ACTOR_TYPES, 'spice_active', 'flour_sand']);
const SUBTYPES = {
  vehicle: ['LightOrnithopter', 'MediumOrnithopter', 'Sandbike', 'Buggy', 'SandCrawler', 'Tank'],
  spice: ['Small', 'Medium', 'Large'], spice_active: ['Small', 'Medium', 'Large'],
  ore: ['AzuriteOre', 'BasaltPickup', 'BauxiteOre', 'MagnetiteOre', 'RhyoliteOre', 'TitaniumPickup'],
  flora: ['PrimroseBush', 'Saguaro'], scrap: ['MechanicalPart', 'ShipWreckage'],
  poi: ['PolarCave', 'TradingPost', 'Ecolab', 'Shipwreck'], enemy: ['EnemyCamp', 'EnemyOutpost'],
  trainer: ['TrainerBeneGesserit'], house_representative: ['HouseRepresentativeVernius'], fortress: ['HarkonnenFortress']
};
const HIDDEN_TYPES = ['ore', 'flora', 'scrap'];
const MAP_CONFIG = {
  key: 'HaggaBasin', label: 'Hagga Basin', actorMap: 'HaggaBasin', image: '/images/maps/hagga-basin.webp', width: 4096, height: 4096,
  minX: -469392, maxX: 367792, minY: -469392, maxY: 367792, flipY: false, defaultPartitionId: 1,
  teleportBounds: { minX: -457200, maxX: 355600, minY: -457200, maxY: 355600 }
};

function shares(total, mix) {
  const sum = Object.values(mix).reduce((a, b) => a + b, 0);
  const parts = Object.entries(mix).map(([type, share]) => ({ type, exact: total * share / sum }));
  let left = total - parts.reduce((a, part) => a + Math.floor(part.exact), 0);
  const counts = {};
  for (const part of [...parts].sort((a, b) => (b.exact % 1) - (a.exact % 1))) counts[part.type] = Math.floor(part.exact) + (left-- > 0 ? 1 : 0);
  return counts;
}

/** Rows in the order the server sends them: actors, then spice, then the static points. */
function makeRows({ drawn, loaded, actorTable = true }) {
  let seed = 1871;
  const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  const at = () => Math.round(-440000 + random() * 780000);
  const mix = actorTable ? MIX : { ...MIX, ore: MIX.ore + ACTOR_TYPES.reduce((sum, type) => sum + MIX[type], 0), player: 0, vehicle: 0, base: 0, storage: 0 };
  const counts = shares(drawn, mix);
  const rows = [];
  for (const type of Object.keys(MIX)) {
    for (let i = 0; i < (counts[type] || 0); i++) {
      const subtype = SUBTYPES[type]?.[i % SUBTYPES[type].length];
      const row = { id: `${type}-${i}`, type, name: subtype || `Example ${type} ${i}`, map: 'HaggaBasin', x: at(), y: at(), z: 0 };
      if (subtype) row.subtype = subtype;
      if (LIVE_TYPES.has(type)) row.partition_id = 1;
      if (ACTOR_TYPES.includes(type)) row.name = `Example ${type} ${i}`;
      if (type === 'player') Object.assign(row, { online_status: i % 2 ? 'offline' : 'online', fls_id: `EXAMPLE${i}` });
      if (type === 'vehicle' || type === 'base') row.owner_name = `Example owner ${i % 40}`;
      if (type === 'base') row.base_type = 'Sub-Fief';
      rows.push(row);
    }
  }
  // Loaded but not drawn: static points whose layer the legend has switched off.
  for (let i = 0; i < loaded - drawn; i++) {
    const type = HIDDEN_TYPES[i % HIDDEN_TYPES.length];
    rows.push({ id: `hidden-${i}`, type, name: 'PerfHidden', subtype: 'PerfHidden', map: 'HaggaBasin', x: at(), y: at(), z: 0 });
  }
  return rows;
}

const LAYER_DEFAULTS = Object.fromEntries(['player', 'player_online', 'player_offline', ...Object.keys(MIX), 'hazard'].map((key) => [key, true]));
const SUBTYPE_DEFAULTS = Object.fromEntries(Object.entries(SUBTYPES).map(([type, list]) => [type,
  { ...Object.fromEntries(list.map((subtype) => [subtype, true])), ...(HIDDEN_TYPES.includes(type) ? { PerfHidden: false } : {}) }]));

// ---- the local server ---------------------------------------------------------------------------
const scenario = { rows: [], partitionReady: true, clock: true, dropLive: false, markerRequests: 0, fullRequests: 0 };

function markerBody(full) {
  let rows = full ? scenario.rows : scenario.rows.filter((row) => LIVE_TYPES.has(row.type));
  if (scenario.dropLive) {
    const first = rows.findIndex((row) => LIVE_TYPES.has(row.type));
    rows = rows.filter((_, index) => index !== first);
  }
  return {
    rows, overlays: {}, map: MAP_CONFIG, maps: { HaggaBasin: MAP_CONFIG }, defaultMap: 'HaggaBasin',
    capabilities: Object.fromEntries(Object.keys(MIX).map((type) => [type, true])),
    knownSubtypes: full ? { ore: SUBTYPES.ore } : {}, subtypeLabels: {}, poiYields: {},
    partitions: [{ map: 'HaggaBasin', partition_id: 1, name: 'Example Sietch', marker_count: scenario.rows.length, alive: true, ready: scenario.partitionReady }],
    coriolisSeed: 'cor-1', coriolisNextCycleAt: scenario.clock ? new Date(Date.now() + 5 * 86_400_000).toISOString() : ''
  };
}

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.webp': 'image/webp', '.avif': 'image/avif', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname.startsWith('/api/')) {
    let body = { ok: true, stdout: '', rows: [], items: [], keys: [], areas: [], addons: [], players: [], pending: [], byTarget: [], tasks: [] };
    if (url.pathname === '/api/auth/state') body = { authenticated: true, csrfToken: 'perf', config: { version: '1.4.59' } };
    if (url.pathname === '/api/setup/state') body = { files: { complete: true }, config: {} };
    // Without a signed-in user the sidebar has no entries to click.
    if (url.pathname === '/api/auth/me') body = { user: { id: '1', username: 'example', tier: 'owner', guildId: '' }, allowedActions: ['guilds:read', 'maps:read', 'setup:read'] };
    if (url.pathname === '/api/i18n/languages') body = { languages: [{ code: 'EN', name: 'English', nativeName: 'English' }], totalSourceStrings: 1 };
    if (url.pathname === '/api/maps/combat-state') body = { partitions: [] };
    if (url.pathname === '/api/server/performance') {
      const usage = { usedBytes: 512, totalBytes: 1024, percent: 50 };
      body = { cpuPercent: 20, memory: usage, disk: usage };
    }
    if (url.pathname === '/api/settings') body = { config: { port: 8088 }, files: {} };
    if (url.pathname === '/api/server/restart-queue') body = { state: { entries: [] }, settings: { defaultCountdownMinutes: 30, broadcastCheckpoints: [15], messages: {} }, defaults: { messages: {} }, playersOnline: 0 };
    if (url.pathname === '/api/guilds') body = { rows: [], totalCount: 0, capabilities: { guilds: true } };
    if (url.pathname === '/api/map/markers') {
      const full = url.searchParams.get('static') !== '0';
      scenario.markerRequests++;
      if (full) scenario.fullRequests++;
      body = markerBody(full);
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
    return;
  }
  const file = path.resolve(root, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
  if (!file.startsWith(root + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});

// ---- browser ------------------------------------------------------------------------------------
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function launch() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'live-map-perf-'));
  const child = spawn(process.env.CHROMIUM_PATH || 'google-chrome', [
    '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--no-sandbox', 'about:blank'
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  const endpoint = await new Promise((resolve, reject) => {
    let log = '';
    child.on('error', reject);
    child.on('exit', (code) => reject(new Error(`browser exited ${code}: ${log.slice(-2000)}`)));
    child.stderr.on('data', (chunk) => {
      log += chunk;
      const match = log.match(/DevTools listening on (ws:\/\/\S+)/);
      if (match) resolve(match[1]);
    });
  });
  const socket = new WebSocket(endpoint);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = () => reject(new Error('DevTools socket failed')); });
  let nextId = 0;
  const pending = new Map();
  const pageErrors = [];
  const pageLog = []; // printed when a wait times out
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.method === 'Runtime.exceptionThrown') pageErrors.push(String(message.params.exceptionDetails.exception?.description || message.params.exceptionDetails.text).slice(0, 300));
    if (message.method === 'Runtime.consoleAPICalled') pageLog.push(`console.${message.params.type}: ${message.params.args.map((arg) => arg.value ?? arg.description).join(' ')}`.slice(0, 300));
    if (message.method === 'Log.entryAdded') pageLog.push(`${message.params.entry.level}: ${message.params.entry.text} ${message.params.entry.url || ''}`.slice(0, 300));
    const waiting = pending.get(message.id);
    if (!waiting) return;
    pending.delete(message.id);
    if (message.error) waiting.reject(new Error(`${waiting.method}: ${message.error.message}`));
    else waiting.resolve(message.result);
  };
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject, method });
    socket.send(JSON.stringify({ id, method, params, sessionId }));
  });
  const close = async () => {
    const gone = new Promise((resolve) => child.once('exit', resolve));
    send('Browser.close').catch(() => {});
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
    await gone;
    clearTimeout(timer);
    socket.close();
    fs.rmSync(profile, { recursive: true, force: true });
  };
  return { send, close, pageErrors, pageLog };
}

// Runs in the page before the app. With `hold`, intervals of a second or more (the Live Map's
// clock, its 5 s and 60 s reads and the App's own polls) do not run until the test fires them,
// so one tick or one refresh can be timed on its own.
function initScript(hold, layers, subtypes) {
  const perf = window.__perf = { held: new Map(), markerResponses: 0, long: [] };
  localStorage.setItem('duneLiveMapDefaultLayers', layers);
  localStorage.setItem('duneLiveMapDefaultSubtypeLayers', subtypes);
  const setReal = window.setInterval;
  const clearReal = window.clearInterval;
  let nextId = 1e9;
  window.setInterval = (fn, ms, ...args) => {
    if (!hold || !(ms >= 1000)) return setReal.call(window, fn, ms, ...args);
    perf.held.set(++nextId, { fn, ms });
    return nextId;
  };
  window.clearInterval = (id) => { if (!perf.held.delete(id)) clearReal.call(window, id); };
  perf.fire = (ms) => {
    const due = [...perf.held.values()].filter((entry) => entry.ms === ms);
    for (const entry of due) entry.fn();
    return due.length;
  };
  const fetchReal = window.fetch.bind(window);
  window.fetch = async (...args) => {
    const response = await fetchReal(...args);
    if (String(args[0]).includes('/api/map/markers')) perf.markerResponses++;
    return response;
  };
  new PerformanceObserver((list) => perf.long.push(...list.getEntries().map((entry) => ({ start: entry.startTime, duration: entry.duration })))).observe({ type: 'longtask', buffered: true });
  // Resolves with the time from the next pointer press to the first frame after `done()` is true.
  perf.arm = (done) => {
    perf.pending = new Promise((resolve) => {
      let pressed;
      document.addEventListener('pointerdown', (event) => { pressed = event.timeStamp; }, { capture: true, once: true });
      const observer = new MutationObserver(() => {
        if (pressed === undefined || !done()) return;
        observer.disconnect();
        requestAnimationFrame(() => setTimeout(() => resolve(performance.now() - pressed), 0));
      });
      observer.observe(document.body, { childList: true, subtree: true });
    });
  };
}

const MARKERS = '.live-map-marker-layer > .live-map-marker';

async function openPage(browser, base, { hold }) {
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
  const send = (method, params) => browser.send(method, params, sessionId);
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Log.enable');
  await send('Performance.enable');
  await send('Page.bringToFront');
  await send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false });
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `(${initScript})(${hold}, ${JSON.stringify(JSON.stringify(LAYER_DEFAULTS))}, ${JSON.stringify(JSON.stringify(SUBTYPE_DEFAULTS))})` });

  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(`${result.exceptionDetails.exception?.description || result.exceptionDetails.text} in ${expression.slice(0, 120)}`);
    return result.result.value;
  };
  const until = async (expression, label, timeout = 120_000) => {
    const end = Date.now() + timeout;
    while (!await evaluate(expression)) {
      if (Date.now() > end) {
        const state = await evaluate(`[location.href, document.readyState, document.visibilityState, document.body.innerText.slice(0, 600), document.body.innerHTML.slice(0, 600)].join('\\n')`);
        throw new Error(`timed out waiting for ${label}\n${state}\npage errors: ${browser.pageErrors.join(' | ')}\nlog: ${browser.pageLog.slice(-20).join(' | ')}`);
      }
      await sleep(50);
    }
  };
  const metrics = async () => Object.fromEntries((await send('Performance.getMetrics')).metrics.map((metric) => [metric.name, metric.value]));
  // Waits until the main thread has been nearly idle for two 250 ms spans in a row.
  const quiet = async () => {
    const end = Date.now() + 90_000;
    let calm = 0;
    let last = (await metrics()).TaskDuration;
    while (calm < 2 && Date.now() < end) {
      await sleep(250);
      const now = (await metrics()).TaskDuration;
      calm = now - last < 0.012 ? calm + 1 : 0;
      last = now;
    }
  };
  /** Main-thread milliseconds spent from `action` until the page is quiet again. */
  const cost = async (action) => {
    const before = await metrics();
    await action();
    await quiet();
    const after = await metrics();
    const ms = (name) => (after[name] - before[name]) * 1000;
    return { task: ms('TaskDuration'), script: ms('ScriptDuration'), style: ms('RecalcStyleDuration'), layout: ms('LayoutDuration') };
  };
  // The selector goes in as an argument, not as text built into the page's code.
  const centre = async (selector) => {
    const { result: pageWindow } = await send('Runtime.evaluate', { expression: 'window' });
    const { result } = await send('Runtime.callFunctionOn', {
      objectId: pageWindow.objectId, returnByValue: true, arguments: [{ value: selector }],
      functionDeclaration: `function (selector) { const element = document.querySelector(selector); element.scrollIntoView({ block: 'center' }); const box = element.getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 }; }`
    });
    return result.value;
  };
  const press = async ({ x, y }) => {
    await Promise.all(['mousePressed', 'mouseReleased'].map((type) => send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 })));
  };
  const navButton = (name) => `.sidebar-nav button[title="${name}"]`;
  const open = async () => {
    await send('Page.navigate', { url: base });
    await until(`Boolean(document.querySelector('${navButton('Live Map')}'))`, 'the sidebar');
    if (hold) await quiet(); else await sleep(1500);
  };
  const openMap = async (drawn) => {
    const at = await centre(navButton('Live Map'));
    await evaluate(`window.__perf.arm(() => Boolean(document.querySelector('.live-map-canvas')) && document.querySelectorAll('${MARKERS}').length === ${drawn})`);
    await press(at);
    const timeout = sleep(120_000).then(() => { throw new Error(`the map did not draw ${drawn} markers`); });
    return Promise.race([evaluate('window.__perf.pending'), timeout]);
  };
  // The button is found and the watcher armed before `delay`, so nothing waits for a free main
  // thread between the delay and the press: a press during a render is queued, as a person's is.
  const openGuilds = async (delay = 0) => {
    const at = await centre(navButton('Guilds'));
    await evaluate(`window.__perf.arm(() => [...document.querySelectorAll('main h2')].some((h2) => h2.textContent.trim() === 'Guilds'))`);
    await sleep(delay);
    await press(at);
    return evaluate('window.__perf.pending');
  };
  // Loads the Guilds code and goes Home again: every timed switch is then a repeat visit.
  const warm = async () => {
    await openGuilds();
    await press(await centre('.sidebar-home-button'));
    if (hold) await quiet(); else await sleep(1500);
  };
  return { send, evaluate, until, metrics, quiet, cost, centre, press, open, warm, openMap, openGuilds, close: () => browser.send('Target.closeTarget', { targetId }) };
}

// ---- measurements -------------------------------------------------------------------------------
const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  if (!sorted.length) return NaN;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const round = (value) => Math.abs(value) < 10 ? value.toFixed(1) : String(Math.round(value));
const spread = (values) => values.length ? `${round(median(values))} (${round(Math.min(...values))}-${round(Math.max(...values))})` : '-';
const costCell = (samples) => samples.length ? `${spread(samples.map((s) => s.task))}; js ${round(median(samples.map((s) => s.script)))}, style+layout ${round(median(samples.map((s) => s.style + s.layout)))}` : '-';

/** One tick or refresh with the page's timers held, plus what it did to the DOM. */
async function fire(page, interval) {
  await page.evaluate(`(() => {
    for (const marker of document.querySelectorAll('${MARKERS}')) marker.__perfSeen = true;
    window.__perf.mutations = [];
    window.__perf.observer = new MutationObserver((records) => {
      for (const record of records) {
        const node = record.target.nodeType === 1 ? record.target : record.target.parentElement;
        window.__perf.mutations.push([record.type, record.attributeName || '', node.tagName.toLowerCase(), String(node.getAttribute('class') || '').split(' ')[0]].join(' ').trim());
      }
    });
    window.__perf.observer.observe(document.querySelector('main'), { subtree: true, childList: true, attributes: true, characterData: true });
  })()`);
  const responses = await page.evaluate('window.__perf.markerResponses');
  const result = await page.cost(async () => {
    assert.ok(await page.evaluate(`window.__perf.fire(${interval})`) > 0, `no interval of ${interval} ms is registered`);
    if (interval > 1000) await page.until(`window.__perf.markerResponses > ${responses}`, 'the marker response');
  });
  const dom = await page.evaluate(`(() => {
    window.__perf.observer.disconnect();
    const changed = {};
    for (const entry of window.__perf.mutations) changed[entry] = (changed[entry] || 0) + 1;
    return { mutations: window.__perf.mutations.length, changed, rebuilt: [...document.querySelectorAll('${MARKERS}')].filter((marker) => !marker.__perfSeen).length };
  })()`);
  return { ...result, ...dom };
}

async function hover(page, samples) {
  const enter = [];
  const leave = [];
  await page.evaluate(`document.querySelector('.live-map-frame').scrollIntoView({ block: 'center' })`);
  await page.quiet();
  // Points where a marker is the top element, spread over the map.
  const points = await page.evaluate(`(() => {
    const found = [];
    const markers = [...document.querySelectorAll('${MARKERS}')];
    for (let i = 0; i < markers.length && found.length < ${samples}; i += Math.max(1, Math.floor(markers.length / ${samples * 3}))) {
      const box = markers[i].getBoundingClientRect();
      const x = box.x + box.width / 2, y = box.y + box.height / 2;
      if (document.elementFromPoint(x, y) === markers[i]) found.push({ x, y });
    }
    return found;
  })()`);
  const away = await page.evaluate(`(() => { const box = document.querySelector('.live-map-toolbar').getBoundingClientRect(); return { x: box.right - 4, y: box.y + box.height / 2 }; })()`);
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...away });
  await page.quiet();
  for (const point of points) {
    enter.push(await page.cost(() => page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point })));
    assert.equal(await page.evaluate(`document.querySelectorAll('.live-map-marker.overlay-open').length`), 1, 'hover opens one popup');
    leave.push(await page.cost(() => page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...away })));
  }
  return { enter, leave };
}

/** Everything that is timed with the page's own timers held. */
async function measureHeld(browser, base, variant, { samples, rebuilds }) {
  Object.assign(scenario, { rows: makeRows(variant), partitionReady: variant.scan !== false, clock: true, dropLive: false, markerRequests: 0, fullRequests: 0 });
  const out = { firstDraw: [], switchMs: [], switchCost: [], tick: [], steady: [], full: [], afterFull: [], changed: [], enter: [], leave: [] };
  const page = await openPage(browser, base, { hold: true });
  try {
    await page.open();
    await page.warm();
    scenario.markerRequests = 0;
    scenario.fullRequests = 0;
    out.firstDraw.push(await page.openMap(variant.drawn));
    await page.quiet();
    out.requestsOnOpen = `${scenario.markerRequests} (${scenario.fullRequests} full)`;
    out.dom = await page.evaluate(`({ elements: document.getElementsByTagName('*').length, markers: document.querySelectorAll('${MARKERS}').length, tableRows: document.querySelectorAll('.data-table tbody tr').length })`);
    await page.send('HeapProfiler.collectGarbage');
    out.heapMb = (await page.metrics()).JSHeapUsedSize / 1048576;
    out.noise = await page.cost(async () => sleep(500));
    await fire(page, 5000); // the first read after a full one: measured below, after the 60 s read
    for (let i = 0; i < samples; i++) out.steady.push(await fire(page, 5000));
    for (let i = 0; i < samples; i++) out.tick.push(await fire(page, 1000));
    if (rebuilds) {
      for (let i = 0; i < samples; i++) {
        out.full.push(await fire(page, 60000));
        out.afterFull.push(await fire(page, 5000));
      }
      if (variant.drawn) {
        scenario.dropLive = true; // the first live row is gone, as when a player leaves
        out.changed.push(await fire(page, 5000));
        scenario.dropLive = false;
        await fire(page, 5000);
      }
    }
    if (variant.drawn) Object.assign(out, await hover(page, samples));
    for (let i = 0; i < samples; i++) {
      if (i) { out.firstDraw.push(await page.openMap(variant.drawn)); await page.quiet(); }
      out.switchCost.push(await page.cost(async () => { out.switchMs.push(await page.openGuilds()); }));
    }
  } finally {
    await page.close();
  }
  return out;
}

/** Idle long tasks with the app's timers running as they normally would. */
async function measureIdle(browser, base, variant, mode) {
  Object.assign(scenario, { rows: makeRows(variant), partitionReady: mode !== 'scan off', clock: mode !== 'clock off', dropLive: false, markerRequests: 0, fullRequests: 0 });
  const page = await openPage(browser, base, { hold: false });
  try {
    await page.open();
    await page.openMap(variant.drawn);
    if (mode === 'auto-refresh off') await page.press(await page.centre('.live-map-auto-toggle'));
    await sleep(7000); // past the first read, so the window holds repeating work only
    const before = await page.metrics();
    const from = await page.evaluate('performance.now()');
    const requests = scenario.markerRequests;
    const full = scenario.fullRequests;
    await sleep(IDLE_MS);
    const long = await page.evaluate(`window.__perf.long.filter((task) => task.start >= ${from})`);
    const after = await page.metrics();
    const seconds = (after.Timestamp - before.Timestamp);
    return {
      mode, count: long.length, total: long.reduce((sum, task) => sum + task.duration, 0), max: Math.max(0, ...long.map((task) => task.duration)),
      busy: (after.TaskDuration - before.TaskDuration) / seconds * 100, requests: scenario.markerRequests - requests, full: scenario.fullRequests - full
    };
  } finally {
    await page.close();
  }
}

/** Click to another tab at arbitrary moments while the map's timers run. */
async function measureNaturalSwitch(browser, base, variant, samples) {
  Object.assign(scenario, { rows: makeRows(variant), partitionReady: true, clock: true, dropLive: false, markerRequests: 0, fullRequests: 0 });
  const page = await openPage(browser, base, { hold: false });
  const times = [];
  try {
    await page.open();
    await page.warm();
    let seed = 77;
    for (let i = 0; i < samples; i++) {
      await page.openMap(variant.drawn);
      seed = (seed * 48271) % 2147483647;
      times.push(await page.openGuilds(3000 + seed % 5000));
    }
  } finally {
    await page.close();
  }
  return times;
}

/** What goes on after the browser tab is hidden behind another one. */
async function measureHidden(browser, base, variant) {
  Object.assign(scenario, { rows: makeRows(variant), partitionReady: true, clock: true, dropLive: false, markerRequests: 0, fullRequests: 0 });
  const page = await openPage(browser, base, { hold: false });
  let other;
  try {
    await page.open();
    await page.openMap(variant.drawn);
    await sleep(2000);
    other = (await browser.send('Target.createTarget', { url: 'about:blank' })).targetId;
    await browser.send('Target.activateTarget', { targetId: other });
    await sleep(2000);
    const visibility = await page.evaluate('document.visibilityState');
    const before = await page.metrics();
    const requests = scenario.markerRequests;
    await sleep(IDLE_MS);
    const after = await page.metrics();
    return { visibility, requests: scenario.markerRequests - requests, busy: (after.TaskDuration - before.TaskDuration) / (after.Timestamp - before.Timestamp) * 100 };
  } finally {
    if (other) await browser.send('Target.closeTarget', { targetId: other });
    await page.close();
  }
}

// ---- run ----------------------------------------------------------------------------------------
const VARIANTS = [
  { name: '0 markers', drawn: 0, loaded: 0, idle: true },
  { name: '500', drawn: 500, loaded: 500, idle: true },
  { name: '2000', drawn: 2000, loaded: 2000, idle: true },
  { name: '5000', drawn: 5000, loaded: 5000, idle: true },
  { name: '500 of 5000', drawn: 500, loaded: 5000 },
  { name: '500 of 20000', drawn: 500, loaded: 20000, idle: true }
];

const report = [];
const say = (line = '') => { console.log(line); report.push(line); };
const table = (header, rows) => {
  say(`| ${header.join(' | ')} |`);
  say(`|${header.map(() => '---').join('|')}|`);
  for (const row of rows) say(`| ${row.join(' | ')} |`);
  say();
};

assert.ok(fs.existsSync(path.join(root, 'index.html')), `no build at ${root}: run npm run build first`);
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}/`;
const browser = await launch();
const results = { variants: {}, noScan: {}, noTable: {}, idle: {}, natural: {}, hidden: {} };
try {
  const { product } = await browser.send('Browser.getVersion');
  const environment = `${product}, Node ${process.version}, ${os.cpus().length} x ${os.cpus()[0]?.model?.trim()}, ${Math.round(os.totalmem() / 2 ** 30)} GB, headless (no GPU), 1600x1000`;
  console.log(environment);

  // Tab switch without the map, for comparison.
  Object.assign(scenario, { rows: [], partitionReady: true, clock: true, dropLive: false });
  const fromHome = [];
  const control = await openPage(browser, base, { hold: true });
  await control.open();
  await control.warm();
  for (let i = 0; i < SAMPLES; i++) {
    fromHome.push(await control.openGuilds());
    await control.press(await control.centre('.sidebar-home-button'));
    await control.quiet();
  }
  await control.close();

  for (const variant of VARIANTS) {
    console.log(`measuring ${variant.name}`);
    results.variants[variant.name] = await measureHeld(browser, base, variant, { samples: SAMPLES, rebuilds: true });
    if (variant.drawn) results.noScan[variant.name] = await measureHeld(browser, base, { ...variant, scan: false }, { samples: SAMPLES, rebuilds: false });
    if (variant.drawn >= 2000) results.noTable[variant.name] = await measureHeld(browser, base, { ...variant, actorTable: false }, { samples: SAMPLES, rebuilds: false });
  }
  for (const variant of VARIANTS.filter((v) => v.idle)) {
    console.log(`idle and timers-running clicks: ${variant.name}`);
    results.idle[variant.name] = [];
    const modes = ['as shipped', 'clock off', 'auto-refresh off', ...(variant.loaded >= 2000 ? ['scan off'] : [])];
    for (const mode of modes) results.idle[variant.name].push(await measureIdle(browser, base, variant, mode));
    results.natural[variant.name] = await measureNaturalSwitch(browser, base, variant, SAMPLES + 3);
  }
  for (const variant of VARIANTS.filter((v) => v.drawn === 500 && v.loaded === 500 || v.drawn === 5000)) {
    console.log(`hidden tab: ${variant.name}`);
    results.hidden[variant.name] = await measureHidden(browser, base, variant);
  }

  const names = VARIANTS.map((variant) => variant.name);
  const column = (pick) => names.map((name) => pick(results.variants[name]));
  say('## Live Map performance');
  say();
  say(environment);
  say(`Times are milliseconds, median (min-max) of ${SAMPLES}. "Main thread" is the renderer's task time until it is quiet again; "js" and "style+layout" are parts of it.`);
  say();
  say('### Baseline (columns: drawn markers, or drawn of loaded)');
  say();
  table(['measure', ...names], [
    ['first open of the map: click to markers on screen (1 sample)', ...column((r) => round(r.firstDraw[0]))],
    ['open again: click to markers on screen', ...column((r) => spread(r.firstDraw.slice(1)))],
    ['marker reads on open', ...column((r) => r.requestsOnOpen)],
    ['DOM elements', ...column((r) => r.dom.elements)],
    ['marker elements', ...column((r) => r.dom.markers)],
    ['actor table rows', ...column((r) => r.dom.tableRows)],
    ['JS heap MB', ...column((r) => round(r.heapMb))],
    ['one 1 s clock tick, main thread', ...column((r) => costCell(r.tick))],
    ['DOM change records in one tick', ...column((r) => round(median(r.tick.map((s) => s.mutations))))],
    ['one 5 s read, same data, main thread', ...column((r) => costCell(r.steady))],
    ['marker elements rebuilt by it', ...column((r) => round(median(r.steady.map((s) => s.rebuilt))))],
    ['one 60 s full read, main thread', ...column((r) => costCell(r.full))],
    ['marker elements rebuilt by it', ...column((r) => round(median(r.full.map((s) => s.rebuilt))))],
    ['the 5 s read after a full read, main thread', ...column((r) => costCell(r.afterFull))],
    ['marker elements rebuilt by it', ...column((r) => round(median(r.afterFull.map((s) => s.rebuilt))))],
    ['a 5 s read with one live row gone: rebuilt', ...column((r) => r.changed[0]?.rebuilt ?? '-')],
    ['mouse onto a marker, main thread', ...column((r) => costCell(r.enter))],
    ['mouse off a marker, main thread', ...column((r) => costCell(r.leave))],
    ['click Guilds to its heading on screen, timers held', ...column((r) => spread(r.switchMs))],
    ['main thread for that switch', ...column((r) => costCell(r.switchCost))],
    ['idle main thread per 500 ms (noise floor)', ...column((r) => round(r.noise.task))]
  ]);
  say(`Click Guilds from Home, no map: ${spread(fromHome)} ms.`);
  say();
  const widest = results.variants['5000'];
  say(`What one clock tick changes at 5000 drawn: ${Object.entries(widest.tick.at(-1).changed).map(([what, count]) => `${count} x ${what}`).join('; ')}.`);
  say();

  say('### Separating the causes');
  say();
  say('"scan off" reports the partition as not ready, so onlinePlayersForMarker returns before it scans every row; data and DOM are otherwise the same.');
  say('"no actors" replaces players, vehicles, bases and storage with ore, so the table under the map is not rendered.');
  say();
  const controls = [];
  for (const name of names) {
    const full = results.variants[name];
    for (const [label, other] of [['as shipped', full], ['scan off', results.noScan[name]], ['no actors', results.noTable[name]]]) {
      if (!other || !results.noScan[name]) continue;
      controls.push([name, label, spread(other.firstDraw.slice(1)), costCell(other.tick), costCell(other.steady), costCell(other.enter), spread(other.switchMs), other.dom.tableRows]);
    }
  }
  table(['size', 'run', 'open again ms', 'clock tick', '5 s read', 'mouse onto marker', 'tab switch ms', 'table rows'], controls);

  say(`### Idle ${IDLE_MS / 1000} s with the map open`);
  say();
  table(['size', 'timers', 'long tasks', 'long task total ms', 'longest ms', 'main thread busy %', 'marker reads (full)'],
    Object.entries(results.idle).flatMap(([name, rows]) => rows.map((r) => [name, r.mode, r.count, round(r.total), round(r.max), round(r.busy), `${r.requests} (${r.full})`])));

  say('### Click to another tab while the timers run');
  say();
  table(['size', 'ms, median (min-max)', 'clicks'], Object.entries(results.natural).map(([name, times]) => [name, spread(times), times.length]));

  say(`### Browser tab hidden for ${IDLE_MS / 1000} s`);
  say();
  table(['size', 'document.visibilityState', 'marker reads', 'main thread busy %'],
    Object.entries(results.hidden).map(([name, r]) => [name, r.visibility, r.requests, round(r.busy)]));

  console.log('PERF_JSON ' + JSON.stringify({ environment, fromHome, ...results }));
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, report.join('\n') + '\n');
  assert.deepEqual(browser.pageErrors, [], 'the page threw');
} finally {
  await browser.close();
  server.closeAllConnections();
  server.close();
}
