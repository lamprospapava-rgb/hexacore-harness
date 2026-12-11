// Computer use: στιγμιότυπο οθόνης, ποντίκι και πληκτρολόγιο.
//   Windows: PowerShell + System.Drawing + user32 (χωρίς εγκατάσταση)
//   Linux:   xdotool + (import | scrot | gnome-screenshot)
//   macOS:   screencapture + cliclick (brew install cliclick) + osascript
// Τα δεδομένα (κείμενο, πλήκτρα) περνούν με μεταβλητές περιβάλλοντος, ποτέ μέσα στο script, ώστε να μη γίνεται injection.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const MAX_WIDTH = 1366; // το στιγμιότυπο μικραίνει για να κοστίζει λιγότερα tokens

function run(bin, args, { env = {}, timeoutMs = 30_000, input } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { env: { ...process.env, ...env }, windowsHide: true });
    const out = [];
    const err = [];
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`${bin}: timeout`));
    }, timeoutMs);
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => err.push(d));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e.code === 'ENOENT' ? new Error(`Δεν βρέθηκε το πρόγραμμα "${bin}".`) : e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(out).toString('utf8');
      if (code !== 0) reject(new Error(`${bin} (exit ${code}): ${Buffer.concat(err).toString('utf8').slice(0, 500)}`));
      else resolve(stdout);
    });
    if (input) child.stdin.end(input);
    else child.stdin.end();
  });
}

// ------------------------------------------------------------------ Windows

const WIN_PRELUDE = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
if (-not ('HxUser32' -as [type])) {
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class HxUser32 {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, int dx, int dy, int data, IntPtr extra);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, IntPtr extra);
  public struct POINT { public int X; public int Y; }
}
"@
}
[void][HxUser32]::SetProcessDPIAware()
`;

const WIN_SCREENSHOT = `
$s = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$bmp = New-Object System.Drawing.Bitmap $s.Width, $s.Height
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($s.Left, $s.Top, 0, 0, $bmp.Size)
$max = [int]$env:HX_MAXW
$w = $s.Width; $h = $s.Height
if ($w -gt $max) { $h = [int]([math]::Round($h * $max / $w)); $w = $max }
$out = New-Object System.Drawing.Bitmap $w, $h
$g2 = [System.Drawing.Graphics]::FromImage($out)
$g2.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$g2.DrawImage($bmp, 0, 0, $w, $h)
$codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }
$p = New-Object System.Drawing.Imaging.EncoderParameters 1
$p.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter ([System.Drawing.Imaging.Encoder]::Quality), 80L
$out.Save($env:HX_FILE, $codec, $p)
Write-Output "$($s.Width) $($s.Height) $w $h"
`;

const WIN_MOUSE = `
$x = [int]$env:HX_X; $y = [int]$env:HX_Y
$btn = $env:HX_BUTTON
$down = @{ left = 0x02; right = 0x08; middle = 0x20 }[$btn]
$up = @{ left = 0x04; right = 0x10; middle = 0x40 }[$btn]
switch ($env:HX_ACTION) {
  'move' { [void][HxUser32]::SetCursorPos($x, $y) }
  'click' {
    [void][HxUser32]::SetCursorPos($x, $y); Start-Sleep -Milliseconds 40
    for ($i = 0; $i -lt [int]$env:HX_COUNT; $i++) { [HxUser32]::mouse_event($down, 0, 0, 0, [IntPtr]::Zero); [HxUser32]::mouse_event($up, 0, 0, 0, [IntPtr]::Zero); Start-Sleep -Milliseconds 60 }
  }
  'drag' {
    [void][HxUser32]::SetCursorPos($x, $y); Start-Sleep -Milliseconds 60
    [HxUser32]::mouse_event(0x02, 0, 0, 0, [IntPtr]::Zero); Start-Sleep -Milliseconds 80
    $x2 = [int]$env:HX_X2; $y2 = [int]$env:HX_Y2
    for ($i = 1; $i -le 12; $i++) { [void][HxUser32]::SetCursorPos([int]($x + ($x2 - $x) * $i / 12), [int]($y + ($y2 - $y) * $i / 12)); Start-Sleep -Milliseconds 25 }
    [HxUser32]::mouse_event(0x04, 0, 0, 0, [IntPtr]::Zero)
  }
  'scroll' {
    [void][HxUser32]::SetCursorPos($x, $y); Start-Sleep -Milliseconds 40
    [HxUser32]::mouse_event(0x0800, 0, 0, [int]$env:HX_DELTA, [IntPtr]::Zero)
  }
  'position' { $p = New-Object HxUser32+POINT; [void][HxUser32]::GetCursorPos([ref]$p); Write-Output "$($p.X) $($p.Y)" }
}
`;

const WIN_TYPE = `
$t = $env:HX_TEXT
$escaped = [regex]::Replace($t, '[+^%~(){}\\[\\]]', { param($m) '{' + $m.Value + '}' })
$escaped = $escaped -replace "\`r?\`n", '{ENTER}'
[System.Windows.Forms.SendKeys]::SendWait($escaped)
`;

const WIN_KEY = `
$codes = $env:HX_VKS -split ',' | ForEach-Object { [byte][int]$_ }
$ext = $env:HX_EXT -split ',' | ForEach-Object { [int]$_ }
for ($i = 0; $i -lt $codes.Count; $i++) { [HxUser32]::keybd_event($codes[$i], 0, [uint32]$ext[$i], [IntPtr]::Zero); Start-Sleep -Milliseconds 20 }
for ($i = $codes.Count - 1; $i -ge 0; $i--) { [HxUser32]::keybd_event($codes[$i], 0, [uint32]($ext[$i] -bor 2), [IntPtr]::Zero); Start-Sleep -Milliseconds 20 }
`;

export const VK = {
  ctrl: 0x11, control: 0x11, shift: 0x10, alt: 0x12, win: 0x5b, windows: 0x5b, super: 0x5b, cmd: 0x5b, meta: 0x5b,
  enter: 0x0d, return: 0x0d, tab: 0x09, esc: 0x1b, escape: 0x1b, backspace: 0x08, delete: 0x2e, del: 0x2e, insert: 0x2d,
  space: 0x20, up: 0x26, down: 0x28, left: 0x25, right: 0x27, home: 0x24, end: 0x23, pageup: 0x21, pagedown: 0x22,
  capslock: 0x14, printscreen: 0x2c, menu: 0x5d,
};
const EXTENDED = new Set([0x2e, 0x2d, 0x26, 0x28, 0x25, 0x27, 0x24, 0x23, 0x21, 0x22, 0x5b, 0x5d]);
for (let i = 1; i <= 12; i++) VK[`f${i}`] = 0x6f + i;

// "ctrl+shift+t" → κωδικοί virtual-key των Windows.
export function parseKeyCombo(combo) {
  const parts = String(combo).toLowerCase().split('+').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) throw new Error('Κενός συνδυασμός πλήκτρων');
  return parts.map((k) => {
    if (VK[k] !== undefined) return VK[k];
    if (/^[a-z]$/.test(k)) return k.toUpperCase().charCodeAt(0);
    if (/^[0-9]$/.test(k)) return k.charCodeAt(0);
    throw new Error(`Άγνωστο πλήκτρο "${k}"`);
  });
}

function powershell(script, env, timeoutMs) {
  const encoded = Buffer.from(WIN_PRELUDE + script, 'utf16le').toString('base64');
  return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], { env, timeoutMs });
}

const windowsBackend = {
  name: 'windows',
  async screenshot(file) {
    const out = await powershell(WIN_SCREENSHOT, { HX_FILE: file, HX_MAXW: String(MAX_WIDTH) });
    const [sw, sh, w, h] = out.trim().split(/\s+/).map(Number);
    return { screenW: sw, screenH: sh, width: w, height: h, mediaType: 'image/jpeg' };
  },
  async mouse(action, { x = 0, y = 0, x2 = 0, y2 = 0, button = 'left', count = 1, delta = 0 }) {
    const out = await powershell(WIN_MOUSE, {
      HX_ACTION: action, HX_X: String(x), HX_Y: String(y), HX_X2: String(x2), HX_Y2: String(y2),
      HX_BUTTON: button, HX_COUNT: String(count), HX_DELTA: String(delta),
    });
    return out.trim();
  },
  async type(text) {
    await powershell(WIN_TYPE, { HX_TEXT: text }, 60_000);
  },
  async key(combo) {
    const vks = parseKeyCombo(combo);
    await powershell(WIN_KEY, { HX_VKS: vks.join(','), HX_EXT: vks.map((v) => (EXTENDED.has(v) ? 1 : 0)).join(',') });
  },
};

// ------------------------------------------------------------------ Linux (X11)

const XDO_KEYS = { ctrl: 'ctrl', control: 'ctrl', shift: 'shift', alt: 'alt', win: 'super', super: 'super', cmd: 'super', meta: 'super', enter: 'Return', return: 'Return', esc: 'Escape', escape: 'Escape', backspace: 'BackSpace', delete: 'Delete', del: 'Delete', tab: 'Tab', space: 'space', up: 'Up', down: 'Down', left: 'Left', right: 'Right', home: 'Home', end: 'End', pageup: 'Prior', pagedown: 'Next' };

const linuxBackend = {
  name: 'linux',
  async screenshot(file) {
    const raw = file.replace(/\.\w+$/, '.png');
    const attempts = [
      ['import', ['-window', 'root', raw]],
      ['scrot', ['-o', raw]],
      ['gnome-screenshot', ['-f', raw]],
    ];
    let lastErr;
    for (const [bin, args] of attempts) {
      try {
        await run(bin, args);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
      }
    }
    if (lastErr) throw new Error('Δεν βρέθηκε εργαλείο στιγμιότυπου (εγκατάστησε imagemagick ή scrot).');
    let size = '0 0';
    try {
      size = await run('identify', ['-format', '%w %h', raw]);
    } catch {
      // χωρίς identify: χωρίς σμίκρυνση
    }
    const [sw, sh] = size.trim().split(/\s+/).map(Number);
    if (sw > MAX_WIDTH) {
      const h = Math.round((sh * MAX_WIDTH) / sw);
      await run('convert', [raw, '-resize', `${MAX_WIDTH}x${h}`, '-quality', '80', file]);
      return { screenW: sw, screenH: sh, width: MAX_WIDTH, height: h, mediaType: 'image/jpeg' };
    }
    fs.renameSync(raw, file.replace(/\.\w+$/, '.png'));
    return { screenW: sw || 0, screenH: sh || 0, width: sw || 0, height: sh || 0, mediaType: 'image/png', file: file.replace(/\.\w+$/, '.png') };
  },
  async mouse(action, { x = 0, y = 0, x2 = 0, y2 = 0, button = 'left', count = 1, delta = 0 }) {
    const b = { left: '1', middle: '2', right: '3' }[button] ?? '1';
    if (action === 'move') return run('xdotool', ['mousemove', String(x), String(y)]);
    if (action === 'click') return run('xdotool', ['mousemove', String(x), String(y), 'click', '--repeat', String(count), b]);
    if (action === 'drag') return run('xdotool', ['mousemove', String(x), String(y), 'mousedown', '1', 'mousemove', String(x2), String(y2), 'mouseup', '1']);
    if (action === 'scroll') {
      const notches = Math.max(1, Math.round(Math.abs(delta) / 120));
      return run('xdotool', ['mousemove', String(x), String(y), 'click', '--repeat', String(notches), delta > 0 ? '4' : '5']);
    }
    if (action === 'position') {
      const out = await run('xdotool', ['getmouselocation', '--shell']);
      const X = out.match(/X=(\d+)/)?.[1];
      const Y = out.match(/Y=(\d+)/)?.[1];
      return `${X} ${Y}`;
    }
  },
  async type(text) {
    await run('xdotool', ['type', '--delay', '15', '--', text], { timeoutMs: 60_000 });
  },
  async key(combo) {
    const keys = String(combo).toLowerCase().split('+').map((k) => XDO_KEYS[k.trim()] ?? k.trim()).join('+');
    await run('xdotool', ['key', keys]);
  },
};

// ------------------------------------------------------------------ macOS

const macBackend = {
  name: 'macos',
  async screenshot(file) {
    const raw = file.replace(/\.\w+$/, '.png');
    await run('screencapture', ['-x', '-t', 'png', raw]);
    let sw = 0;
    let sh = 0;
    try {
      const info = await run('sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', raw]);
      sw = Number(info.match(/pixelWidth:\s*(\d+)/)?.[1]);
      sh = Number(info.match(/pixelHeight:\s*(\d+)/)?.[1]);
    } catch {
      // χωρίς sips
    }
    if (sw > MAX_WIDTH) {
      await run('sips', ['-s', 'format', 'jpeg', '-Z', String(MAX_WIDTH), raw, '--out', file]);
      const h = Math.round((sh * MAX_WIDTH) / sw);
      return { screenW: sw, screenH: sh, width: MAX_WIDTH, height: h, mediaType: 'image/jpeg' };
    }
    return { screenW: sw, screenH: sh, width: sw, height: sh, mediaType: 'image/png', file: raw };
  },
  async mouse(action, { x = 0, y = 0, x2 = 0, y2 = 0, button = 'left', count = 1 }) {
    const c = button === 'right' ? 'rc' : count === 2 ? 'dc' : 'c';
    if (action === 'move') return run('cliclick', [`m:${x},${y}`]);
    if (action === 'click') return run('cliclick', [`${c}:${x},${y}`]);
    if (action === 'drag') return run('cliclick', [`dd:${x},${y}`, `du:${x2},${y2}`]);
    if (action === 'position') return run('cliclick', ['p']);
    throw new Error('Η κύλιση δεν υποστηρίζεται ακόμα στο macOS.');
  },
  async type(text) {
    await run('osascript', ['-e', 'on run argv', '-e', 'tell application "System Events" to keystroke (item 1 of argv)', '-e', 'end run', text]);
  },
  async key(combo) {
    const parts = String(combo).toLowerCase().split('+');
    const key = parts.pop();
    const mods = parts.map((m) => ({ cmd: 'command down', meta: 'command down', win: 'command down', ctrl: 'control down', shift: 'shift down', alt: 'option down' })[m]).filter(Boolean);
    const codes = { enter: 36, return: 36, tab: 48, space: 49, esc: 53, escape: 53, backspace: 51, delete: 117, left: 123, right: 124, down: 125, up: 126 };
    const action = codes[key] !== undefined ? `key code ${codes[key]}` : `keystroke "${key.replace(/["\\]/g, '')}"`;
    await run('osascript', ['-e', `tell application "System Events" to ${action}${mods.length ? ` using {${mods.join(', ')}}` : ''}`]);
  },
};

export function pickBackend(platform = process.platform) {
  if (platform === 'win32') return windowsBackend;
  if (platform === 'darwin') return macBackend;
  return linuxBackend;
}

// Κρατά την κλίμακα του τελευταίου στιγμιότυπου: το μοντέλο δίνει συντεταγμένες πάνω στην εικόνα
// που είδε και εδώ μετατρέπονται σε πραγματικά pixels οθόνης.
export class Computer {
  constructor({ backend = pickBackend(), tmpDir = os.tmpdir() } = {}) {
    this.backend = backend;
    this.tmpDir = tmpDir;
    this.scale = { x: 1, y: 1 };
    this.last = null;
  }

  toScreen(x, y) {
    return { x: Math.round(Number(x) * this.scale.x), y: Math.round(Number(y) * this.scale.y) };
  }

  async screenshot() {
    const file = path.join(this.tmpDir, `hexacore-screen-${process.pid}-${Date.now()}.jpg`);
    const info = await this.backend.screenshot(file);
    const real = info.file ?? file;
    try {
      const data = fs.readFileSync(real);
      if (info.screenW && info.width) this.scale = { x: info.screenW / info.width, y: info.screenH / info.height };
      this.last = { width: info.width, height: info.height };
      return { mediaType: info.mediaType, data: data.toString('base64'), width: info.width, height: info.height, screenW: info.screenW, screenH: info.screenH };
    } finally {
      fs.rmSync(real, { force: true });
    }
  }

  async act({ action, x, y, x2, y2, text, keys, button = 'left', amount = 3, direction = 'down', seconds = 1 }) {
    const needXY = ['click', 'double_click', 'right_click', 'middle_click', 'move', 'drag', 'scroll'];
    if (needXY.includes(action) && (x === undefined || y === undefined)) throw new Error(`Το ${action} θέλει x και y (συντεταγμένες του στιγμιότυπου).`);
    const p = needXY.includes(action) ? this.toScreen(x, y) : null;
    switch (action) {
      case 'click':
        await this.backend.mouse('click', { ...p, button, count: 1 });
        return `Κλικ (${button}) στο ${x},${y}`;
      case 'double_click':
        await this.backend.mouse('click', { ...p, button: 'left', count: 2 });
        return `Διπλό κλικ στο ${x},${y}`;
      case 'right_click':
        await this.backend.mouse('click', { ...p, button: 'right', count: 1 });
        return `Δεξί κλικ στο ${x},${y}`;
      case 'middle_click':
        await this.backend.mouse('click', { ...p, button: 'middle', count: 1 });
        return `Μεσαίο κλικ στο ${x},${y}`;
      case 'move':
        await this.backend.mouse('move', p);
        return `Ποντίκι στο ${x},${y}`;
      case 'drag': {
        if (x2 === undefined || y2 === undefined) throw new Error('Το drag θέλει x2 και y2.');
        const q = this.toScreen(x2, y2);
        await this.backend.mouse('drag', { ...p, x2: q.x, y2: q.y });
        return `Σύρσιμο από ${x},${y} σε ${x2},${y2}`;
      }
      case 'scroll': {
        const n = Math.min(Math.max(Number(amount) || 3, 1), 30);
        await this.backend.mouse('scroll', { ...p, delta: (direction === 'up' ? 1 : -1) * 120 * n });
        return `Κύλιση ${direction === 'up' ? 'πάνω' : 'κάτω'} ${n} στο ${x},${y}`;
      }
      case 'type':
        if (typeof text !== 'string' || !text) throw new Error('Το type θέλει text.');
        await this.backend.type(text);
        return `Πληκτρολογήθηκαν ${text.length} χαρακτήρες`;
      case 'key':
        if (!keys) throw new Error('Το key θέλει keys, π.χ. "ctrl+s" ή "enter".');
        await this.backend.key(keys);
        return `Πλήκτρα: ${keys}`;
      case 'wait': {
        const s = Math.min(Math.max(Number(seconds) || 1, 0.1), 30);
        await new Promise((r) => setTimeout(r, s * 1000));
        return `Αναμονή ${s}s`;
      }
      case 'cursor_position': {
        const out = await this.backend.mouse('position', {});
        const [sx, sy] = String(out).trim().split(/\s+/).map(Number);
        return `Ποντίκι στο ${Math.round(sx / this.scale.x)},${Math.round(sy / this.scale.y)} (συντεταγμένες στιγμιότυπου)`;
      }
      default:
        throw new Error(`Άγνωστη ενέργεια "${action}"`);
    }
  }
}
