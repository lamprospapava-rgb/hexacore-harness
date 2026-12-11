// Ενσωμάτωση με το λειτουργικό: εκκίνηση με τα Windows και ειδοποιήσεις επιφάνειας εργασίας.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STARTUP_NAME = 'Hexacore Harness.vbs';

function startupDir() {
  return path.join(process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
}

// Βάζει στο Startup των Windows ένα μικρό script που ξεκινά κρυφά τον server (dashboard + scheduler).
export function installStartup() {
  if (process.platform !== 'win32') {
    return 'Στο Linux/macOS πρόσθεσε στο crontab: @reboot cd "' + ROOT + '" && node src/index.js daemon';
  }
  const file = path.join(startupDir(), STARTUP_NAME);
  const vbs = [
    "' Hexacore Harness: ξεκινά τον server (dashboard + προγραμματισμένες εργασίες) κρυφά στην εκκίνηση.",
    'Set sh = CreateObject("WScript.Shell")',
    `sh.CurrentDirectory = "${ROOT.replace(/"/g, '""')}"`,
    'sh.Run "node src\\server.js", 0, False',
    '',
  ].join('\r\n');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, vbs, 'utf8');
  return `Εγκαταστάθηκε: ${file}\nΟ scheduler θα ξεκινά κρυφά με τα Windows. Αφαίρεση: hexacore schedule uninstall-startup`;
}

export function uninstallStartup() {
  if (process.platform !== 'win32') return 'Αφαίρεσε τη γραμμή από το crontab.';
  const file = path.join(startupDir(), STARTUP_NAME);
  if (!fs.existsSync(file)) return 'Δεν ήταν εγκατεστημένο.';
  fs.unlinkSync(file);
  return 'Αφαιρέθηκε από την εκκίνηση των Windows.';
}

export function isStartupInstalled() {
  return process.platform === 'win32' && fs.existsSync(path.join(startupDir(), STARTUP_NAME));
}

// Ειδοποίηση επιφάνειας εργασίας. Best-effort: αν αποτύχει, δεν πειράζει.
export function notify(title, message) {
  try {
    if (process.platform === 'win32') {
      const script = `
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$n = New-Object System.Windows.Forms.NotifyIcon
$n.Icon = [System.Drawing.SystemIcons]::Information
$n.BalloonTipTitle = $env:HX_TITLE
$n.BalloonTipText = $env:HX_MSG
$n.Visible = $true
$n.ShowBalloonTip(8000)
Start-Sleep -Seconds 9
$n.Dispose()`;
      const encoded = Buffer.from(script, 'utf16le').toString('base64');
      spawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded], {
        env: { ...process.env, HX_TITLE: String(title).slice(0, 60), HX_MSG: String(message).slice(0, 250) },
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      }).unref();
    } else if (process.platform === 'darwin') {
      spawn('osascript', ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run', title, message], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('notify-send', [title, message], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
    }
  } catch {
    // καμία ειδοποίηση
  }
}
