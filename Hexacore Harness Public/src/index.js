#!/usr/bin/env node
// CLI του Hexacore Harness.
//   hexacore                         → διαδραστική συνεδρία (TUI)
//   hexacore "φτιάξε το README"      → μία εντολή και έξοδος
//   hexacore -p "..." --yes          → μία εντολή χωρίς ερωτήσεις (για scripts)
//   hexacore serve                   → web dashboard (http://127.0.0.1:4317)
//   hexacore daemon                  → μόνο ο scheduler, στο παρασκήνιο
//   hexacore schedule list|add|rm|run|logs|install-startup
// Επιλογές: --mode auto|fast|balanced|strong  --model <id>  --permission <mode>  --yes  --cwd <φάκελος>  --resume [id]
import readline from 'node:readline';
import { stdin as input, stdout as output } from 'node:process';
import path from 'node:path';
import fs from 'node:fs';
import { loadConfig, saveApiKey, listApiKeys, deleteApiKey, KEY_PROVIDERS, HARNESS_HOME, updateHomeConfig } from './config.js';
import { refreshBenchmarks } from './benchmarks.js';
import { Memory } from './memory.js';
import { createAgent, ensureMcp, closeMcp, mcpStatus, findModel, runHeadless } from './runner.js';
import { listSessions, loadSession } from './sessions.js';
import { loadCommands, expandCommand } from './commands.js';
import { initInstructionsFile, findInstructions } from './instructions.js';
import { PERMISSION_MODES, MODE_LABELS } from './permissions.js';
import { ScheduleStore, Scheduler, describeSchedule } from './scheduler.js';
import { formatJob } from './tools/schedule.js';
import { formatTodos } from './tools/agentic.js';
import { stopAllBackground } from './tools.js';
import { installStartup, uninstallStartup, notify } from './system.js';
import { c, banner, StreamRenderer, Spinner, formatUsage, box, renderMarkdown, VERSION } from './tui.js';

function parseArgs(argv) {
  const opts = { mode: null, model: null, yes: false, permission: null, cwd: process.cwd(), prompt: [], print: false, resume: undefined, sub: null, subArgs: [] };
  const subs = ['serve', 'daemon', 'schedule', 'version', 'help'];
  if (subs.includes(argv[0])) {
    opts.sub = argv[0];
    opts.subArgs = argv.slice(1);
    return opts;
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--mode') opts.mode = argv[++i];
    else if (a === '--model') opts.model = argv[++i];
    else if (a === '--permission' || a === '--permission-mode') opts.permission = argv[++i];
    else if (a === '--yes' || a === '-y') opts.yes = true;
    else if (a === '--cwd') opts.cwd = path.resolve(argv[++i]);
    else if (a === '-p' || a === '--print') opts.print = true;
    else if (a === '--resume' || a === '-r') opts.resume = argv[i + 1] && !argv[i + 1].startsWith('-') ? argv[++i] : 'last';
    else if (a === '--continue' || a === '-c') opts.resume = 'last';
    else if (a === '--version' || a === '-v') opts.sub = 'version';
    else if (a === '--help' || a === '-h') opts.sub = 'help';
    else opts.prompt.push(a);
  }
  return opts;
}

const TIERS = ['auto', 'fast', 'balanced', 'strong'];

const HELP = `
${c.bold('Hexacore Harness')} v${VERSION}

${c.bold('Χρήση')}
  hexacore                          διαδραστική συνεδρία
  hexacore "εντολή"                 μία εντολή (με ερωτήσεις έγκρισης)
  hexacore -p "εντολή" --yes        μία εντολή χωρίς ερωτήσεις
  hexacore --continue               συνέχεια της τελευταίας συνομιλίας
  hexacore serve                    web dashboard στο http://127.0.0.1:4317
  hexacore daemon                   μόνο ο scheduler (προγραμματισμένες εργασίες)
  hexacore schedule list            λίστα εργασιών
  hexacore schedule add "<χρονοδιάγραμμα>" "<οδηγίες>" [--allow tool,...]
  hexacore schedule run|rm|logs <id>
  hexacore schedule install-startup ξεκίνημα με τα Windows

${c.bold('Επιλογές')}
  --model <id>           συγκεκριμένο μοντέλο (π.χ. anthropic/claude-opus-5.5)
  --mode <auto|fast|balanced|strong>
  --permission <${PERMISSION_MODES.join('|')}>
  --yes                  ίδιο με --permission bypass
  --cwd <φάκελος>        φάκελος εργασίας
`;

// ------------------------------------------------------------ υπο-εντολές

async function cmdSchedule(args) {
  const store = new ScheduleStore();
  const [action, ...rest] = args;
  const flag = (name) => {
    const i = rest.indexOf(name);
    if (i < 0) return null;
    const v = rest[i + 1];
    rest.splice(i, 2);
    return v;
  };
  switch (action) {
    case undefined:
    case 'list': {
      const jobs = store.list();
      console.log(jobs.length ? jobs.map(formatJob).join('\n') : 'Δεν υπάρχουν προγραμματισμένες εργασίες.');
      return;
    }
    case 'add': {
      const allow = flag('--allow');
      const perm = flag('--permission');
      const name = flag('--name');
      const cwd = flag('--cwd');
      const [schedule, ...p] = rest;
      const job = store.create({ schedule, prompt: p.join(' '), name, cwd: cwd ? path.resolve(cwd) : process.cwd(), allow: allow ? allow.split(',') : [], permissionMode: perm ?? 'default' });
      console.log(`${c.green('✓')} ${formatJob(job)}`);
      console.log(c.gray('Οι εργασίες τρέχουν όσο είναι ανοιχτό το dashboard ή ο "hexacore daemon".'));
      return;
    }
    case 'rm':
    case 'remove':
      console.log(store.remove(rest[0]) ? `${c.green('✓')} Διαγράφηκε.` : 'Δεν βρέθηκε.');
      return;
    case 'enable':
    case 'disable':
      console.log(formatJob(store.update(rest[0], { enabled: action === 'enable' })));
      return;
    case 'run': {
      const job = store.get(rest[0]);
      console.log(c.gray(`Τρέχει η «${job.name}»…`));
      const sched = new Scheduler({ store, runJob: runJobHeadless });
      const res = await sched.runNow(job.id);
      console.log(`${res.status === 'ok' ? c.green('✓') : c.red('✗')} ${res.status}\n${renderMarkdown(res.text ?? '')}\n${c.gray(res.logFile)}`);
      closeMcp();
      return;
    }
    case 'logs': {
      const job = store.get(rest[0]);
      if (!job.runs?.length) return console.log('Καμία εκτέλεση ακόμα.');
      for (const r of job.runs.slice(0, 10)) console.log(`${r.status === 'ok' ? c.green('✓') : c.red('✗')} ${new Date(r.startedAt).toLocaleString('el-GR')} ${c.gray(r.logFile)}\n   ${r.summary.replace(/\n/g, ' ').slice(0, 160)}`);
      return;
    }
    case 'install-startup':
      console.log(installStartup());
      return;
    case 'uninstall-startup':
      console.log(uninstallStartup());
      return;
    default:
      console.log('Χρήση: hexacore schedule list|add|rm|enable|disable|run|logs|install-startup');
  }
}

export async function runJobHeadless(job, { signal } = {}) {
  return runHeadless({ prompt: job.prompt, cwd: job.cwd || process.cwd(), model: job.model, permissionMode: job.permissionMode, allow: job.allow, signal });
}

async function cmdDaemon() {
  const log = (t) => console.log(`${c.gray(new Date().toLocaleTimeString('el-GR'))} ${t}`);
  const sched = new Scheduler({
    runJob: runJobHeadless,
    log,
    onEvent: (e) => {
      if (e.type === 'job_start') log(`▶ ${e.name}`);
      if (e.type === 'job_done') {
        log(`${e.status === 'ok' ? '✓' : '✗'} ${e.name} (${e.status})`);
        if (e.notify) notify('Hexacore', `${e.name}: ${e.status === 'ok' ? 'ολοκληρώθηκε' : e.status}`);
      }
    },
  });
  sched.start();
  log(`Scheduler σε λειτουργία (${sched.store.list().filter((j) => j.enabled).length} ενεργές εργασίες). Ctrl+C για τερματισμό.`);
  const stop = () => {
    sched.stop();
    closeMcp();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

// ------------------------------------------------------------ διαδραστικό

function ask(rl, question) {
  return new Promise((resolve, reject) => {
    if (rl.closed) return reject(new Error('closed'));
    const onClose = () => reject(new Error('closed'));
    rl.once('close', onClose);
    rl.question(question, (answer) => {
      rl.off('close', onClose);
      resolve(answer);
    });
  });
}

async function setupKey(rl) {
  console.log(box('Πρώτη ρύθμιση', 'Δεν βρέθηκε API key. Συνιστάται το OpenRouter: ένα κλειδί για\nεκατοντάδες μοντέλα, εικόνες, βίντεο και ήχο (openrouter.ai/keys).', c.accent));
  KEY_PROVIDERS.forEach((n, i) => console.log(`  ${c.accent(String(i + 1))}. ${n}`));
  const def = KEY_PROVIDERS.indexOf('openrouter') + 1;
  const choice = (await ask(rl, `Αριθμός [Enter = ${def} openrouter]: `)).trim() || String(def);
  const name = KEY_PROVIDERS[Number(choice) - 1];
  if (!name) return false;
  const key = (await ask(rl, `API key για ${name}: `)).trim();
  if (!key) return false;
  const file = saveApiKey(name, key);
  console.log(`${c.green('✓')} Αποθηκεύτηκε στο ${file} (μόνο στον υπολογιστή σου).`);
  return true;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.sub === 'version') return console.log(VERSION);
  if (opts.sub === 'help') return console.log(HELP);
  if (opts.sub === 'serve') {
    await import('./server.js');
    return;
  }
  if (opts.sub === 'daemon') return cmdDaemon();
  if (opts.sub === 'schedule') return cmdSchedule(opts.subArgs);

  refreshBenchmarks(HARNESS_HOME).catch(() => {}); // στο παρασκήνιο
  let cfg = loadConfig();
  opts.mode ??= cfg.defaults.mode ?? 'auto';
  if (!TIERS.includes(opts.mode)) {
    console.error(`Άγνωστο --mode "${opts.mode}". Επίτρεπτα: ${TIERS.join(', ')}`);
    process.exit(1);
  }
  const permission = opts.yes ? 'bypass' : (opts.permission ?? cfg.defaults.permissionMode ?? 'default');
  if (!PERMISSION_MODES.includes(permission)) {
    console.error(`Άγνωστο --permission "${permission}". Επίτρεπτα: ${PERMISSION_MODES.join(', ')}`);
    process.exit(1);
  }
  const oneShotPrompt = opts.prompt.join(' ').trim();

  const rl = readline.createInterface({ input, output, terminal: output.isTTY, historySize: 500 });
  if (!Object.keys(cfg.providers).length) {
    if (oneShotPrompt) {
      console.error(`Δεν βρέθηκε API key. Τρέξε "hexacore" χωρίς παραμέτρους για να το ορίσεις, ή βάλε OPENROUTER_API_KEY.`);
      rl.close();
      process.exit(1);
    }
    const ok = await setupKey(rl).catch(() => false);
    cfg = loadConfig();
    if (!ok || !Object.keys(cfg.providers).length) {
      console.error('Δεν ορίστηκε API key. Τρέξε ξανά το harness.');
      rl.close();
      process.exit(1);
    }
  }

  const spinner = new Spinner();
  const renderer = new StreamRenderer();
  let confirming = false;
  const io = {
    print: (t) => {
      spinner.stop();
      console.log(`\n${c.accent('⬡')} ${renderMarkdown(t).replace(/\n/g, '\n  ')}`);
    },
    log: (t) => {
      spinner.stop();
      console.log(c.gray(t));
    },
    stream: (chunk) => {
      spinner.stop();
      renderer.write(chunk);
    },
    endStream: () => renderer.end(),
    reasoning: () => spinner.start('σκέφτομαι'),
    event: (e) => {
      if (e.type === 'tool_start') {
        spinner.stop();
        console.log(`${c.violet('⏺')} ${c.bold(e.name)} ${c.gray(String(e.detail).slice(0, 140))}`);
        spinner.start(e.name);
      } else if (e.type === 'tool_end') {
        spinner.stop();
        const first = String(e.preview ?? '').split('\n')[0].slice(0, 110);
        console.log(`  ${c.gray('⎿')} ${e.ok ? c.gray(first || 'ok') : c.red(first)}${e.ms ? c.gray(` · ${e.ms}ms`) : ''}`);
        spinner.start('σκέφτομαι');
      } else if (e.type === 'todos') {
        spinner.stop();
        console.log(box('Λίστα εργασιών', formatTodos(e.todos), c.accent));
      } else if (e.type === 'media') {
        spinner.stop();
        console.log(`  ${c.green('✦')} ${e.kind}: ${c.under(e.file)}`);
      }
    },
    confirm: async (q, info = {}) => {
      spinner.stop();
      confirming = true;
      const title = info.kind === 'computer' ? 'Έλεγχος υπολογιστή' : info.kind === 'media' ? 'Παραγωγή πολυμέσων (χρέωση)' : 'Έγκριση';
      console.log(box(title, `${info.tool ?? ''}\n${info.detail ?? q}`));
      try {
        const a = (await ask(rl, `${c.yellow('?')} ${c.bold('y')} ναι · ${c.bold('a')} πάντα σε αυτή τη συνεδρία · ${c.bold('n')} όχι › `)).trim().toLowerCase();
        return a === 'y' || a === 'a' || a === 'ναι' ? (a === 'a' ? 'a' : 'y') : 'n';
      } catch {
        return 'n';
      } finally {
        confirming = false;
        spinner.start('σκέφτομαι');
      }
    },
  };

  const memory = new Memory();
  const mcp = await ensureMcp(cfg, { log: () => {} });
  const agent = createAgent({ cfg, io, cwd: opts.cwd, memory, mcpTools: mcp.tools, permissionMode: permission, persist: true });
  agent.mode = opts.mode;
  if (opts.model) {
    const hit = findModel(cfg.catalog, opts.model);
    if (!hit) console.log(c.red(`Το μοντέλο "${opts.model}" δεν υπάρχει στον κατάλογο. Δες /models.`));
    else agent.modelOverride = hit;
  }
  if (opts.resume) {
    try {
      const id = opts.resume === 'last' ? listSessions(undefined, { limit: 50 }).find((s) => s.source === 'chat')?.id : opts.resume;
      if (id) {
        agent.restore(loadSession(id));
        console.log(c.gray(`Συνέχεια συνεδρίας «${agent.title}» (${agent.history.length} μηνύματα)`));
      }
    } catch (err) {
      console.log(c.red(err.message));
    }
  }

  // Esc: διακοπή της τρέχουσας απάντησης. Ctrl+C: διακοπή ή έξοδος.
  if (input.isTTY) {
    readline.emitKeypressEvents(input);
    input.on('keypress', (_s, key) => {
      if (key?.name === 'escape' && agent.running && !confirming) agent.abort();
    });
  }
  let lastSigint = 0;
  rl.on('SIGINT', () => {
    if (agent.running && !confirming) {
      agent.abort();
      return;
    }
    if (Date.now() - lastSigint < 1500) {
      rl.close();
      return;
    }
    lastSigint = Date.now();
    console.log(c.gray('\n(Ctrl+C ξανά για έξοδο)'));
    rl.prompt();
  });

  const runTurn = async (text, extra = {}) => {
    spinner.start('σκέφτομαι');
    try {
      await agent.run(text, extra);
    } catch (err) {
      console.log(c.red(`Σφάλμα: ${err.message}`));
      process.exitCode = 1;
    } finally {
      spinner.stop();
      renderer.end();
    }
    if (agent.usage.input) console.log(c.gray(`  ${agent.lastChoice ? `${agent.lastChoice.model} · ` : ''}${formatUsage(agent.usage, agent.contextInfo())}`));
  };

  if (oneShotPrompt) {
    await runTurn(oneShotPrompt);
    rl.close();
    closeMcp();
    stopAllBackground();
    return;
  }

  const modelLabel = () => (agent.modelOverride ? `${agent.modelOverride.provider}/${agent.modelOverride.model}` : `αυτόματο (${agent.mode})`);
  console.log(
    banner({
      providers: Object.keys(agent.providers),
      model: modelLabel(),
      mode: `${agent.permissionMode} ${c.gray(`· ${MODE_LABELS[agent.permissionMode]}`)}`,
      cwd: opts.cwd,
      media: agent.media?.available ? `${agent.media.provider.name} ${c.gray(`→ ${agent.media.outputDir}`)}` : c.gray('χρειάζεται κλειδί OpenRouter/OpenAI'),
      computer: agent.computer ? c.gray('κλειστό (/computer on)') : c.gray('απενεργοποιημένο'),
      schedules: `${new ScheduleStore().list().filter((j) => j.enabled).length} ενεργές ${c.gray('(/schedule)')}`,
    }),
  );
  const instr = findInstructions(opts.cwd);
  if (instr.length) console.log(c.gray(`  οδηγίες: ${instr.map((i) => path.basename(i.file)).join(', ')}`));
  if (mcp.errors.length) console.log(c.yellow(`  MCP: ${mcp.errors.map((e) => `${e.name} ✗`).join(', ')}`));
  if (mcp.clients.length) console.log(c.gray(`  MCP: ${mcp.clients.map((m) => `${m.name} (${m.tools.length})`).join(', ')}`));

  const custom = () => loadCommands(opts.cwd);
  const commands = {
    '/help': () => {
      const rows = [
        ['/model [id|auto]', 'δες ή άλλαξε μοντέλο'],
        ['/models [φίλτρο]', 'κατάλογος μοντέλων'],
        ['/mode <auto|fast|balanced|strong>', 'βαθμίδα αυτόματης επιλογής'],
        ['/permissions [mode]', `άδειες: ${PERMISSION_MODES.join(', ')}`],
        ['/plan', 'εναλλαγή λειτουργίας σχεδίου (μόνο ανάγνωση)'],
        ['/yes', 'εναλλαγή αυτόματης έγκρισης'],
        ['/computer on|off', 'computer use για αυτή τη συνεδρία'],
        ['/image <περιγραφή>', 'δημιουργία εικόνας'],
        ['/video <περιγραφή>', 'δημιουργία βίντεο'],
        ['/speak <κείμενο>', 'κείμενο σε ομιλία'],
        ['/media', 'ρυθμίσεις και τελευταία πολυμέσα'],
        ['/schedule [list|add|rm|run|logs]', 'προγραμματισμένες εργασίες'],
        ['/todos', 'λίστα εργασιών'],
        ['/compact [οδηγίες]', 'σύνοψη ιστορικού'],
        ['/context', 'χρήση context'],
        ['/cost', 'tokens και κόστος'],
        ['/resume [id]', 'συνέχεια παλιάς συνομιλίας'],
        ['/clear', 'νέα συνομιλία'],
        ['/init', 'δημιουργία HEXACORE.md'],
        ['/memory [λέξεις] · /remember <κείμενο>', 'μνήμη'],
        ['/mcp', 'κατάσταση MCP servers'],
        ['/key <provider> <κλειδί>', 'αποθήκευση API key'],
        ['/keys', 'αποθηκευμένα κλειδιά (με μάσκα)'],
        ['/key delete <provider>', 'διαγραφή κλειδιού'],
        ['/exit', 'έξοδος'],
      ];
      console.log(rows.map(([a, b]) => `  ${c.accent(a.padEnd(40))} ${c.gray(b)}`).join('\n'));
      const cc = custom();
      if (cc.length) console.log(`\n${c.bold('Δικές σου εντολές')}\n${cc.map((x) => `  ${c.accent(`/${x.name}`.padEnd(40))} ${c.gray(x.description)}`).join('\n')}`);
    },
    '/models': (arg) => {
      const f = arg.toLowerCase();
      cfg.catalog
        .filter((m) => !f || `${m.provider}/${m.model}`.toLowerCase().includes(f))
        .forEach((m) => console.log(`  ${c.accent(`${m.provider}/${m.model}`)}  ${c.gray(`[${m.tier} · ${m.tierSource}${m.price === undefined ? '' : ` · $${m.price}/1M`}]`)}`));
    },
    '/model': (arg) => {
      if (!arg) return console.log(`Μοντέλο: ${modelLabel()}`);
      if (arg === 'auto') {
        agent.modelOverride = null;
        return console.log('Μοντέλο: αυτόματο');
      }
      const hit = findModel(cfg.catalog, arg);
      if (!hit) return console.log(c.red(`Το "${arg}" δεν υπάρχει στον κατάλογο. Πρόσθεσέ το από το dashboard (Ρυθμίσεις → Μοντέλα) ή δες /models.`));
      agent.modelOverride = hit;
      console.log(`Μοντέλο: ${hit.provider}/${hit.model} [${hit.tier}]`);
    },
    '/mode': (arg) => {
      if (!TIERS.includes(arg)) return console.log(`Επίτρεπτα: ${TIERS.join(', ')}`);
      agent.mode = arg;
      console.log(`Βαθμίδα: ${arg}`);
    },
    '/permissions': (arg) => {
      if (!arg) {
        console.log(`Άδειες: ${c.bold(agent.permissionMode)} (${MODE_LABELS[agent.permissionMode]})`);
        console.log(c.gray(`allow: ${agent.permissions.allow.join(', ') || '—'} · deny: ${agent.permissions.deny.join(', ') || '—'} · πάντα: ${[...agent.alwaysAllowed].join(', ') || '—'}`));
        return;
      }
      agent.setPermissionMode(arg);
      console.log(`Άδειες: ${arg} (${MODE_LABELS[arg]})`);
    },
    '/plan': () => {
      agent.setPermissionMode(agent.permissionMode === 'plan' ? 'default' : 'plan');
      console.log(`Άδειες: ${agent.permissionMode} (${MODE_LABELS[agent.permissionMode]})`);
    },
    '/yes': () => {
      agent.autoApprove = !agent.autoApprove;
      console.log(`Αυτόματη έγκριση: ${agent.autoApprove ? c.yellow('ON') : 'OFF'}`);
    },
    '/computer': (arg) => {
      if (!agent.computer) return console.log('Το computer use είναι απενεργοποιημένο στις ρυθμίσεις (defaults.computerUse=false).');
      if (arg === 'on') {
        agent.computerEnabled = true;
        console.log(box('Computer use ΑΝΟΙΧΤΟ', 'Ο agent μπορεί να βλέπει την οθόνη σου.\nΚάθε κλικ/πληκτρολόγηση θα ζητά έγκριση (εκτός αν πεις «πάντα»).\n/computer off για κλείσιμο.', c.red));
      } else if (arg === 'off') {
        agent.computerEnabled = false;
        agent.alwaysAllowed.delete('computer_action');
        console.log('Computer use: κλειστό');
      } else console.log(`Computer use: ${agent.computerEnabled ? c.red('ανοιχτό') : 'κλειστό'} (/computer on|off)`);
    },
    '/image': (arg) => (arg ? runTurn(`Δημιούργησε εικόνα με generate_image. Περιγραφή: ${arg}`) : console.log('Χρήση: /image <περιγραφή>')),
    '/video': (arg) => (arg ? runTurn(`Δημιούργησε βίντεο με generate_video. Περιγραφή: ${arg}`) : console.log('Χρήση: /video <περιγραφή>')),
    '/speak': (arg) => (arg ? runTurn(`Μετάτρεψε σε ομιλία με generate_speech ακριβώς αυτό το κείμενο: ${arg}`) : console.log('Χρήση: /speak <κείμενο>')),
    '/media': () => {
      if (!agent.media?.available) return console.log('Δεν υπάρχει πάροχος πολυμέσων. Βάλε κλειδί OpenRouter: /key openrouter <κλειδί>');
      for (const k of ['image', 'video', 'speech', 'audio', 'transcribe']) {
        const s = agent.media.settingsFor(k);
        if (s.model) console.log(`  ${c.accent(k.padEnd(11))} ${s.model}${s.voice ? c.gray(` · ${s.voice}`) : ''}`);
      }
      console.log(c.gray(`  φάκελος: ${agent.media.outputDir}`));
      const recent = agent.media.list({ limit: 5 });
      if (recent.length) console.log(recent.map((e) => `  ${c.green('✦')} ${e.kind} ${c.gray(e.file)}`).join('\n'));
    },
    '/schedule': async (arg) => {
      const parts = arg.match(/"[^"]*"|\S+/g)?.map((s) => s.replace(/^"|"$/g, '')) ?? [];
      await cmdSchedule(parts.length ? parts : ['list']);
    },
    '/todos': () => console.log(agent.todos.length ? formatTodos(agent.todos) : '(καμία λίστα)'),
    '/compact': async (arg) => {
      spinner.start('συνοψίζω');
      try {
        const r = await agent.compact({ instructions: arg });
        spinner.stop();
        console.log(r.summarized ? `${c.green('✓')} Συνόψισα ${r.summarized} μηνύματα.` : 'Δεν υπάρχει αρκετό ιστορικό για σύνοψη.');
      } catch (err) {
        spinner.stop();
        console.log(c.red(err.message));
      }
    },
    '/context': () => {
      const i = agent.contextInfo();
      const bar = '█'.repeat(Math.round(i.percent / 5)).padEnd(20, '░');
      console.log(`  ${c.accent(bar)} ${i.percent}%  ${c.gray(`~${i.used.toLocaleString()} / ${i.window.toLocaleString()} tokens · ${agent.history.length} μηνύματα`)}`);
    },
    '/cost': () => console.log(`  ${formatUsage(agent.usage, agent.contextInfo())}`),
    '/resume': (arg) => {
      if (!arg) {
        const list = listSessions(undefined, { limit: 15 });
        if (!list.length) return console.log('Δεν υπάρχουν αποθηκευμένες συνομιλίες.');
        list.forEach((s) => console.log(`  ${c.accent(s.id)}  ${s.title}  ${c.gray(`${new Date(s.updatedAt).toLocaleString('el-GR')} · ${s.messages} μηνύματα${s.source !== 'chat' ? ` · ${s.source}` : ''}`)}`));
        return console.log(c.gray('  /resume <id>'));
      }
      agent.restore(loadSession(arg));
      console.log(`${c.green('✓')} Συνέχεια «${agent.title}»`);
    },
    '/clear': () => {
      agent.clear();
      console.log('Νέα συνομιλία.');
    },
    '/init': () => {
      const r = initInstructionsFile(opts.cwd);
      console.log(r.created ? `${c.green('✓')} Δημιουργήθηκε ${r.file}. Συμπλήρωσέ το ή ζήτα: «διάβασε το έργο και συμπλήρωσε το HEXACORE.md».` : `Υπάρχει ήδη: ${r.file}`);
    },
    '/memory': (arg) => {
      const hits = arg ? memory.search(arg) : memory.list();
      if (!hits.length) return console.log('(καμία μνήμη)');
      hits.forEach((m) => console.log(`  ${c.accent(`[${m.type}]`)} ${m.name}: ${c.gray(m.description)}`));
    },
    '/remember': (arg) => {
      if (!arg) return console.log('Γράψε τι να θυμάμαι.');
      const r = memory.save({ name: arg.slice(0, 60), description: arg, type: 'user', content: arg });
      console.log(`${c.green('✓')} Αποθηκεύτηκε: ${r.file}`);
    },
    '/mcp': () => {
      const st = mcpStatus();
      if (!st.length) return console.log('Κανένας MCP server. Πρόσθεσε στο ~/.harness/config.json: "mcpServers": { "όνομα": { "command": "node", "args": ["server.js"] } }');
      st.forEach((s) => console.log(`  ${s.ok ? c.green('●') : c.red('●')} ${s.name} ${c.gray(s.ok ? `${s.tools} εργαλεία` : s.error)}`));
    },
    '/keys': () => {
      const keys = listApiKeys();
      if (!keys.length) return console.log('Δεν υπάρχει αποθηκευμένο κλειδί. Πρόσθεσε με /key <provider> <κλειδί>.');
      const src = { settings: 'αποθηκευμένο στο harness', project: 'harness.config.json', env: 'μεταβλητή περιβάλλοντος' };
      keys.forEach((k) =>
        console.log(`  ${k.active ? c.green('●') : c.gray('○')} ${k.provider.padEnd(11)} ${k.masked.padEnd(20)} ${c.gray(`${src[k.source]}${k.source === 'env' ? ` (${k.where})` : ''}`)}`)
      );
      console.log(c.gray('  Διαγραφή: /key delete <provider>'));
    },
    '/key': (arg) => {
      const [name, ...rest] = arg.split(' ');
      if (name === 'delete' || name === 'rm') {
        const provider = rest.join('').trim();
        if (!KEY_PROVIDERS.includes(provider)) return console.log(`Χρήση: /key delete <${KEY_PROVIDERS.join('|')}>`);
        if (!deleteApiKey(provider)) return console.log(`Δεν υπάρχει αποθηκευμένο κλειδί ${provider} στις Ρυθμίσεις. Αν είναι μεταβλητή περιβάλλοντος, αφαίρεσέ τη από τα Windows.`);
        return console.log(`${c.green('✓')} Το κλειδί ${provider} διαγράφηκε. Άνοιξε ξανά το harness για να ισχύσει.`);
      }
      if (!name) return commands['/keys']();
      const key = rest.join('').trim();
      if (!KEY_PROVIDERS.includes(name) || !key) return console.log(`Χρήση: /key <${KEY_PROVIDERS.join('|')}> <κλειδί>`);
      const file = saveApiKey(name, key);
      console.log(`${c.green('✓')} Αποθηκεύτηκε στο ${file}. Άνοιξε ξανά το harness για να ισχύσει.`);
    },
  };

  const prompt = () => {
    const tag = agent.permissionMode === 'default' ? '' : c.yellow(`[${agent.permissionMode}] `);
    const comp = agent.computerEnabled ? c.red('[computer] ') : '';
    return `\n${tag}${comp}${c.accent('›')} `;
  };

  let buffer = '';
  while (true) {
    let line;
    try {
      line = await ask(rl, buffer ? c.gray('… ') : prompt());
    } catch {
      break; // κλειστό stdin
    }
    // Γραμμή που τελειώνει σε \ συνεχίζει στην επόμενη (πολλές γραμμές).
    if (line.endsWith('\\')) {
      buffer += `${line.slice(0, -1)}\n`;
      continue;
    }
    line = (buffer + line).trim();
    buffer = '';
    if (!line) continue;
    if (line === '/exit' || line === '/quit') break;
    if (line.startsWith('/')) {
      const [cmd, ...rest] = line.split(' ');
      const arg = rest.join(' ').trim();
      try {
        if (commands[cmd]) await commands[cmd](arg);
        else {
          const cc = custom().find((x) => `/${x.name}` === cmd);
          if (!cc) console.log(`Άγνωστη εντολή ${cmd}. Δες /help.`);
          else {
            if (cc.meta.mode && PERMISSION_MODES.includes(cc.meta.mode)) agent.setPermissionMode(cc.meta.mode);
            await runTurn(expandCommand(cc, arg));
          }
        }
      } catch (err) {
        console.log(c.red(err.message));
      }
      continue;
    }
    // @διαδρομή εικόνας μέσα στο μήνυμα: η εικόνα επισυνάπτεται για να τη δει το μοντέλο.
    const images = [];
    for (const m of line.matchAll(/@("[^"]+\.(?:png|jpe?g|webp|gif)"|\S+\.(?:png|jpe?g|webp|gif))/gi)) {
      const p = path.resolve(opts.cwd, m[1].replace(/"/g, ''));
      if (fs.existsSync(p) && fs.statSync(p).size < 5_000_000) {
        const ext = path.extname(p).slice(1).toLowerCase();
        images.push({ mediaType: `image/${ext === 'jpg' ? 'jpeg' : ext}`, data: fs.readFileSync(p).toString('base64') });
      }
    }
    await runTurn(line, { images });
  }
  rl.close();
  closeMcp();
  stopAllBackground();
  console.log(c.gray(`Αντίο. Η συνομιλία αποθηκεύτηκε (hexacore --continue για συνέχεια).`));
  process.exit(0);
}

main().catch((err) => {
  console.error(`Σφάλμα: ${err.message}`);
  process.exitCode = 1;
});
