// Εργαλεία που βλέπει το μοντέλο. Τα risky εργαλεία ζητούν έγκριση πριν εκτελεστούν (εκτός αν --yes).
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { harnessHome } from './config.js';

const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next']);
const MAX_READ = 200_000;
const MAX_OUT = 20_000;
const MAX_FETCH = 2_000_000; // όριο λήψης για web_fetch, ώστε μια μεγάλη σελίδα να μη γεμίζει τη μνήμη

// Διαβάζει το σώμα μιας απάντησης μέχρι `limit` bytes και σταματά εκεί.
async function readLimited(res, limit) {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  let truncated = false;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
    if (size >= limit) {
      truncated = true;
      await reader.cancel();
      break;
    }
  }
  const text = Buffer.concat(chunks.map((c) => Buffer.from(c))).subarray(0, limit).toString('utf8');
  return truncated ? `${text}\n[κομμένο: η σελίδα ξεπερνά τα ${limit} bytes]` : text;
}

// Αρχεία και φάκελοι που δεν δίνονται ποτέ στο μοντέλο: κλειδιά, ρυθμίσεις και ιδιωτικά κλειδιά SSH/TLS.
const SECRET_NAME =
  /^\.env(\..*)?$|^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$|\.(pem|key|p12|pfx|jks|keystore)$|^credentials(\..*)?$|^\.(netrc|npmrc|pypirc|pgpass|git-credentials)$|^secrets?\.(json|ya?ml|env|txt)$|^tokens?\.(json|txt)$|^harness\.config\.json$/i; // το harness.config.json του φακέλου μπορεί να έχει apiKey
const SECRET_DIRS = new Set(['.ssh', '.aws', '.gnupg', '.kube', '.docker']);
const WIN = process.platform === 'win32';
const norm = (s) => (WIN ? s.toLowerCase() : s); // τα Windows δεν διακρίνουν πεζά/κεφαλαία

// Η πραγματική διαδρομή (ακολουθεί symlinks/junctions). Αν δεν υπάρχει, επιστρέφει την ίδια.
function realOrSelf(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

// Ελέγχει και τη διαδρομή όπως δόθηκε και την πραγματική της, ώστε ένα symlink να μη βγάζει έξω από τα μπλοκ.
export function isSecretPath(file) {
  const abs = path.resolve(file);
  const home = norm(path.resolve(harnessHome()));
  for (const candidate of new Set([abs, realOrSelf(abs)])) {
    const c = norm(candidate);
    if (c === home || c.startsWith(home + path.sep)) return true;
    if (c.split(path.sep).some((part) => SECRET_DIRS.has(part))) return true;
    if (SECRET_NAME.test(path.basename(candidate))) return true;
  }
  return false;
}

const IMAGE_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
const clip = (s, n = MAX_OUT) => (s.length > n ? s.slice(0, n) + `\n…[κομμένο, ${s.length - n} χαρακτήρες παραπάνω]` : s);
const resolvePath = (ctx, p) => path.resolve(ctx.cwd, p);

// Επιστρέφει τη διαδρομή ή πετάει σφάλμα αν αφορά μυστικό.
function guardPath(ctx, p) {
  const full = resolvePath(ctx, p);
  if (isSecretPath(full)) throw new Error('Η πρόσβαση σε αυτή τη διαδρομή είναι αποκλεισμένη (μυστικά ή ρυθμίσεις του harness).');
  return full;
}

export function buildTools() {
  return [
    {
      name: 'read_file',
      kind: 'read',
      description:
        'Διαβάζει ένα αρχείο. Για μεγάλα αρχεία δώσε offset/limit (γραμμές). Εικόνες (png, jpg, gif, webp) επιστρέφονται ως εικόνα για να τις δεις.',
      parameters: obj(
        {
          path: str('Διαδρομή αρχείου'),
          offset: { type: 'number', description: 'Πρώτη γραμμή (από 1)' },
          limit: { type: 'number', description: 'Πόσες γραμμές' },
        },
        ['path'],
      ),
      async run({ path: p, offset, limit }, ctx) {
        const full = guardPath(ctx, p);
        const stat = fs.statSync(full);
        if (stat.isDirectory()) throw new Error('Είναι φάκελος, χρησιμοποίησε list_dir');
        const mediaType = IMAGE_TYPES[path.extname(full).toLowerCase()];
        if (mediaType) {
          if (stat.size > 5_000_000) throw new Error('Η εικόνα είναι πάνω από 5 MB');
          return { content: `Εικόνα ${full} (${stat.size} bytes)`, images: [{ mediaType, data: fs.readFileSync(full).toString('base64') }] };
        }
        const text = fs.readFileSync(full, 'utf8');
        if (offset || limit) {
          const lines = text.split('\n');
          const start = Math.max(1, Number(offset) || 1);
          const count = Math.max(1, Number(limit) || 2000);
          const slice = lines.slice(start - 1, start - 1 + count);
          return clip(slice.map((l, i) => `${String(start + i).padStart(5)}  ${l}`).join('\n'), MAX_READ) +
            (start - 1 + count < lines.length ? `\n…[${lines.length} γραμμές συνολικά]` : '');
        }
        return clip(text, MAX_READ);
      },
    },
    {
      name: 'write_file',
      risky: true,
      kind: 'edit',
      description: 'Γράφει (δημιουργεί ή αντικαθιστά) ένα αρχείο. Δημιουργεί τους φακέλους αν λείπουν.',
      parameters: obj({ path: str('Διαδρομή αρχείου'), content: str('Πλήρες περιεχόμενο') }, ['path', 'content']),
      describe: ({ path: p }) => p,
      async run({ path: p, content }, ctx) {
        const full = guardPath(ctx, p);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content, 'utf8');
        return `Γράφτηκε ${full} (${content.length} χαρακτήρες)`;
      },
    },
    {
      name: 'edit_file',
      risky: true,
      kind: 'edit',
      description:
        'Αντικαθιστά ακριβές απόσπασμα μέσα σε αρχείο. Το old_string πρέπει να είναι μοναδικό, εκτός αν replace_all=true.',
      parameters: obj(
        {
          path: str('Διαδρομή αρχείου'),
          old_string: str('Ακριβές κείμενο προς αντικατάσταση'),
          new_string: str('Νέο κείμενο'),
          replace_all: { type: 'boolean', description: 'Αντικατάσταση όλων των εμφανίσεων' },
        },
        ['path', 'old_string', 'new_string'],
      ),
      describe: ({ path: p }) => p,
      async run({ path: p, old_string, new_string, replace_all }, ctx) {
        const full = guardPath(ctx, p);
        if (!old_string) throw new Error('Το old_string δεν μπορεί να είναι κενό');
        const text = fs.readFileSync(full, 'utf8');
        const count = text.split(old_string).length - 1;
        if (count === 0) throw new Error('Το old_string δεν βρέθηκε');
        if (count > 1 && !replace_all) throw new Error(`Το old_string εμφανίζεται ${count} φορές. Δώσε πιο μοναδικό απόσπασμα ή replace_all=true`);
        const updated = replace_all ? text.split(old_string).join(new_string) : text.replace(old_string, () => new_string);
        fs.writeFileSync(full, updated, 'utf8');
        return `Ενημερώθηκε ${full} (${count} αντικατάσταση/εις)`;
      },
    },
    {
      name: 'list_dir',
      kind: 'read',
      description: 'Λίστα περιεχομένων φακέλου.',
      parameters: obj({ path: str('Φάκελος (προεπιλογή: τρέχων)') }),
      async run({ path: p = '.' }, ctx) {
        const entries = fs.readdirSync(guardPath(ctx, p), { withFileTypes: true });
        return entries.map((e) => (e.isDirectory() ? `${e.name}/` : e.name)).sort().join('\n') || '(άδειος φάκελος)';
      },
    },
    {
      name: 'glob',
      kind: 'read',
      description: 'Βρίσκει αρχεία με μοτίβο, π.χ. "src/**/*.js".',
      parameters: obj({ pattern: str('Glob μοτίβο'), path: str('Ρίζα αναζήτησης') }, ['pattern']),
      async run({ pattern, path: p = '.' }, ctx) {
        const re = globToRegExp(pattern);
        const root = resolvePath(ctx, p);
        const hits = [];
        walk(root, (file) => {
          const rel = path.relative(root, file).split(path.sep).join('/');
          if (isSecretPath(file)) return true;
          if (re.test(rel)) hits.push(rel);
          return hits.length < 500;
        });
        return hits.join('\n') || 'Κανένα αποτέλεσμα';
      },
    },
    {
      name: 'grep',
      kind: 'read',
      description: 'Αναζήτηση κειμένου/regex μέσα σε αρχεία.',
      parameters: obj({ pattern: str('Regex'), path: str('Ρίζα αναζήτησης'), glob: str('Φίλτρο αρχείων, π.χ. "*.ts"') }, ['pattern']),
      async run({ pattern, path: p = '.', glob }, ctx) {
        const re = new RegExp(pattern, 'i');
        const fileRe = glob ? globToRegExp(glob) : null;
        const root = resolvePath(ctx, p);
        const out = [];
        walk(root, (file) => {
          const rel = path.relative(root, file).split(path.sep).join('/');
          if (fileRe && !fileRe.test(path.basename(rel))) return true;
          if (isSecretPath(file)) return true; // τα μυστικά δεν διαβάζονται ούτε σε αναζήτηση
          let text;
          try {
            if (fs.statSync(file).size > 2_000_000) return true;
            text = fs.readFileSync(file, 'utf8');
          } catch {
            return true;
          }
          text.split('\n').forEach((line, i) => {
            if (re.test(line)) out.push(`${rel}:${i + 1}: ${line.trim().slice(0, 200)}`);
          });
          return out.length < 300;
        });
        return out.join('\n') || 'Κανένα αποτέλεσμα';
      },
    },
    {
      name: 'run_shell',
      risky: true,
      kind: 'exec',
      description:
        'Εκτελεί εντολή στο κέλυφος του λειτουργικού (PowerShell στα Windows, bash αλλού). Επιστρέφει stdout/stderr και κωδικό εξόδου. ' +
        'Με run_in_background=true ξεκινά στο παρασκήνιο (π.χ. dev server) και επιστρέφει id για το shell_output.',
      parameters: obj(
        {
          command: str('Η εντολή'),
          timeout_seconds: { type: 'number', description: 'Όριο χρόνου (προεπιλογή 120)' },
          run_in_background: { type: 'boolean', description: 'Εκτέλεση στο παρασκήνιο' },
        },
        ['command'],
      ),
      describe: ({ command }) => command,
      async run({ command, timeout_seconds = 120, run_in_background }, ctx) {
        if (run_in_background) return startBackground(command, ctx.cwd);
        const seconds = Math.min(Math.max(Number(timeout_seconds) || 120, 1), 900); // 1 δευτ. έως 15 λεπτά
        return runShell(command, { cwd: ctx.cwd, timeoutMs: seconds * 1000, signal: ctx.signal });
      },
    },
    {
      name: 'shell_output',
      kind: 'read',
      description: 'Διαβάζει τη νέα έξοδο μιας εντολής παρασκηνίου (id από το run_shell). Με kill=true τη σταματά.',
      parameters: obj({ id: str('Το id της εντολής'), kill: { type: 'boolean', description: 'Τερματισμός' } }, ['id']),
      async run({ id, kill }) {
        return backgroundOutput(id, { kill });
      },
    },
    {
      name: 'web_fetch',
      kind: 'network',
      description: 'Κατεβάζει μια σελίδα (http/https) και επιστρέφει το κείμενό της χωρίς HTML.',
      parameters: obj({ url: str('URL') }, ['url']),
      // Ζητά έγκριση: ένα URL μπορεί να στείλει δεδομένα έξω (στο query string) ή να φέρει οδηγίες από σελίδα.
      risky: true,
      describe: ({ url }) => url,
      async run({ url }) {
        if (!/^https?:\/\//i.test(url)) throw new Error('Μόνο http/https');
        const res = await fetch(url, { signal: AbortSignal.timeout(30_000), headers: { 'user-agent': 'hexacore-harness/0.1' } });
        const text = await readLimited(res, MAX_FETCH);
        const plain = text
          .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ')
          .replace(/<[^>]+>/g, ' ')
          .replace(/&nbsp;/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        return `HTTP ${res.status}\n${clip(plain)}`;
      },
    },
    {
      name: 'memory_search',
      kind: 'read',
      description: 'Αναζητά στη μόνιμη μνήμη (προτιμήσεις, αποφάσεις, πληροφορίες έργων).',
      parameters: obj({ query: str('Λέξεις-κλειδιά') }, ['query']),
      async run({ query }, ctx) {
        const hits = ctx.memory.search(query);
        if (!hits.length) return 'Δεν βρέθηκε σχετική μνήμη';
        return hits.map((m) => `## ${m.name} [${m.type}]\n${m.body}`).join('\n\n');
      },
    },
    {
      name: 'memory_save',
      kind: 'memory',
      description:
        'Αποθηκεύει μόνιμα μια πληροφορία. Τύποι: user (ποιος είναι ο χρήστης), feedback (πώς να δουλεύεις, με τον λόγο), project (τρέχουσες δουλειές/αποφάσεις), reference (πού βρίσκονται πράγματα).',
      parameters: obj(
        {
          name: str('Σύντομος τίτλος'),
          description: str('Μία γραμμή για το πότε είναι χρήσιμη'),
          type: { type: 'string', enum: ['user', 'feedback', 'project', 'reference'] },
          content: str('Το περιεχόμενο'),
        },
        ['name', 'content', 'type'],
      ),
      async run(args, ctx) {
        const saved = ctx.memory.save(args);
        return `Αποθηκεύτηκε: ${saved.path}`;
      },
    },
    {
      name: 'consult_advisor',
      kind: 'agent',
      description:
        'Ρωτά το ισχυρότερο μοντέλο (advisor) για δύσκολη απόφαση, σχεδιασμό ή έλεγχο λύσης. Χρησιμοποίησέ το με συγκεκριμένη ερώτηση και σύντομο context.',
      parameters: obj({ question: str('Η συγκεκριμένη ερώτηση'), context: str('Σύντομο context: τι έχεις κάνει και τι εμποδίζει') }, ['question']),
      async run({ question, context = '' }, ctx) {
        if (!ctx.advisor) return 'Ο advisor δεν είναι διαθέσιμος (δεν υπάρχει strong μοντέλο)';
        return ctx.advisor.ask(question, context);
      },
    },
  ];
}

function obj(properties, required = []) {
  return { type: 'object', properties, required };
}
function str(description) {
  return { type: 'string', description };
}

function globToRegExp(pattern) {
  let re = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '*' && pattern[i + 1] === '*') {
      re += '.*';
      i++;
      if (pattern[i + 1] === '/') i++;
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, 'i');
}

// Κάλεσε cb(file) για κάθε αρχείο. Αν το cb επιστρέψει false, σταματά.
function walk(root, cb) {
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (!IGNORED_DIRS.has(e.name)) stack.push(path.join(dir, e.name));
      } else if (e.isFile()) {
        if (cb(path.join(dir, e.name)) === false) return;
      }
    }
  }
}

// ---- Εντολές παρασκηνίου ----
const background = new Map(); // id → { child, chunks, read, done, code, command }
let bgCounter = 0;

function shellSpawn(command, cwd) {
  const isWin = process.platform === 'win32';
  const [bin, args] = isWin
    ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command]]
    : ['bash', ['-lc', command]];
  return spawn(bin, args, { cwd, windowsHide: true, detached: !isWin });
}

export function startBackground(command, cwd) {
  const id = `bg${++bgCounter}`;
  const child = shellSpawn(command, cwd);
  const job = { child, chunks: [], read: 0, size: 0, done: false, code: null, command };
  const onData = (d) => {
    if (job.size < 2_000_000) {
      job.chunks.push(d);
      job.size += d.length;
    }
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  child.on('error', (err) => {
    job.chunks.push(Buffer.from(`Σφάλμα εκκίνησης: ${err.message}\n`));
    job.done = true;
  });
  child.on('close', (code) => {
    job.done = true;
    job.code = code;
  });
  background.set(id, job);
  return `Ξεκίνησε στο παρασκήνιο με id ${id}. Διάβασε την έξοδο με shell_output.`;
}

export function backgroundOutput(id, { kill = false } = {}) {
  const job = background.get(id);
  if (!job) throw new Error(`Δεν υπάρχει εντολή παρασκηνίου ${id}`);
  if (kill && !job.done) killTree(job.child);
  const all = Buffer.concat(job.chunks).toString('utf8');
  const fresh = all.slice(job.read);
  job.read = all.length;
  const state = job.done ? `τελείωσε (exit code ${job.code})` : kill ? 'σταμάτησε' : 'τρέχει';
  return `${clip(fresh) || '(καμία νέα έξοδος)'}\n[${id}: ${state}]`;
}

export function stopAllBackground() {
  for (const job of background.values()) if (!job.done) killTree(job.child);
}

export function runShell(command, { cwd, timeoutMs = 120_000, signal } = {}) {
  const isWin = process.platform === 'win32';
  const [bin, args] = isWin
    ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command]]
    : ['bash', ['-lc', command]];
  return new Promise((resolve) => {
    const child = spawn(bin, args, { cwd, windowsHide: true, detached: !isWin });
    const chunks = [];
    let size = 0;
    let truncated = false;
    const MAX_BYTES = 2_000_000; // όριο μνήμης για την έξοδο μιας εντολής
    let settled = false;
    const output = () => {
      // Ενώνουμε τα bytes πριν τη μετατροπή σε κείμενο, ώστε να μη χαλάει ελληνικός χαρακτήρας που σπάει σε δύο chunks.
      const out = Buffer.concat(chunks).toString('utf8');
      return `${clip(out)}${truncated ? '\n[κομμένο: πολύ μεγάλη έξοδος]' : ''}`;
    };
    const finish = (text) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(text);
    };
    const timer = setTimeout(() => {
      killTree(child);
      // Τα παιδιά της εντολής μπορεί να κρατούν ανοιχτή την έξοδο· δεν περιμένουμε το 'close'.
      finish(`${output()}\n[timeout μετά από ${timeoutMs / 1000}s]`);
    }, timeoutMs);
    const onData = (d) => {
      if (size < MAX_BYTES) {
        chunks.push(d);
        size += d.length;
      } else {
        truncated = true;
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', (err) => finish(`Σφάλμα εκκίνησης: ${err.message}`));
    child.on('close', (code) => finish(`${output()}\n[exit code: ${code}]`));
    if (signal) {
      const onAbort = () => {
        killTree(child);
        finish(`${output()}\n[διακόπηκε από τον χρήστη]`);
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

// Σκοτώνει τη διεργασία μαζί με τα παιδιά της (στα Windows με taskkill /T, αλλού με την ομάδα διεργασιών).
function killTree(child) {
  if (!child.pid) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } else {
      process.kill(-child.pid, 'SIGKILL');
    }
  } catch {
    child.kill();
  }
}

export function summarizeArgs(args) {
  const s = JSON.stringify(args);
  return s.length > 160 ? s.slice(0, 160) + '…' : s;
}
