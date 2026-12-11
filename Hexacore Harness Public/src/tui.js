// Εμφάνιση στο τερματικό: χρώματα, spinner, απλό markdown σε streaming, κάρτες εργαλείων και status line.
const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const wrap = (open, close = 39) => (s) => (useColor ? `\x1b[${open}m${s}\x1b[${close}m` : String(s));

export const c = {
  bold: wrap(1, 22),
  dim: wrap(2, 22),
  italic: wrap(3, 23),
  under: wrap(4, 24),
  red: wrap(31),
  green: wrap(32),
  yellow: wrap(33),
  blue: wrap(34),
  magenta: wrap(35),
  cyan: wrap(36),
  gray: wrap(90),
  accent: (s) => (useColor ? `\x1b[38;5;111m${s}\x1b[39m` : String(s)),
  violet: (s) => (useColor ? `\x1b[38;5;141m${s}\x1b[39m` : String(s)),
};

export const VERSION = '2.0.0';

export function banner({ providers, model, mode, cwd, computer, media, schedules }) {
  const w = Math.min(process.stdout.columns || 80, 78);
  const line = c.gray('─'.repeat(w));
  const logo = [
    c.accent('   ⬡ ') + c.bold('HEXACORE') + c.gray(` harness v${VERSION}`),
    c.gray('   agent · media · automation · computer use'),
  ];
  const rows = [
    ['providers', providers.join(', ') || c.red('κανένας')],
    ['μοντέλο', model],
    ['άδειες', mode],
    ['φάκελος', cwd],
    ['πολυμέσα', media],
    ['computer use', computer],
    ['εργασίες', schedules],
  ];
  return [line, ...logo, '', ...rows.map(([k, v]) => `   ${c.gray(k.padEnd(13))}${v}`), '', c.gray('   /help για εντολές · Esc διακοπή · Ctrl+C έξοδος'), line].join('\n');
}

// Μετατρέπει μία γραμμή markdown σε χρωματιστό κείμενο τερματικού.
export function renderMarkdownLine(line, state) {
  if (/^\s*```/.test(line)) {
    state.code = !state.code;
    const lang = line.replace(/^\s*```/, '').trim();
    return state.code ? c.gray(`┌─ ${lang || 'code'}`) : c.gray('└─');
  }
  if (state.code) return `${c.gray('│')} ${c.cyan(line)}`;
  let m;
  if ((m = line.match(/^(#{1,6})\s+(.*)$/))) return m[1].length <= 2 ? c.bold(c.accent(m[2])) : c.bold(m[2]);
  if (/^\s*([-*_])\s*\1\s*\1[\s\1]*$/.test(line)) return c.gray('─'.repeat(Math.min(process.stdout.columns || 60, 60)));
  let out = line;
  out = out.replace(/^(\s*)[-*+]\s+/, (_, sp) => `${sp}${c.accent('•')} `);
  out = out.replace(/^(\s*)(\d+)\.\s+/, (_, sp, n) => `${sp}${c.accent(`${n}.`)} `);
  out = out.replace(/^>\s?(.*)$/, (_, t) => `${c.gray('▌')} ${c.italic(t)}`);
  out = out.replace(/`([^`]+)`/g, (_, t) => c.cyan(t));
  out = out.replace(/\*\*([^*]+)\*\*/g, (_, t) => c.bold(t));
  out = out.replace(/(^|[^*])\*([^*\s][^*]*)\*/g, (_, p, t) => `${p}${c.italic(t)}`);
  out = out.replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, (_, t, u) => `${c.under(t)} ${c.gray(`(${u})`)}`);
  return out;
}

// Γράφει streaming κείμενο γραμμή-γραμμή με μορφοποίηση markdown.
export class StreamRenderer {
  constructor(out = process.stdout) {
    this.out = out;
    this.buf = '';
    this.state = { code: false };
    this.started = false;
  }

  write(chunk) {
    if (!this.started) {
      this.started = true;
      this.out.write(`\n${c.accent('⬡')} `);
    }
    this.buf += chunk;
    let idx;
    while ((idx = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, idx);
      this.buf = this.buf.slice(idx + 1);
      this.out.write(`${renderMarkdownLine(line, this.state)}\n  `);
    }
  }

  end() {
    if (this.buf) this.out.write(renderMarkdownLine(this.buf, this.state));
    if (this.started) this.out.write('\n');
    this.buf = '';
    this.state = { code: false };
    this.started = false;
  }
}

export function renderMarkdown(text) {
  const state = { code: false };
  return String(text)
    .split('\n')
    .map((l) => renderMarkdownLine(l, state))
    .join('\n');
}

const FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

export class Spinner {
  constructor(out = process.stdout) {
    this.out = out;
    this.timer = null;
    this.text = '';
    this.started = 0;
  }

  start(text = 'σκέφτομαι') {
    if (!this.out.isTTY) return;
    this.stop();
    this.text = text;
    this.started = Date.now();
    let i = 0;
    this.timer = setInterval(() => {
      const s = Math.round((Date.now() - this.started) / 1000);
      this.out.write(`\r${c.accent(FRAMES[i++ % FRAMES.length])} ${c.gray(`${this.text}… ${s}s · Esc για διακοπή`)}\x1b[K`);
    }, 90);
    this.timer.unref?.();
  }

  stop() {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
    this.out.write('\r\x1b[K');
  }
}

export function formatUsage(usage, ctx) {
  const k = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
  const parts = [`${k(usage.input)}↑ ${k(usage.output)}↓ tokens`];
  if (usage.costUsd > 0) parts.push(`$${usage.costUsd.toFixed(4)}`);
  if (ctx) parts.push(`context ${ctx.percent}%`);
  return parts.join(' · ');
}

export function box(title, body, color = c.yellow) {
  const lines = String(body).split('\n');
  const w = Math.min(Math.max(title.length + 4, ...lines.map((l) => l.length + 4)), (process.stdout.columns || 80) - 2);
  const top = color(`╭─ ${title} ${'─'.repeat(Math.max(0, w - title.length - 4))}╮`);
  const mid = lines.map((l) => `${color('│')} ${l.length > w - 4 ? `${l.slice(0, w - 5)}…` : l.padEnd(w - 4)} ${color('│')}`);
  const bot = color(`╰${'─'.repeat(w - 1)}╯`);
  return [top, ...mid, bot].join('\n');
}
