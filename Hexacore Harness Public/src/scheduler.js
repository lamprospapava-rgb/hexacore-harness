// Προγραμματισμένες εργασίες: ο agent τρέχει μόνος του σε συγκεκριμένες ώρες.
// Μορφές χρονοδιαγράμματος:
//   cron 5 πεδίων       "0 8 * * 1-5"   (λεπτό ώρα ημέρα μήνας ημέρα-εβδομάδας, τοπική ώρα)
//   every <n><m|h|d>    "every 30m"
//   daily HH:MM         "daily 08:30"
//   weekdays HH:MM      "weekdays 09:00"
//   hourly              "hourly"
//   at <ημερομηνία>     "at 2026-12-24T09:00"  (μία φορά)
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { harnessHome } from './config.js';
import { redact } from './redact.js';

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const DAYS = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };

function parseField(raw, min, max, names = {}) {
  const values = new Set();
  for (const part of raw.toLowerCase().split(',')) {
    const [range, stepRaw] = part.split('/');
    const step = stepRaw === undefined ? 1 : Number(stepRaw);
    if (!Number.isInteger(step) || step < 1) throw new Error(`Άκυρο βήμα "${part}"`);
    const val = (s) => {
      const v = names[s] ?? Number(s);
      if (!Number.isInteger(v)) throw new Error(`Άκυρη τιμή "${s}"`);
      return v;
    };
    let lo;
    let hi;
    if (range === '*') [lo, hi] = [min, max];
    else if (range.includes('-')) [lo, hi] = range.split('-').map(val);
    else {
      lo = val(range);
      hi = stepRaw === undefined ? lo : max;
    }
    if (lo < min || hi > max || lo > hi) throw new Error(`Εκτός ορίων "${part}" (${min}-${max})`);
    for (let v = lo; v <= hi; v += step) values.add(v);
  }
  return values;
}

export function parseCron(expr) {
  const parts = String(expr).trim().split(/\s+/);
  if (parts.length !== 5) throw new Error('Το cron θέλει 5 πεδία: λεπτό ώρα ημέρα μήνας ημέρα-εβδομάδας');
  const dow = parseField(parts[4], 0, 7, DAYS);
  if (dow.has(7)) {
    dow.delete(7);
    dow.add(0);
  }
  return {
    minute: parseField(parts[0], 0, 59),
    hour: parseField(parts[1], 0, 23),
    dom: parseField(parts[2], 1, 31),
    month: parseField(parts[3], 1, 12, MONTHS),
    dow,
    domAny: parts[2] === '*',
    dowAny: parts[4] === '*',
  };
}

// Μετατρέπει όλες τις μορφές σε κανονική περιγραφή.
export function parseSchedule(spec) {
  const s = String(spec ?? '').trim();
  if (!s) throw new Error('Κενό χρονοδιάγραμμα');
  let m;
  if ((m = s.match(/^every\s+(\d+)\s*(m|min|h|d)$/i))) {
    const n = Number(m[1]);
    const unit = m[2].toLowerCase();
    const ms = n * (unit.startsWith('m') ? 60_000 : unit === 'h' ? 3_600_000 : 86_400_000);
    if (ms < 60_000) throw new Error('Το ελάχιστο διάστημα είναι 1 λεπτό');
    return { type: 'every', ms, spec: s };
  }
  if ((m = s.match(/^at\s+(.+)$/i))) {
    const t = new Date(m[1]);
    if (Number.isNaN(t.getTime())) throw new Error(`Άκυρη ημερομηνία "${m[1]}"`);
    return { type: 'at', time: t.getTime(), spec: s };
  }
  if (/^hourly$/i.test(s)) return { type: 'cron', cron: parseCron('0 * * * *'), spec: s };
  if ((m = s.match(/^(daily|weekdays)\s+(\d{1,2}):(\d{2})$/i))) {
    const [hh, mm] = [Number(m[2]), Number(m[3])];
    if (hh > 23 || mm > 59) throw new Error('Άκυρη ώρα');
    const days = m[1].toLowerCase() === 'daily' ? '*' : '1-5';
    return { type: 'cron', cron: parseCron(`${mm} ${hh} * * ${days}`), spec: s };
  }
  return { type: 'cron', cron: parseCron(s), spec: s };
}

function cronMatchesDay(c, d) {
  const domOk = c.dom.has(d.getDate());
  const dowOk = c.dow.has(d.getDay());
  if (c.domAny && c.dowAny) return true;
  if (c.domAny) return dowOk;
  if (c.dowAny) return domOk;
  return domOk || dowOk; // όπως στο κλασικό cron
}

// Επόμενη εκτέλεση μετά το `from` (ms). null αν δεν υπάρχει (π.χ. "at" στο παρελθόν).
export function nextRun(spec, from = Date.now(), { lastRunAt = null } = {}) {
  const sched = typeof spec === 'string' ? parseSchedule(spec) : spec;
  if (sched.type === 'at') return sched.time > from && !lastRunAt ? sched.time : null;
  if (sched.type === 'every') return (lastRunAt ? Math.max(lastRunAt + sched.ms, from) : from + sched.ms);
  const c = sched.cron;
  const d = new Date(from);
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() + 1);
  const limit = from + 400 * 86_400_000;
  while (d.getTime() < limit) {
    if (!c.month.has(d.getMonth() + 1)) {
      d.setMonth(d.getMonth() + 1, 1);
      d.setHours(0, 0, 0, 0);
      continue;
    }
    if (!cronMatchesDay(c, d)) {
      d.setDate(d.getDate() + 1);
      d.setHours(0, 0, 0, 0);
      continue;
    }
    if (!c.hour.has(d.getHours())) {
      d.setHours(d.getHours() + 1, 0, 0, 0);
      continue;
    }
    if (!c.minute.has(d.getMinutes())) {
      d.setMinutes(d.getMinutes() + 1, 0, 0);
      continue;
    }
    return d.getTime();
  }
  return null;
}

export function describeSchedule(spec) {
  const s = parseSchedule(spec);
  if (s.type === 'every') {
    const min = s.ms / 60_000;
    return min % 1440 === 0 ? `κάθε ${min / 1440} ημέρα/ες` : min % 60 === 0 ? `κάθε ${min / 60} ώρα/ες` : `κάθε ${min} λεπτά`;
  }
  if (s.type === 'at') return `μία φορά, ${new Date(s.time).toLocaleString('el-GR')}`;
  let m;
  if (/^hourly$/i.test(s.spec)) return 'κάθε ώρα';
  if ((m = s.spec.match(/^daily\s+(\d{1,2}):(\d{2})$/i))) return `κάθε μέρα ${m[1].padStart(2, '0')}:${m[2]}`;
  if ((m = s.spec.match(/^weekdays\s+(\d{1,2}):(\d{2})$/i))) return `Δευτέρα-Παρασκευή ${m[1].padStart(2, '0')}:${m[2]}`;
  return `cron ${s.spec}`;
}

// ------------------------------------------------------------------ αποθήκη

const storeFile = (home) => path.join(home, 'schedules.json');
const runsDir = (home, id) => path.join(home, 'runs', id);
const JOB_ID = /^[a-z0-9-]{4,40}$/;

export class ScheduleStore {
  constructor(home = harnessHome()) {
    this.home = home;
  }

  #read() {
    try {
      return JSON.parse(fs.readFileSync(storeFile(this.home), 'utf8'));
    } catch {
      return { jobs: [] };
    }
  }

  #write(data) {
    fs.mkdirSync(this.home, { recursive: true });
    const file = storeFile(this.home);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, file);
  }

  list() {
    return this.#read().jobs;
  }

  get(id) {
    const job = this.list().find((j) => j.id === id);
    if (!job) throw new Error(`Δεν υπάρχει εργασία ${id}`);
    return job;
  }

  create({ name, schedule, prompt, cwd, model = null, permissionMode = 'default', allow = [], enabled = true, catchUp = false, timeoutMinutes = 30, notify = true }) {
    if (!prompt?.trim()) throw new Error('Λείπουν οι οδηγίες (prompt) της εργασίας.');
    const parsed = parseSchedule(schedule);
    if (!['default', 'acceptEdits', 'plan', 'bypass'].includes(permissionMode)) throw new Error(`Άκυρο permission mode "${permissionMode}"`);
    const now = Date.now();
    const job = {
      id: crypto.randomBytes(4).toString('hex'),
      name: String(name || prompt).replace(/\s+/g, ' ').trim().slice(0, 80),
      schedule: parsed.spec,
      prompt: prompt.trim(),
      cwd,
      model,
      permissionMode,
      allow: (allow ?? []).map(String),
      enabled: !!enabled,
      catchUp: !!catchUp,
      timeoutMinutes: Math.min(Math.max(Number(timeoutMinutes) || 30, 1), 240),
      notify: !!notify,
      createdAt: new Date(now).toISOString(),
      nextRunAt: nextRun(parsed, now),
      lastRunAt: null,
      lastStatus: null,
      runs: [],
    };
    const data = this.#read();
    data.jobs.push(job);
    this.#write(data);
    return job;
  }

  update(id, patch) {
    const data = this.#read();
    const job = data.jobs.find((j) => j.id === id);
    if (!job) throw new Error(`Δεν υπάρχει εργασία ${id}`);
    const allowed = ['name', 'schedule', 'prompt', 'cwd', 'model', 'permissionMode', 'allow', 'enabled', 'catchUp', 'timeoutMinutes', 'notify'];
    for (const k of allowed) if (patch[k] !== undefined) job[k] = patch[k];
    if (patch.schedule !== undefined || patch.enabled !== undefined) {
      job.schedule = parseSchedule(job.schedule).spec;
      job.nextRunAt = job.enabled ? nextRun(job.schedule, Date.now(), { lastRunAt: job.lastRunAt }) : null;
    }
    this.#write(data);
    return job;
  }

  remove(id) {
    const data = this.#read();
    const before = data.jobs.length;
    data.jobs = data.jobs.filter((j) => j.id !== id);
    this.#write(data);
    return data.jobs.length < before;
  }

  // Καταγράφει μια εκτέλεση: αρχείο log και σύνοψη στη δουλειά.
  recordRun(id, { startedAt, finishedAt, status, text, transcript, costUsd, sessionId }) {
    if (!JOB_ID.test(id)) throw new Error('Άκυρο id');
    const dir = runsDir(this.home, id);
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date(startedAt).toISOString().replace(/[:.]/g, '-');
    const logFile = path.join(dir, `${stamp}.md`);
    const doc = [
      `# Εκτέλεση ${id}`,
      '',
      `- Έναρξη: ${new Date(startedAt).toISOString()}`,
      `- Λήξη: ${new Date(finishedAt).toISOString()}`,
      `- Κατάσταση: ${status}`,
      costUsd ? `- Κόστος: $${costUsd.toFixed(4)}` : null,
      '',
      '## Αποτέλεσμα',
      '',
      text || '(χωρίς απάντηση)',
      '',
      '## Καταγραφή',
      '',
      '```',
      transcript || '',
      '```',
      '',
    ]
      .filter((l) => l !== null)
      .join('\n');
    fs.writeFileSync(logFile, redact(doc), 'utf8');
    const data = this.#read();
    const job = data.jobs.find((j) => j.id === id);
    if (job) {
      job.lastRunAt = finishedAt;
      job.lastStatus = status;
      job.runs = [{ startedAt, finishedAt, status, logFile, sessionId, summary: redact(String(text ?? '').slice(0, 300)) }, ...(job.runs ?? [])].slice(0, 30);
      const parsed = parseSchedule(job.schedule);
      job.nextRunAt = job.enabled ? nextRun(parsed, Date.now(), { lastRunAt: startedAt }) : null;
      if (parsed.type === 'at') job.enabled = false;
      this.#write(data);
    }
    return logFile;
  }

  readRunLog(id, logFile) {
    const dir = path.resolve(runsDir(this.home, id));
    const full = path.resolve(logFile);
    if (!full.startsWith(dir + path.sep)) throw new Error('Μη επιτρεπτή διαδρομή');
    return fs.readFileSync(full, 'utf8');
  }

  // Μετά από χρόνο εκτός λειτουργίας: οι χαμένες εκτελέσεις δεν τρέχουν μαζικά.
  reconcile(now = Date.now(), graceMs = 2 * 60_000) {
    const data = this.#read();
    const due = [];
    let changed = false;
    for (const job of data.jobs) {
      if (!job.enabled || !job.nextRunAt || job.nextRunAt > now - graceMs) continue;
      if (job.catchUp) due.push(job.id);
      job.nextRunAt = job.catchUp ? now : nextRun(job.schedule, now);
      if (!job.nextRunAt) {
        job.enabled = false; // "at" που χάθηκε
        job.lastStatus = 'missed';
      }
      changed = true;
    }
    if (changed) this.#write(data);
    return due;
  }
}

// ------------------------------------------------------------------ ο scheduler

const LOCK_STALE_MS = 90_000;

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

export class Scheduler {
  // runJob(job, { signal }) → Promise<{ status, text, transcript, costUsd, sessionId }>
  constructor({ store = new ScheduleStore(), runJob, onEvent = () => {}, tickMs = 15_000, log = () => {} } = {}) {
    this.store = store;
    this.runJob = runJob;
    this.onEvent = onEvent;
    this.tickMs = tickMs;
    this.log = log;
    this.running = new Map(); // id → AbortController
    this.timer = null;
    this.lockFile = path.join(store.home, 'scheduler.lock');
  }

  // Μόνο ένας scheduler ανά υπολογιστή: όποιος κρατά το lock.
  #acquireLock() {
    try {
      const lock = JSON.parse(fs.readFileSync(this.lockFile, 'utf8'));
      const fresh = Date.now() - lock.heartbeat < LOCK_STALE_MS;
      if (lock.pid !== process.pid && fresh && pidAlive(lock.pid)) return false;
    } catch {
      // δεν υπάρχει lock
    }
    fs.mkdirSync(path.dirname(this.lockFile), { recursive: true });
    fs.writeFileSync(this.lockFile, JSON.stringify({ pid: process.pid, heartbeat: Date.now() }));
    return true;
  }

  get isLeader() {
    return this.leader === true;
  }

  start() {
    if (this.timer) return;
    this.store.reconcile();
    const tick = () => this.tick().catch((err) => this.log(`scheduler: ${err.stack ?? err}`));
    this.timer = setInterval(tick, this.tickMs);
    this.timer.unref?.();
    tick();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
    for (const c of this.running.values()) c.abort();
    try {
      const lock = JSON.parse(fs.readFileSync(this.lockFile, 'utf8'));
      if (lock.pid === process.pid) fs.rmSync(this.lockFile, { force: true });
    } catch {
      // τίποτα
    }
  }

  async tick(now = Date.now()) {
    this.leader = this.#acquireLock();
    if (!this.leader) return [];
    const started = [];
    for (const job of this.store.list()) {
      if (!job.enabled || !job.nextRunAt || job.nextRunAt > now || this.running.has(job.id)) continue;
      started.push(job.id);
      this.runNow(job.id).catch((err) => this.log(`job ${job.id}: ${err.stack ?? err}`));
    }
    return started;
  }

  async runNow(id) {
    if (this.running.has(id)) throw new Error('Η εργασία τρέχει ήδη.');
    const job = this.store.get(id);
    const controller = new AbortController();
    this.running.set(id, controller);
    const startedAt = Date.now();
    const timeout = setTimeout(() => controller.abort(), job.timeoutMinutes * 60_000);
    // Η επόμενη εκτέλεση υπολογίζεται αμέσως, ώστε ένα tick στη διάρκεια να μην την ξαναξεκινήσει.
    if (job.enabled) this.store.update(id, { enabled: true });
    this.onEvent({ type: 'job_start', id, name: job.name });
    let result;
    try {
      result = await this.runJob(job, { signal: controller.signal });
    } catch (err) {
      result = { status: controller.signal.aborted ? 'timeout' : 'error', text: `Σφάλμα: ${err.message}`, transcript: '' };
    } finally {
      clearTimeout(timeout);
      this.running.delete(id);
    }
    const logFile = this.store.recordRun(id, { startedAt, finishedAt: Date.now(), ...result });
    this.onEvent({ type: 'job_done', id, name: job.name, status: result.status, logFile, summary: String(result.text ?? '').slice(0, 300), notify: job.notify });
    return { ...result, logFile };
  }

  cancel(id) {
    const c = this.running.get(id);
    if (!c) return false;
    c.abort();
    return true;
  }
}
