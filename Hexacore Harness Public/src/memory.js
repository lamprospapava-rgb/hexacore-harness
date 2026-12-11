// Μόνιμη μνήμη σε αρχεία Markdown (ένα αρχείο ανά μνήμη + MEMORY.md ως ευρετήριο).
// Τύποι: user | feedback | project | reference (όπως στο Claude Code).
import fs from 'node:fs';
import path from 'node:path';
import { HARNESS_HOME } from './config.js';

export const MEMORY_TYPES = ['user', 'feedback', 'project', 'reference'];
const INDEX = 'MEMORY.md';

export class Memory {
  constructor(dir = process.env.HARNESS_MEMORY_DIR ?? path.join(HARNESS_HOME, 'memory')) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });
  }

  slugOf(name) {
    const s = name
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^\p{L}\p{N}]+/gu, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 80);
    return s || 'memory';
  }

  save({ name, description, type = 'project', content }) {
    if (!name || !content) throw new Error('Το name και το content είναι υποχρεωτικά');
    if (!MEMORY_TYPES.includes(type)) throw new Error(`Άγνωστος τύπος "${type}". Επίτρεπτοι: ${MEMORY_TYPES.join(', ')}`);
    const oneLine = (s) => String(s).replace(/\s*\n\s*/g, ' ').trim(); // το frontmatter είναι μία γραμμή ανά πεδίο
    name = oneLine(name);
    const slug = this.slugOf(name);
    const file = `${slug}.md`;
    const doc = [
      '---',
      `name: ${name}`,
      `description: ${oneLine(description ?? name)}`,
      'metadata:',
      `  type: ${type}`,
      '---',
      '',
      content.trim(),
      '',
    ].join('\n');
    fs.writeFileSync(path.join(this.dir, file), doc, 'utf8');
    this.#updateIndex(file, name, description ?? name);
    return { file, path: path.join(this.dir, file) };
  }

  remove(name) {
    const file = `${this.slugOf(name)}.md`;
    const full = path.join(this.dir, file);
    if (!fs.existsSync(full)) return false;
    fs.unlinkSync(full);
    this.#updateIndex(file, null, null);
    return true;
  }

  list() {
    return fs
      .readdirSync(this.dir)
      .filter((f) => f.endsWith('.md') && f !== INDEX)
      .map((f) => this.#parse(f))
      .filter(Boolean);
  }

  search(query, limit = 5) {
    const terms = query.toLowerCase().split(/\s+/).filter((t) => t.length > 1);
    if (!terms.length) return this.list().slice(0, limit);
    return this.list()
      .map((m) => {
        const hay = `${m.name} ${m.description} ${m.body}`.toLowerCase();
        const score = terms.reduce((acc, t) => acc + (hay.includes(t) ? 1 : 0), 0);
        return { ...m, score };
      })
      .filter((m) => m.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }

  // Το ευρετήριο μπαίνει στο system prompt, γι' αυτό περιορίζεται σε μέγεθος.
  indexText(maxChars = 4000) {
    const file = path.join(this.dir, INDEX);
    if (!fs.existsSync(file)) return '';
    return fs.readFileSync(file, 'utf8').slice(0, maxChars);
  }

  #parse(file) {
    const raw = fs.readFileSync(path.join(this.dir, file), 'utf8');
    const m = raw.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
    if (!m) return null;
    const header = m[1];
    const get = (key) => header.match(new RegExp(`^\\s*${key}:\\s*(.*)$`, 'm'))?.[1]?.trim() ?? '';
    return { file, name: get('name'), description: get('description'), type: get('type'), body: m[2].trim() };
  }

  #updateIndex(file, name, description) {
    const indexPath = path.join(this.dir, INDEX);
    const lines = fs.existsSync(indexPath)
      ? fs.readFileSync(indexPath, 'utf8').split('\n').filter((l) => l.trim() && !l.includes(`(${file})`))
      : ['# Μνήμη'];
    if (name) lines.push(`- [${name}](${file}) — ${description.replace(/\n/g, ' ')}`);
    fs.writeFileSync(indexPath, lines.join('\n') + '\n', 'utf8');
  }
}
