// Τοπικός server για το dashboard του harness. Ακούει μόνο στο 127.0.0.1.
//   node src/server.js   → http://127.0.0.1:4317 (ανοίγει από το "Start Harness.bat")
// Περιέχει: πολλές συνομιλίες, streaming, εγκρίσεις, Studio πολυμέσων, scheduler, ρυθμίσεις.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  loadConfig,
  saveApiKey,
  listApiKeys,
  deleteApiKey,
  addUserModel,
  removeUserModel,
  listUserModels,
  updateHomeConfig,
  readHomeConfig,
  KEY_PROVIDERS,
  HARNESS_HOME,
} from './config.js';
import { listProviderModels } from './providers.js';
import { refreshBenchmarks } from './benchmarks.js';
import { Memory } from './memory.js';
import { createAgent, ensureMcp, mcpStatus, findModel, runHeadless } from './runner.js';
import { listSessions, loadSession, deleteSession, renameSession } from './sessions.js';
import { PERMISSION_MODES, MODE_LABELS } from './permissions.js';
import { MediaStudio, MEDIA_DEFAULTS, MEDIA_KINDS } from './media.js';
import { ScheduleStore, Scheduler, describeSchedule, parseSchedule } from './scheduler.js';
import { installStartup, uninstallStartup, isStartupInstalled, notify } from './system.js';
import { redact } from './redact.js';
import { VERSION } from './tui.js';

const HOST = '127.0.0.1';
const PORT = Number(process.env.HARNESS_PORT ?? 4317);
const ORIGIN = `http://${HOST}:${PORT}`;
const CONFIRM_TIMEOUT_MS = 10 * 60 * 1000;
const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const LOG_FILE = path.join(HARNESS_HOME, 'server.log');
const SERVER_FILE = fileURLToPath(import.meta.url);

// Αποτύπωμα του κώδικα (μεγέθη και ώρες αλλαγής των αρχείων). Αν αλλάξει στον δίσκο,
// ο server που τρέχει είναι παλιός: το dashboard προτείνει επανεκκίνηση, και ένας νέος server
// που ξεκινά παίρνει τη θέση του παλιού αντί να αποτύχει σιωπηλά.
const APP_ROOT = path.join(path.dirname(SERVER_FILE), '..');
function computeBuild(root = APP_ROOT) {
  const h = crypto.createHash('sha1');
  for (const dir of ['src', 'src/tools', 'public']) {
    let names = [];
    try {
      names = fs.readdirSync(path.join(root, dir)).sort();
    } catch {
      continue;
    }
    for (const n of names) {
      const full = path.join(root, dir, n);
      const st = fs.statSync(full, { throwIfNoEntry: false });
      if (st?.isFile()) h.update(`${dir}/${n}:${st.size}:${Math.round(st.mtimeMs)}\n`);
    }
  }
  return h.digest('hex').slice(0, 12);
}
const BUILD = computeBuild();

const memory = new Memory();
const clients = new Set(); // ανοιχτά SSE κανάλια προς το παράθυρο
const pendingConfirms = new Map(); // id → { finish, sessionId, question, info }
const live = new Map(); // sessionId → { agent, busy, version }
let configVersion = 1;
let mcpTools = [];
const defaultCwd = os.homedir();

// Ο server τρέχει κρυφά, οπότε τα σφάλματα πάνε σε αρχείο (χωρίς μυστικά).
function log(msg) {
  try {
    fs.mkdirSync(HARNESS_HOME, { recursive: true });
    fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} ${redact(msg)}\n`);
  } catch {
    // το log δεν πρέπει να ρίξει τον server
  }
}

function emit(event) {
  const data = `data: ${JSON.stringify(event)}\n\n`;
  for (const res of clients) res.write(data);
}

// ------------------------------------------------------------ συνεδρίες

function makeIo(getId) {
  return {
    print: (text) => emit({ sessionId: getId(), type: 'message', text }),
    log: (text) => emit({ sessionId: getId(), type: 'log', text: redact(text) }),
    stream: (text) => emit({ sessionId: getId(), type: 'delta', text }),
    endStream: () => emit({ sessionId: getId(), type: 'stream_end' }),
    reasoning: () => emit({ sessionId: getId(), type: 'thinking' }),
    event: (e) => emit({ ...e, sessionId: getId() }),
    // Αν το παράθυρο κλείσει στη μέση, η εκκρεμής έγκριση απορρίπτεται μετά από λίγο.
    confirm: (question, info = {}) =>
      new Promise((resolve) => {
        const id = crypto.randomUUID(); // μη προβλέψιμο, ώστε μια τοπική διεργασία να μη μαντέψει το id
        const timer = setTimeout(() => finish('n'), CONFIRM_TIMEOUT_MS);
        const finish = (answer) => {
          if (!pendingConfirms.delete(id)) return;
          clearTimeout(timer);
          emit({ sessionId: getId(), type: 'confirm_done', id });
          resolve(answer);
        };
        const payload = { tool: info.tool, kind: info.kind, detail: redact(info.detail ?? question) };
        pendingConfirms.set(id, { finish, sessionId: getId(), question: redact(question), info: payload });
        emit({ sessionId: getId(), type: 'confirm', id, question: redact(question), ...payload });
      }),
  };
}

function newLiveSession({ cwd = defaultCwd, restoreFrom = null } = {}) {
  const cfg = loadConfig();
  const holder = { id: null };
  const agent = createAgent({ cfg, io: makeIo(() => holder.id), cwd, memory, mcpTools, persist: true });
  if (!agent) return null;
  if (restoreFrom) agent.restore(restoreFrom);
  holder.id = agent.sessionId;
  const s = { agent, busy: false, version: configVersion, holder };
  live.set(agent.sessionId, s);
  return s;
}

// Ξαναφτιάχνει τον agent με τις νέες ρυθμίσεις, κρατώντας συνομιλία και επιλογές.
function refreshIfStale(s) {
  if (s.version === configVersion || s.busy) return s;
  const old = s.agent;
  const cfg = loadConfig();
  const agent = createAgent({ cfg, io: makeIo(() => s.holder.id), cwd: old.cwd, memory, mcpTools, persist: true, sessionAllowed: old.alwaysAllowed });
  if (!agent) return s;
  agent.restore({ id: old.sessionId, history: old.history, todos: old.todos, usage: old.usage, title: old.title, createdAt: old.createdAt, cwd: old.cwd });
  agent.permissionMode = old.permissionMode;
  agent.computerEnabled = old.computerEnabled;
  agent.mode = old.mode;
  if (old.modelOverride) agent.modelOverride = findModel(cfg.catalog, `${old.modelOverride.provider}/${old.modelOverride.model}`);
  s.agent = agent;
  s.version = configVersion;
  return s;
}

function getLive(id, { create = false } = {}) {
  if (id && live.has(id)) return refreshIfStale(live.get(id));
  if (id) {
    try {
      const data = loadSession(id);
      return newLiveSession({ cwd: data.cwd, restoreFrom: data });
    } catch {
      if (!create) throw new Error('Η συνομιλία δεν βρέθηκε.');
    }
  }
  if (!create) throw new Error('Λείπει η συνομιλία.');
  return newLiveSession();
}

const anyBusy = () => [...live.values()].some((s) => s.busy);

// Μορφή ιστορικού για το παράθυρο: μηνύματα και κάρτες εργαλείων με το αποτέλεσμά τους.
function renderHistory(history) {
  const out = [];
  const byCall = new Map();
  for (const m of history) {
    if (m.role === 'user') {
      if (m.synthetic) out.push({ role: 'note', text: 'Σύνοψη προηγούμενης συνομιλίας' });
      else out.push({ role: 'user', text: m.content, images: m.images?.length ?? 0 });
    } else if (m.role === 'assistant') {
      if (m.content?.trim() && m.content !== 'Εντάξει, έχω τη σύνοψη. Συνεχίζω από εκεί.') out.push({ role: 'assistant', text: m.content });
      for (const tc of m.toolCalls ?? []) {
        const card = { role: 'tool', id: tc.id, name: tc.name, detail: redact(JSON.stringify(tc.input ?? {}).slice(0, 300)), result: null, ok: null };
        byCall.set(tc.id, card);
        out.push(card);
      }
    } else if (m.role === 'tool') {
      const card = byCall.get(m.toolCallId);
      if (card) {
        card.result = redact(String(m.content).slice(0, 1200));
        card.ok = !m.isError;
      }
    }
  }
  return out;
}

function sessionView(s) {
  const a = s.agent;
  return {
    id: a.sessionId,
    title: a.title ?? 'Νέα συνομιλία',
    cwd: a.cwd,
    busy: s.busy,
    permissionMode: a.permissionMode,
    computerEnabled: a.computerEnabled,
    computerAvailable: !!a.computer,
    mode: a.mode,
    model: a.modelOverride ? `${a.modelOverride.provider}/${a.modelOverride.model}` : 'auto',
    lastModel: a.lastChoice ? `${a.lastChoice.provider}/${a.lastChoice.model}` : null,
    todos: a.todos,
    usage: a.usage,
    context: a.contextInfo(),
    alwaysAllowed: [...a.alwaysAllowed],
    history: renderHistory(a.history),
    pending: [...pendingConfirms.entries()].filter(([, p]) => p.sessionId === a.sessionId).map(([id, p]) => ({ id, question: p.question, ...p.info })),
  };
}

// ------------------------------------------------------------ scheduler

const schedules = new ScheduleStore(HARNESS_HOME);
const scheduler = new Scheduler({
  store: schedules,
  log,
  runJob: (job, { signal }) =>
    runHeadless({
      prompt: job.prompt,
      cwd: job.cwd || defaultCwd,
      model: job.model,
      permissionMode: job.permissionMode,
      allow: job.allow,
      signal,
      onEvent: (e) => (e.type === 'media' ? emit(e) : null),
    }),
  onEvent: (e) => {
    emit(e);
    if (e.type === 'job_done' && e.notify) notify('Hexacore', `${e.name}: ${e.status === 'ok' ? 'ολοκληρώθηκε' : e.status}`);
  },
});

function schedulesView() {
  return {
    leader: scheduler.isLeader,
    startup: isStartupInstalled(),
    running: [...scheduler.running.keys()],
    jobs: schedules.list().map((j) => ({ ...j, description: safeDescribe(j.schedule) })),
  };
}

function safeDescribe(spec) {
  try {
    return describeSchedule(spec);
  } catch {
    return spec;
  }
}

// ------------------------------------------------------------ κατάσταση

function restartSoon() {
  const starter =
    `setTimeout(() => require('child_process').spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(SERVER_FILE)}], ` +
    `{ cwd: ${JSON.stringify(process.cwd())}, env: process.env, detached: true, stdio: 'ignore', windowsHide: true }).unref(), 2000);`;
  spawn(process.execPath, ['-e', starter], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  scheduler.stop();
  setTimeout(() => process.exit(0), 300);
}

function mediaView(cfg = loadConfig()) {
  const studio = new MediaStudio({ providers: cfg.providers, config: cfg.media });
  const settings = Object.fromEntries(MEDIA_KINDS.map((k) => [k, studio.available ? studio.settingsFor(k) : {}]));
  return { available: studio.available, provider: studio.provider?.name ?? null, outputDir: studio.outputDir, settings, defaults: MEDIA_DEFAULTS };
}

function status() {
  const cfg = loadConfig();
  return {
    version: VERSION,
    build: BUILD,
    stale: computeBuild() !== BUILD,
    hasProvider: Object.keys(cfg.providers).length > 0,
    providers: Object.keys(cfg.providers),
    keyProviders: KEY_PROVIDERS,
    models: cfg.catalog.map((m) => ({ id: `${m.provider}/${m.model}`, tier: m.tier, source: m.tierSource, price: m.price })),
    userModels: listUserModels(),
    permissionModes: PERMISSION_MODES.map((m) => ({ id: m, label: MODE_LABELS[m] })),
    permissions: cfg.permissions,
    defaults: { mode: cfg.defaults.mode ?? 'auto', permissionMode: cfg.defaults.permissionMode ?? 'default' },
    media: mediaView(cfg),
    mcp: mcpStatus(),
    busy: anyBusy(),
    cwd: defaultCwd,
    platform: process.platform,
  };
}

// ------------------------------------------------------------ HTTP βοηθητικά

function readJson(req, limit = 20_000_000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('Πολύ μεγάλο αίτημα'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('Μη έγκυρο JSON'));
      }
    });
    req.on('error', reject);
  });
}

function send(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

// Προστασία από άλλες σελίδες του browser: δεκτά μόνο τα Host/Origin του ίδιου του harness.
function isOwnRequest(req) {
  const host = req.headers.host ?? '';
  if (host !== `${HOST}:${PORT}` && host !== `localhost:${PORT}`) return false;
  const origin = req.headers.origin;
  if (origin && origin !== ORIGIN && origin !== `http://localhost:${PORT}`) return false;
  return true;
}

const STATIC = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };

function serveStatic(res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.slice(1);
  const full = path.resolve(PUBLIC, rel);
  if (!full.startsWith(PUBLIC + path.sep) || !fs.existsSync(full) || !fs.statSync(full).isFile()) return false;
  res.writeHead(200, { 'Content-Type': STATIC[path.extname(full)] ?? 'application/octet-stream', 'Cache-Control': 'no-cache' });
  res.end(fs.readFileSync(full));
  return true;
}

// Σερβίρει αρχείο πολυμέσων μόνο αν είναι καταχωρημένο στη Συλλογή (όχι οποιοδήποτε αρχείο του δίσκου).
function serveMedia(req, res, file) {
  const cfg = loadConfig();
  const studio = new MediaStudio({ providers: cfg.providers, config: cfg.media });
  const full = path.resolve(String(file ?? ''));
  const known = studio.list({ limit: 5000 }).some((e) => path.resolve(e.file) === full);
  if (!known || !fs.existsSync(full)) return send(res, 404, { error: 'Δεν βρέθηκε' });
  const ext = path.extname(full).slice(1).toLowerCase();
  const type = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg' }[ext] ?? 'application/octet-stream';
  const size = fs.statSync(full).size;
  const range = req.headers.range?.match(/bytes=(\d*)-(\d*)/);
  if (range) {
    const start = range[1] ? Number(range[1]) : 0;
    const end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    res.writeHead(206, { 'Content-Type': type, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1 });
    fs.createReadStream(full, { start, end }).pipe(res);
    return;
  }
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': size, 'Accept-Ranges': 'bytes' });
  fs.createReadStream(full).pipe(res);
}

function openPath(p) {
  const target = path.resolve(p);
  if (process.platform === 'win32') spawn('explorer.exe', [`/select,${target}`], { detached: true, stdio: 'ignore' }).unref();
  else if (process.platform === 'darwin') spawn('open', ['-R', target], { detached: true, stdio: 'ignore' }).unref();
  else spawn('xdg-open', [path.dirname(target)], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
}

function activeProvider(name) {
  const cfg = loadConfig();
  if (!cfg.providers[name]) throw new Error('Ο provider δεν είναι ενεργός. Βάλε πρώτα κλειδί στις Ρυθμίσεις.');
  return cfg.providers[name];
}

function bumpConfig() {
  configVersion++;
}

// ------------------------------------------------------------ routes

const server = http.createServer(async (req, res) => {
  if (!isOwnRequest(req)) return send(res, 403, { error: 'Μη επιτρεπτό αίτημα' });
  const url = new URL(req.url, ORIGIN);
  const p = url.pathname;

  try {
    if (req.method === 'GET') {
      if (!p.startsWith('/api/')) {
        if (serveStatic(res, p)) return;
        return send(res, 404, { error: 'Δεν βρέθηκε' });
      }
      if (p === '/api/status') return send(res, 200, status());
      if (p === '/api/models') return send(res, 200, { models: await listProviderModels(activeProvider(url.searchParams.get('provider') ?? '')) });
      if (p === '/api/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
        res.write(': ok\n\n');
        clients.add(res);
        const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
        req.on('close', () => {
          clearInterval(ping);
          clients.delete(res);
        });
        return;
      }
      if (p === '/api/sessions') {
        const stored = listSessions(undefined, { limit: 200 });
        const ids = new Set(stored.map((s) => s.id));
        const extra = [...live.values()].filter((s) => !ids.has(s.agent.sessionId) && s.agent.history.length).map((s) => ({ id: s.agent.sessionId, title: s.agent.title, updatedAt: new Date().toISOString(), source: 'chat', messages: 1 }));
        return send(res, 200, { sessions: [...extra, ...stored].map((s) => ({ ...s, busy: live.get(s.id)?.busy ?? false })) });
      }
      if (p === '/api/session') return send(res, 200, sessionView(getLive(url.searchParams.get('id'))));
      if (p === '/api/media') {
        const cfg = loadConfig();
        const studio = new MediaStudio({ providers: cfg.providers, config: cfg.media });
        return send(res, 200, { items: studio.list({ limit: 300 }), ...mediaView(cfg) });
      }
      if (p === '/api/media/file') return serveMedia(req, res, url.searchParams.get('path'));
      if (p === '/api/media/models') {
        const cfg = loadConfig();
        const studio = new MediaStudio({ providers: cfg.providers, config: cfg.media });
        return send(res, 200, { models: await studio.listModels(url.searchParams.get('kind')) });
      }
      if (p === '/api/keys') return send(res, 200, { keys: listApiKeys() });
      if (p === '/api/schedules') return send(res, 200, schedulesView());
      if (p === '/api/schedules/log') {
        const id = url.searchParams.get('id');
        return send(res, 200, { text: schedules.readRunLog(id, url.searchParams.get('file')) });
      }
      return send(res, 404, { error: 'Δεν βρέθηκε' });
    }

    if (req.method !== 'POST') return send(res, 405, { error: 'Μη επιτρεπτή μέθοδος' });
    if (!req.headers['content-type']?.startsWith('application/json')) return send(res, 415, { error: 'Απαιτείται application/json' });
    const body = await readJson(req);

    // ---- ρυθμίσεις ----
    if (p === '/api/key/delete') {
      if (!KEY_PROVIDERS.includes(body.provider)) return send(res, 400, { error: 'Άγνωστος provider.' });
      if (!deleteApiKey(body.provider)) return send(res, 404, { error: 'Δεν υπάρχει αποθηκευμένο κλειδί για αυτόν τον provider στις Ρυθμίσεις.' });
      bumpConfig();
      return send(res, 200, { ...status(), keys: listApiKeys() });
    }
    if (p === '/api/key') {
      const key = String(body.key ?? '').trim();
      if (!KEY_PROVIDERS.includes(body.provider) || !key) return send(res, 400, { error: 'Διάλεξε provider και βάλε κλειδί.' });
      saveApiKey(body.provider, key);
      bumpConfig();
      return send(res, 200, status());
    }
    if (p === '/api/models/add' || p === '/api/models/remove') {
      const provider = String(body.provider ?? '');
      const model = String(body.model ?? '').trim();
      if (p === '/api/models/add') {
        activeProvider(provider);
        const { tier, benchmark, params, price } = body;
        addUserModel({ provider, model, tier, benchmark, params, price });
      } else removeUserModel(provider, model);
      bumpConfig();
      return send(res, 200, status());
    }
    if (p === '/api/settings/media') {
      updateHomeConfig((data) => {
        const media = { ...(data.media ?? {}) };
        for (const k of MEDIA_KINDS) {
          if (!body[k]) continue;
          const entry = { ...(media[k] ?? {}) };
          for (const f of ['model', 'voice']) {
            if (body[k][f] === undefined) continue;
            const v = String(body[k][f]).trim();
            if (v) entry[f] = v;
            else delete entry[f];
          }
          media[k] = entry;
        }
        if (body.outputDir !== undefined) {
          const dir = String(body.outputDir).trim();
          if (dir) media.outputDir = dir;
          else delete media.outputDir;
        }
        if (body.provider !== undefined) {
          if (body.provider) media.provider = String(body.provider);
          else delete media.provider;
        }
        return { ...data, media };
      });
      bumpConfig();
      return send(res, 200, status());
    }
    if (p === '/api/settings/defaults') {
      updateHomeConfig((data) => {
        const defaults = { ...(data.defaults ?? {}) };
        if (body.permissionMode && PERMISSION_MODES.includes(body.permissionMode)) defaults.permissionMode = body.permissionMode;
        if (body.mode && ['auto', 'fast', 'balanced', 'strong'].includes(body.mode)) defaults.mode = body.mode;
        return { ...data, defaults };
      });
      bumpConfig();
      return send(res, 200, status());
    }
    if (p === '/api/settings/permissions') {
      const clean = (list) => (Array.isArray(list) ? list.map((s) => String(s).trim()).filter(Boolean).slice(0, 100) : undefined);
      updateHomeConfig((data) => ({ ...data, permissions: { allow: clean(body.allow) ?? data.permissions?.allow ?? [], deny: clean(body.deny) ?? data.permissions?.deny ?? [] } }));
      bumpConfig();
      return send(res, 200, status());
    }

    // ---- συνομιλίες ----
    if (p === '/api/sessions/new') {
      const s = newLiveSession({ cwd: body.cwd && fs.existsSync(body.cwd) ? path.resolve(body.cwd) : defaultCwd });
      if (!s) return send(res, 400, { error: 'Δεν υπάρχει API key. Βάλε ένα από τις Ρυθμίσεις.' });
      return send(res, 200, sessionView(s));
    }
    if (p === '/api/sessions/delete') {
      const id = String(body.id ?? '');
      if (live.get(id)?.busy) return send(res, 409, { error: 'Η συνομιλία δουλεύει ακόμα.' });
      live.delete(id);
      deleteSession(id);
      return send(res, 200, { ok: true });
    }
    if (p === '/api/sessions/rename') {
      const s = live.get(String(body.id));
      if (s) s.agent.title = String(body.title ?? '').slice(0, 120);
      try {
        renameSession(String(body.id), String(body.title ?? ''));
      } catch {
        // δεν έχει αποθηκευτεί ακόμα
      }
      return send(res, 200, { ok: true });
    }
    if (p === '/api/chat') {
      const text = String(body.text ?? '').trim();
      if (!text) return send(res, 400, { error: 'Κενό μήνυμα' });
      const s = getLive(body.sessionId, { create: true });
      if (!s) return send(res, 400, { error: 'Δεν υπάρχει API key. Βάλε ένα από τις Ρυθμίσεις.' });
      if (s.busy) return send(res, 409, { error: 'Περίμενε την τρέχουσα απάντηση ή πάτα Διακοπή.' });
      const images = (Array.isArray(body.images) ? body.images : [])
        .filter((i) => /^image\/(png|jpeg|webp|gif)$/.test(i?.mediaType) && typeof i.data === 'string')
        .slice(0, 6);
      s.busy = true;
      const id = s.agent.sessionId;
      send(res, 202, { ok: true, sessionId: id });
      emit({ sessionId: id, type: 'busy', busy: true });
      s.agent
        .run(text, { images })
        .catch((err) => {
          log(err.stack);
          emit({ sessionId: id, type: 'error', text: redact(err.message) });
        })
        .finally(() => {
          s.busy = false;
          emit({ sessionId: id, type: 'done', usage: s.agent.usage, context: s.agent.contextInfo(), title: s.agent.title });
        });
      return;
    }
    if (p === '/api/stop') {
      const s = live.get(String(body.sessionId));
      s?.agent.abort();
      for (const [id, pc] of pendingConfirms) if (pc.sessionId === body.sessionId) pc.finish('n');
      return send(res, 200, { ok: true });
    }
    if (p === '/api/confirm') {
      const pc = pendingConfirms.get(String(body.id));
      if (!pc) return send(res, 404, { error: 'Δεν υπάρχει εκκρεμής έγκριση' });
      pc.finish(['y', 'a', 'n'].includes(body.answer) ? body.answer : 'n');
      return send(res, 200, { ok: true });
    }
    if (p === '/api/session/settings') {
      const s = getLive(body.sessionId, { create: true });
      if (!s) return send(res, 400, { error: 'Δεν υπάρχει API key.' });
      const a = s.agent;
      if (body.permissionMode !== undefined) a.setPermissionMode(body.permissionMode);
      if (body.computerEnabled !== undefined) {
        if (body.computerEnabled && !a.computer) return send(res, 400, { error: 'Το computer use είναι απενεργοποιημένο στις ρυθμίσεις.' });
        a.computerEnabled = !!body.computerEnabled;
        if (!a.computerEnabled) a.alwaysAllowed.delete('computer_action');
      }
      if (body.model !== undefined) {
        if (!body.model || body.model === 'auto') a.modelOverride = null;
        else {
          const hit = findModel(a.catalog, String(body.model));
          if (!hit) return send(res, 400, { error: 'Το μοντέλο δεν υπάρχει στον κατάλογο.' });
          a.modelOverride = hit;
        }
      }
      if (body.mode && ['auto', 'fast', 'balanced', 'strong'].includes(body.mode)) a.mode = body.mode;
      if (body.cwd !== undefined) {
        if (s.busy) return send(res, 409, { error: 'Περίμενε να τελειώσει η απάντηση.' });
        const dir = path.resolve(String(body.cwd));
        if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return send(res, 400, { error: 'Ο φάκελος δεν υπάρχει.' });
        a.cwd = dir;
      }
      if (body.resetAllowed) a.alwaysAllowed.clear();
      return send(res, 200, sessionView(s));
    }
    if (p === '/api/compact') {
      const s = getLive(body.sessionId);
      if (s.busy) return send(res, 409, { error: 'Περίμενε να τελειώσει η απάντηση.' });
      s.busy = true;
      try {
        const r = await s.agent.compact({});
        return send(res, 200, { ...sessionView(s), summarized: r.summarized });
      } finally {
        s.busy = false;
      }
    }

    // ---- Studio πολυμέσων: ο χρήστης πατά το κουμπί, άρα αυτό είναι η έγκριση ----
    if (p === '/api/media/generate') {
      const cfg = loadConfig();
      const studio = new MediaStudio({ providers: cfg.providers, config: cfg.media });
      if (!studio.available) return send(res, 400, { error: 'Βάλε κλειδί OpenRouter (ή OpenAI) στις Ρυθμίσεις.' });
      const kind = String(body.kind);
      const jobId = /^[a-z0-9-]{4,40}$/.test(String(body.jobId ?? '')) ? String(body.jobId) : crypto.randomBytes(4).toString('hex');
      const prompt = String(body.prompt ?? '').trim();
      if (!prompt) return send(res, 400, { error: 'Γράψε περιγραφή.' });
      const model = String(body.model ?? '').trim() || undefined;
      const tasks = {
        image: () => studio.generateImage({ prompt, model, aspectRatio: body.aspectRatio || undefined, resolution: body.resolution || undefined, n: Math.min(Math.max(Number(body.n) || 1, 1), 4) }),
        video: () => studio.generateVideo({ prompt, model, duration: body.duration || undefined, resolution: body.resolution || undefined, aspectRatio: body.aspectRatio || undefined, generateAudio: body.generateAudio, onProgress: (t) => emit({ type: 'media_progress', jobId, text: t }) }),
        speech: () => studio.generateSpeech({ text: prompt, model, voice: String(body.voice ?? '').trim() || undefined }),
        audio: () => studio.generateAudio({ prompt, model, voice: String(body.voice ?? '').trim() || undefined }),
      };
      if (!tasks[kind]) return send(res, 400, { error: 'Άγνωστο είδος.' });
      send(res, 202, { jobId });
      emit({ type: 'media_progress', jobId, text: 'Ξεκίνησε…' });
      tasks[kind]()
        .then((r) => {
          for (const f of r.files) emit({ type: 'media', jobId, file: f.file, kind: f.kind, mediaType: f.mediaType, model: f.model, prompt: f.prompt, costUsd: f.costUsd });
          emit({ type: 'media_done', jobId, ok: true, costUsd: r.costUsd ?? null });
        })
        .catch((err) => {
          log(err.stack);
          emit({ type: 'media_done', jobId, ok: false, error: redact(err.message) });
        });
      return;
    }
    if (p === '/api/media/open') {
      const cfg = loadConfig();
      const studio = new MediaStudio({ providers: cfg.providers, config: cfg.media });
      const target = body.path ? path.resolve(String(body.path)) : studio.outputDir;
      const known = !body.path || studio.list({ limit: 5000 }).some((e) => path.resolve(e.file) === target);
      if (!known) return send(res, 404, { error: 'Δεν βρέθηκε' });
      fs.mkdirSync(studio.outputDir, { recursive: true });
      openPath(target);
      return send(res, 200, { ok: true });
    }

    // ---- προγραμματισμένες εργασίες ----
    if (p === '/api/schedules/create') {
      parseSchedule(body.schedule);
      const job = schedules.create({
        name: body.name,
        schedule: body.schedule,
        prompt: body.prompt,
        cwd: body.cwd && fs.existsSync(body.cwd) ? path.resolve(body.cwd) : defaultCwd,
        model: body.model && body.model !== 'auto' ? body.model : null,
        permissionMode: body.permissionMode ?? 'default',
        allow: Array.isArray(body.allow) ? body.allow : String(body.allow ?? '').split(',').map((s) => s.trim()).filter(Boolean),
        catchUp: !!body.catchUp,
        notify: body.notify !== false,
        timeoutMinutes: body.timeoutMinutes,
      });
      emit({ type: 'schedules' });
      return send(res, 200, { job, ...schedulesView() });
    }
    if (p === '/api/schedules/update') {
      const patch = {};
      for (const k of ['name', 'schedule', 'prompt', 'cwd', 'permissionMode', 'enabled', 'catchUp', 'notify', 'timeoutMinutes']) if (body[k] !== undefined) patch[k] = body[k];
      if (body.allow !== undefined) patch.allow = Array.isArray(body.allow) ? body.allow : String(body.allow).split(',').map((s) => s.trim()).filter(Boolean);
      if (patch.schedule) parseSchedule(patch.schedule);
      schedules.update(String(body.id), patch);
      emit({ type: 'schedules' });
      return send(res, 200, schedulesView());
    }
    if (p === '/api/schedules/delete') {
      scheduler.cancel(String(body.id));
      schedules.remove(String(body.id));
      emit({ type: 'schedules' });
      return send(res, 200, schedulesView());
    }
    if (p === '/api/schedules/run') {
      const id = String(body.id);
      schedules.get(id);
      scheduler.runNow(id).catch((err) => log(err.stack));
      return send(res, 202, { ok: true });
    }
    if (p === '/api/schedules/cancel') {
      return send(res, 200, { ok: scheduler.cancel(String(body.id)) });
    }
    if (p === '/api/schedules/preview') {
      const { nextRun } = await import('./scheduler.js');
      const parsed = parseSchedule(body.schedule);
      const times = [];
      let from = Date.now();
      for (let i = 0; i < 3; i++) {
        const t = nextRun(parsed, from);
        if (!t) break;
        times.push(t);
        from = t;
        if (parsed.type === 'at') break;
      }
      return send(res, 200, { description: describeSchedule(body.schedule), next: times });
    }
    if (p === '/api/startup') {
      return send(res, 200, { message: body.install ? installStartup() : uninstallStartup(), ...schedulesView() });
    }

    if (p === '/api/restart') {
      if (anyBusy()) return send(res, 409, { error: 'Περίμενε να τελειώσει η τρέχουσα απάντηση.' });
      send(res, 200, { ok: true });
      restartSoon();
      return;
    }
    if (p === '/api/shutdown') {
      send(res, 200, { ok: true });
      scheduler.stop();
      setTimeout(() => process.exit(0), 100);
      return;
    }
    // Συμβατότητα με την παλιά σελίδα.
    if (p === '/api/clear') return send(res, 200, { ok: true });

    return send(res, 404, { error: 'Δεν βρέθηκε' });
  } catch (err) {
    log(err.stack);
    return send(res, 400, { error: redact(err.message) });
  }
});

process.on('uncaughtException', (err) => log(err.stack));
process.on('unhandledRejection', (err) => log(err?.stack ?? String(err)));
// Αν η θύρα είναι πιασμένη από παλιότερη έκδοση του Hexacore (π.χ. έκλεισε το παράθυρο αλλά ο
// κρυφός server έμεινε ανοιχτός μετά από ενημέρωση), της ζητάμε να κλείσει και παίρνουμε τη θέση της.
async function takeOver() {
  let info = null;
  try {
    const r = await fetch(`${ORIGIN}/api/status`, { signal: AbortSignal.timeout(3000) });
    info = r.ok ? await r.json() : null;
  } catch {
    info = null;
  }
  if (!info) return { action: 'foreign' }; // κάτι άλλο, όχι Hexacore
  if (info.build === BUILD) return { action: 'same' };
  if (info.busy) return { action: 'busy' };
  try {
    await fetch(`${ORIGIN}/api/shutdown`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(3000) });
  } catch {
    // κλείνει ενώ απαντά
  }
  return { action: 'replaced', from: info.version ?? '?' };
}

let listenAttempts = 0;
server.on('error', async (err) => {
  if (err.code === 'EADDRINUSE' && listenAttempts === 0) {
    listenAttempts++;
    const r = await takeOver();
    if (r.action === 'same') {
      log('Τρέχει ήδη η ίδια έκδοση. Κλείνω.');
      if (process.stdout.isTTY) console.log(`Το Hexacore τρέχει ήδη: ${ORIGIN}`);
      process.exit(0);
    }
    if (r.action === 'replaced') {
      log(`Αντικατάσταση παλιού server (έκδοση ${r.from}).`);
      return retryListen();
    }
    const why = r.action === 'busy' ? 'ο παλιός server απαντά ακόμα σε μήνυμα· ξαναδοκίμασε σε λίγο' : 'τη χρησιμοποιεί άλλο πρόγραμμα';
    log(`Η θύρα ${PORT} είναι πιασμένη: ${why}.`);
    console.error(`Η θύρα ${PORT} είναι πιασμένη: ${why}.`);
    process.exit(1);
  }
  if (err.code === 'EADDRINUSE' && listenAttempts < 25) {
    listenAttempts++;
    return retryListen();
  }
  log(`Σφάλμα εκκίνησης: ${err.message}`);
  if (err.code === 'EADDRINUSE') console.error(`Η θύρα ${PORT} χρησιμοποιείται ήδη. Άνοιξε ${ORIGIN}`);
  process.exit(1);
});

function retryListen() {
  setTimeout(() => server.listen(PORT, HOST), 200);
}

server.on('listening', () => {
  log(`Ακούει στο ${ORIGIN} (build ${BUILD})`);
  if (process.stdout.isTTY) console.log(`Hexacore dashboard: ${ORIGIN}`);
});
server.listen(PORT, HOST);

// MCP και scheduler ξεκινούν μετά το listen, ώστε το παράθυρο να ανοίγει αμέσως.
ensureMcp(loadConfig(), { log })
  .then((r) => {
    mcpTools = r.tools;
    bumpConfig();
  })
  .catch((err) => log(err.stack));
if (process.env.HARNESS_NO_SCHEDULER !== '1') scheduler.start();

// Τα benchmarks ανανεώνονται στο παρασκήνιο. Αν το δίκτυο αποτύχει, ξαναδοκιμάζει μερικές φορές.
async function updateBenchmarks(attempt = 1) {
  const { updated, error } = await refreshBenchmarks(HARNESS_HOME, { timeoutMs: 60_000 });
  if (error) {
    log(`Benchmarks (προσπάθεια ${attempt}): ${error}`);
    if (attempt < 4) setTimeout(() => updateBenchmarks(attempt + 1), attempt * 15_000).unref();
    return;
  }
  if (updated) bumpConfig();
}
updateBenchmarks().catch((err) => log(err.stack));
void readHomeConfig;
