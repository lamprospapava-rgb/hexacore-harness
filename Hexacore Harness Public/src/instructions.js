// Οδηγίες έργου (όπως το CLAUDE.md): διαβάζονται από τον φάκελο εργασίας προς τα πάνω
// και από το ~/.harness/HEXACORE.md (προσωπικές οδηγίες για όλα τα έργα).
import fs from 'node:fs';
import path from 'node:path';
import { harnessHome } from './config.js';

export const INSTRUCTION_FILES = ['HEXACORE.md', 'CLAUDE.md', 'AGENTS.md', '.hexacore/HEXACORE.md'];
const MAX_CHARS = 20_000;

function readIfExists(file) {
  try {
    if (fs.statSync(file).isFile()) return fs.readFileSync(file, 'utf8');
  } catch {
    // δεν υπάρχει
  }
  return null;
}

// Επιστρέφει [{ file, text }] από το γενικότερο (home) προς το ειδικότερο (cwd).
export function findInstructions(cwd, { home = harnessHome() } = {}) {
  const found = [];
  const personal = readIfExists(path.join(home, 'HEXACORE.md'));
  if (personal) found.push({ file: path.join(home, 'HEXACORE.md'), text: personal });

  const chain = [];
  let dir = path.resolve(cwd);
  for (let i = 0; i < 25; i++) {
    chain.unshift(dir);
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  for (const d of chain) {
    for (const name of INSTRUCTION_FILES) {
      const file = path.join(d, name);
      const text = readIfExists(file);
      if (text) found.push({ file, text });
    }
  }
  return found;
}

export function instructionsText(cwd, opts) {
  const parts = findInstructions(cwd, opts);
  if (!parts.length) return '';
  let out = parts.map((p) => `### ${p.file}\n${p.text.trim()}`).join('\n\n');
  if (out.length > MAX_CHARS) out = `${out.slice(0, MAX_CHARS)}\n…[κομμένο]`;
  return out;
}

export function initInstructionsFile(cwd) {
  const file = path.join(cwd, 'HEXACORE.md');
  if (fs.existsSync(file)) return { file, created: false };
  const text = [
    '# Οδηγίες έργου για το Hexacore Harness',
    '',
    'Γράψε εδώ ό,τι πρέπει να ξέρει ο agent για αυτό το έργο: πώς τρέχουν τα tests, κανόνες κώδικα, τι να μην αγγίζει.',
    '',
    '## Εντολές',
    '- Tests: `npm test`',
    '',
    '## Κανόνες',
    '- ',
    '',
  ].join('\n');
  fs.writeFileSync(file, text, 'utf8');
  return { file, created: true };
}
