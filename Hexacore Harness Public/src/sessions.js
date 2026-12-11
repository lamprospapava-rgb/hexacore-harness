// Αποθήκευση συνομιλιών: ένα JSON αρχείο ανά συνεδρία στο ~/.harness/sessions.
// Επιτρέπει /resume στο τερματικό και τη λίστα συνομιλιών στο dashboard.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { harnessHome } from './config.js';

const dirOf = (home = harnessHome()) => path.join(home, 'sessions');
const ID_RE = /^[a-z0-9-]{6,64}$/i;

export function newSessionId() {
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12);
  return `${stamp}-${crypto.randomBytes(3).toString('hex')}`;
}

function fileOf(id, home) {
  if (!ID_RE.test(String(id))) throw new Error(`Άκυρο id συνεδρίας: ${id}`);
  return path.join(dirOf(home), `${id}.json`);
}

// Τίτλος από το πρώτο μήνυμα του χρήστη.
export function titleFrom(history) {
  const first = history.find((m) => m.role === 'user' && typeof m.content === 'string' && !m.synthetic);
  if (!first) return 'Νέα συνομιλία';
  const line = first.content.replace(/\s+/g, ' ').trim();
  return line.length > 60 ? `${line.slice(0, 57)}…` : line || 'Νέα συνομιλία';
}

// Οι εικόνες (base64) δεν αποθηκεύονται: πιάνουν πολύ χώρο και δεν χρειάζονται για τη συνέχεια.
function slim(history) {
  return history.map((m) => (m.images?.length ? { ...m, images: undefined, content: `${m.content ?? ''}\n[εικόνα δεν αποθηκεύτηκε]` } : m));
}

export function saveSession(session, home) {
  const dir = dirOf(home);
  fs.mkdirSync(dir, { recursive: true });
  const data = {
    id: session.id,
    title: session.title || titleFrom(session.history ?? []),
    createdAt: session.createdAt ?? new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    cwd: session.cwd,
    model: session.model ?? null,
    permissionMode: session.permissionMode ?? 'default',
    todos: session.todos ?? [],
    usage: session.usage ?? { input: 0, output: 0, costUsd: 0 },
    source: session.source ?? 'chat',
    history: slim(session.history ?? []),
  };
  const file = fileOf(session.id, home);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
  fs.renameSync(tmp, file);
  return data;
}

export function loadSession(id, home) {
  const file = fileOf(id, home);
  if (!fs.existsSync(file)) throw new Error(`Δεν βρέθηκε η συνεδρία ${id}`);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function listSessions(home, { limit = 100 } = {}) {
  const dir = dirOf(home);
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.json')) continue;
    try {
      const d = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      out.push({
        id: d.id,
        title: d.title,
        updatedAt: d.updatedAt,
        createdAt: d.createdAt,
        cwd: d.cwd,
        source: d.source ?? 'chat',
        messages: (d.history ?? []).filter((m) => m.role === 'user' && !m.synthetic).length,
      });
    } catch {
      // χαλασμένο αρχείο: αγνοείται
    }
  }
  return out.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))).slice(0, limit);
}

export function deleteSession(id, home) {
  const file = fileOf(id, home);
  if (fs.existsSync(file)) fs.unlinkSync(file);
}

export function renameSession(id, title, home) {
  const data = loadSession(id, home);
  data.title = String(title).trim().slice(0, 120) || data.title;
  fs.writeFileSync(fileOf(id, home), JSON.stringify(data), 'utf8');
  return data;
}
