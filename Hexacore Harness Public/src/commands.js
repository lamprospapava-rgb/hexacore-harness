// Δικές σου slash εντολές: αρχεία Markdown σε .hexacore/commands (έργο) και ~/.harness/commands (προσωπικές).
// Το όνομα του αρχείου γίνεται εντολή: review.md → /review. Το $ARGUMENTS αντικαθίσταται με ό,τι γράψεις μετά.
// Προαιρετικό frontmatter: description, mode (permission mode), model.
import fs from 'node:fs';
import path from 'node:path';
import { harnessHome } from './config.js';

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,40}$/i;

function parseFrontmatter(raw) {
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) return { meta: {}, body: raw };
  const meta = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^\s*([\w-]+)\s*:\s*(.*)$/);
    if (kv) meta[kv[1]] = kv[2].trim().replace(/^["']|["']$/g, '');
  }
  return { meta, body: m[2] };
}

function readDir(dir, scope) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.md')) continue;
    const name = f.slice(0, -3);
    if (!NAME_RE.test(name)) continue;
    const { meta, body } = parseFrontmatter(fs.readFileSync(path.join(dir, f), 'utf8'));
    out.push({ name, scope, file: path.join(dir, f), description: meta.description ?? body.trim().split('\n')[0].slice(0, 80), meta, body });
  }
  return out;
}

export function loadCommands(cwd, { home = harnessHome() } = {}) {
  const personal = readDir(path.join(home, 'commands'), 'προσωπική');
  const project = readDir(path.join(cwd, '.hexacore', 'commands'), 'έργου');
  const map = new Map();
  for (const c of [...personal, ...project]) map.set(c.name, c); // του έργου υπερισχύει
  return [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function expandCommand(cmd, args) {
  const text = cmd.body.includes('$ARGUMENTS') ? cmd.body.split('$ARGUMENTS').join(args) : `${cmd.body.trim()}\n\n${args}`.trim();
  return text.trim();
}
