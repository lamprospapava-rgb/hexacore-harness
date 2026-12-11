// Hooks: εντολές του χρήστη που τρέχουν σε γεγονότα του agent (όπως στο Claude Code).
//   "hooks": {
//     "PreToolUse":  [{ "matcher": "run_shell|write_file", "command": "node check.js" }],
//     "PostToolUse": [{ "matcher": "edit_file", "command": "npx prettier --write ." }],
//     "Stop":        [{ "command": "echo done" }]
//   }
// Η εντολή παίρνει JSON στο stdin. Στο PreToolUse, exit code 2 μπλοκάρει το εργαλείο με μήνυμα το stderr.
import { spawn } from 'node:child_process';

export const HOOK_EVENTS = ['PreToolUse', 'PostToolUse', 'UserPromptSubmit', 'Stop'];

function runHook(command, payload, { cwd, timeoutMs = 60_000 }) {
  const isWin = process.platform === 'win32';
  const [bin, args] = isWin ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command]] : ['bash', ['-lc', command]];
  return new Promise((resolve) => {
    const child = spawn(bin, args, { cwd, windowsHide: true, env: { ...process.env, HEXACORE_HOOK: payload.event } });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: err.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: stdout.slice(0, 10_000), stderr: stderr.slice(0, 10_000) });
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

export class Hooks {
  constructor(config = {}, { cwd = process.cwd(), log = () => {} } = {}) {
    this.config = config ?? {};
    this.cwd = cwd;
    this.log = log;
  }

  #matching(event, toolName) {
    return (this.config[event] ?? []).filter((h) => {
      if (!h?.command) return false;
      if (!h.matcher || !toolName) return true;
      try {
        return new RegExp(`^(?:${h.matcher})$`).test(toolName);
      } catch {
        return h.matcher === toolName;
      }
    });
  }

  // Επιστρέφει { blocked, reason, notes }.
  async fire(event, data = {}) {
    const hooks = this.#matching(event, data.tool);
    const notes = [];
    for (const h of hooks) {
      const res = await runHook(h.command, { event, ...data }, { cwd: this.cwd, timeoutMs: (h.timeout ?? 60) * 1000 });
      if (res.code === 2 && (event === 'PreToolUse' || event === 'UserPromptSubmit')) {
        return { blocked: true, reason: res.stderr.trim() || `Μπλοκαρίστηκε από hook (${h.command})`, notes };
      }
      if (res.code !== 0) this.log(`hook ${event} (${h.command}): exit ${res.code} ${res.stderr.trim().slice(0, 200)}`);
      if (res.stdout.trim()) notes.push(res.stdout.trim());
    }
    return { blocked: false, notes };
  }
}
