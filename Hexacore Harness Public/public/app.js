// Hexacore dashboard. Όλο το κείμενο από το μοντέλο ή από αρχεία μπαίνει ως textContent ή περνά από escape:
// ποτέ δεν εκτελείται ως HTML.
'use strict';

const $ = (id) => document.getElementById(id);
const state = {
  status: null,
  page: 'chat',
  sessionId: null,
  session: null,
  sessions: [],
  busy: false,
  streamEl: null,
  streamText: '',
  tools: new Map(),
  attachments: [],
  studioKind: 'image',
  studioJob: null,
  galleryFilter: '',
  media: [],
  jobs: null,
  editingJob: null,
};

// ------------------------------------------------------------ βοηθητικά

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'style') el.setAttribute('style', v);
    else if (k in el && typeof v !== 'string') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}

async function api(path, body) {
  const res = await fetch(path, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  let data = {};
  try {
    data = await res.json();
  } catch {
    // κενή απάντηση
  }
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
}

function toast(text, kind = '') {
  const t = h('div', { class: `toast ${kind}`, text });
  $('toasts').append(t);
  setTimeout(() => t.remove(), 5000);
}

const money = (n) => `$${Number(n ?? 0).toFixed(n && n < 0.01 ? 4 : 2)}`;
const kfmt = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n ?? 0));
const when = (iso) => (iso ? new Date(iso).toLocaleString('el-GR', { dateStyle: 'short', timeStyle: 'short' }) : '—');
const mediaUrl = (file) => `/api/media/file?path=${encodeURIComponent(file)}`;
const kindOf = (mediaType = '') => (mediaType.startsWith('image/') ? 'image' : mediaType.startsWith('video/') ? 'video' : mediaType.startsWith('audio/') ? 'audio' : 'file');

// ---- markdown (ασφαλές: πρώτα escape, μετά μορφοποίηση) ----
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function inline(s) {
  return esc(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
    .replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, '$1<a href="$2" target="_blank" rel="noopener noreferrer">$2</a>');
}

function md(text) {
  const lines = String(text ?? '').split('\n');
  const out = [];
  let i = 0;
  let list = null;
  const closeList = () => {
    if (list) out.push(`</${list}>`);
    list = null;
  };
  while (i < lines.length) {
    const line = lines[i];
    const fence = line.match(/^\s*```(\S*)/);
    if (fence) {
      closeList();
      const code = [];
      i++;
      while (i < lines.length && !/^\s*```/.test(lines[i])) code.push(lines[i++]);
      i++;
      out.push(`<pre>${fence[1] ? `<span class="lang">${esc(fence[1])}</span>` : ''}<button class="small copy" data-copy>Αντιγραφή</button><code>${esc(code.join('\n'))}</code></pre>`);
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line) && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1] ?? '')) {
      closeList();
      const row = (l) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
      const head = row(line);
      i += 2;
      const body = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) body.push(row(lines[i++]));
      out.push(`<table><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join('')}</tr></thead><tbody>${body.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>`);
      continue;
    }
    let m;
    if ((m = line.match(/^(#{1,4})\s+(.*)$/))) {
      closeList();
      out.push(`<h${m[1].length}>${inline(m[2])}</h${m[1].length}>`);
    } else if ((m = line.match(/^\s*[-*+]\s+(.*)$/))) {
      if (list !== 'ul') {
        closeList();
        out.push('<ul>');
        list = 'ul';
      }
      out.push(`<li>${inline(m[1].replace(/^\[( |x)\]\s*/i, (x, c) => (c.trim() ? '☑ ' : '☐ ')))}</li>`);
    } else if ((m = line.match(/^\s*\d+[.)]\s+(.*)$/))) {
      if (list !== 'ol') {
        closeList();
        out.push('<ol>');
        list = 'ol';
      }
      out.push(`<li>${inline(m[1])}</li>`);
    } else if ((m = line.match(/^>\s?(.*)$/))) {
      closeList();
      out.push(`<blockquote>${inline(m[1])}</blockquote>`);
    } else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      closeList();
      out.push('<hr>');
    } else if (!line.trim()) {
      closeList();
    } else {
      closeList();
      const para = [line];
      while (i + 1 < lines.length && lines[i + 1].trim() && !/^(#{1,4}\s|\s*[-*+]\s|\s*\d+[.)]\s|\s*```|>)/.test(lines[i + 1])) para.push(lines[++i]);
      out.push(`<p>${para.map(inline).join('<br>')}</p>`);
    }
    i++;
  }
  closeList();
  return out.join('');
}

document.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-copy]');
  if (!btn) return;
  navigator.clipboard.writeText(btn.parentElement.querySelector('code').textContent);
  btn.textContent = 'Αντιγράφηκε';
  setTimeout(() => (btn.textContent = 'Αντιγραφή'), 1200);
});

// ------------------------------------------------------------ πλοήγηση

function showPage(name) {
  state.page = name;
  document.querySelectorAll('.nav[data-page]').forEach((b) => b.classList.toggle('active', b.dataset.page === name));
  document.querySelectorAll('.page').forEach((p) => (p.hidden = p.id !== `page-${name}`));
  if (name === 'gallery') loadGallery();
  if (name === 'automations') loadJobs();
  if (name === 'settings') renderSettings();
  if (name === 'studio') renderStudio();
  if (name === 'chat') $('input').focus();
}
document.querySelectorAll('.nav[data-page]').forEach((b) => (b.onclick = () => showPage(b.dataset.page)));

// ------------------------------------------------------------ κατάσταση

async function loadStatus() {
  state.status = await api('/api/status');
  const s = state.status;
  checkBuild(s);
  $('version').textContent = `v${s.version} · ${s.platform}`;
  $('setDot').hidden = s.hasProvider;
  // επιλογή μοντέλου
  const sel = $('selModel');
  const cur = state.session?.model ?? 'auto';
  sel.replaceChildren(h('option', { value: 'auto', text: `αυτόματο (${s.defaults.mode})` }), ...s.models.map((m) => h('option', { value: m.id, text: `${m.id} · ${m.tier}` })));
  sel.value = [...sel.options].some((o) => o.value === cur) ? cur : 'auto';
  $('selPerm').replaceChildren(...s.permissionModes.map((m) => h('option', { value: m.id, text: m.label })));
  $('selPerm').value = state.session?.permissionMode ?? s.defaults.permissionMode;
  updatePermPill();
  return s;
}

// ------------------------------------------------------------ συνομιλίες

async function loadSessions() {
  const { sessions } = await api('/api/sessions');
  state.sessions = sessions;
  renderSessions();
}

function renderSessions() {
  const q = $('sessionSearch').value.trim().toLowerCase();
  const list = $('sessionList');
  list.replaceChildren();
  const groups = { 'Σήμερα': [], 'Χθες': [], 'Παλαιότερα': [], 'Αυτοματισμοί': [] };
  const today = new Date().toDateString();
  const yest = new Date(Date.now() - 86400000).toDateString();
  for (const s of state.sessions) {
    if (q && !String(s.title).toLowerCase().includes(q)) continue;
    if (s.source === 'schedule') groups['Αυτοματισμοί'].push(s);
    else {
      const d = new Date(s.updatedAt).toDateString();
      groups[d === today ? 'Σήμερα' : d === yest ? 'Χθες' : 'Παλαιότερα'].push(s);
    }
  }
  for (const [name, items] of Object.entries(groups)) {
    if (!items.length) continue;
    list.append(h('div', { class: 'sess-group', text: name }));
    for (const s of items) {
      list.append(
        h('div', { class: `sess${s.id === state.sessionId ? ' active' : ''}`, onclick: () => openSession(s.id), oncontextmenu: (e) => sessionMenu(e, s) },
          h('div', { class: 't', text: s.title || 'Νέα συνομιλία' }),
          h('div', { class: 'm' }, when(s.updatedAt), s.busy ? h('span', { class: 'badge', text: 'δουλεύει' }) : null)),
      );
    }
  }
  if (!list.children.length) list.append(h('div', { class: 'sess-group', text: q ? 'Κανένα αποτέλεσμα' : 'Καμία συνομιλία ακόμα' }));
}
$('sessionSearch').oninput = renderSessions;

function sessionMenu(e, s) {
  e.preventDefault();
  modal('Συνομιλία', h('div', {},
    h('label', { text: 'Τίτλος' }),
    h('div', { class: 'row' }, h('input', { id: 'renameInput', value: s.title ?? '', class: 'full' }), h('button', { class: 'primary', text: 'Μετονομασία', onclick: async () => {
      await api('/api/sessions/rename', { id: s.id, title: $('renameInput').value });
      closeModal();
      loadSessions();
    } })),
    h('div', { class: 'row', style: 'margin-top:16px' }, h('button', { class: 'danger', text: 'Διαγραφή συνομιλίας', onclick: async () => {
      if (!confirm('Οριστική διαγραφή της συνομιλίας;')) return;
      try {
        await api('/api/sessions/delete', { id: s.id });
        if (state.sessionId === s.id) newChat();
        closeModal();
        loadSessions();
      } catch (err) {
        toast(err.message, 'err');
      }
    } })),
  ));
}

function newChat() {
  state.sessionId = null;
  state.session = null;
  state.tools.clear();
  $('chatTitle').textContent = 'Νέα συνομιλία';
  $('cwd').value = state.status?.cwd ?? '';
  renderTodos([]);
  renderStats({ usage: { input: 0, output: 0, costUsd: 0 }, context: { percent: 0 } });
  $('selModel').value = 'auto';
  $('selPerm').value = state.status?.defaults.permissionMode ?? 'default';
  setComputer(false);
  updatePermPill();
  renderEmpty();
  renderSessions();
  $('input').focus();
}
$('btnNew').onclick = newChat;

async function ensureSession() {
  if (state.sessionId) return state.sessionId;
  const view = await api('/api/sessions/new', { cwd: $('cwd').value.trim() || undefined });
  applySession(view, { render: false });
  // Εφαρμόζουμε ό,τι διάλεξε ο χρήστης πριν την πρώτη αποστολή.
  const patch = { permissionMode: $('selPerm').value, model: $('selModel').value };
  if ($('swComputer').classList.contains('on')) patch.computerEnabled = true;
  applySession(await api('/api/session/settings', { sessionId: view.id, ...patch }), { render: false });
  return view.id;
}

async function openSession(id) {
  try {
    const view = await api(`/api/session?id=${encodeURIComponent(id)}`);
    applySession(view);
    renderSessions();
  } catch (err) {
    toast(err.message, 'err');
  }
}

function applySession(view, { render = true } = {}) {
  state.sessionId = view.id;
  state.session = view;
  $('chatTitle').textContent = view.title;
  $('cwd').value = view.cwd;
  $('selModel').value = [...$('selModel').options].some((o) => o.value === view.model) ? view.model : 'auto';
  $('selPerm').value = view.permissionMode;
  setComputer(view.computerEnabled);
  $('pillComputer').hidden = !view.computerAvailable;
  updatePermPill();
  renderTodos(view.todos);
  renderStats(view);
  setBusy(view.busy);
  if (render) renderHistory(view);
}

function renderEmpty() {
  const starters = [
    ['🖼 Εικόνα', 'Φτιάξε ένα λογότυπο για το Hexacore: εξάγωνο, νέον μπλε-μωβ, minimal'],
    ['🎬 Βίντεο', 'Φτιάξε ένα βίντεο 5 δευτερολέπτων: drone πάνω από την Ακρόπολη το ηλιοβασίλεμα'],
    ['⏰ Αυτοματισμός', 'Κάθε πρωί στις 8 ψάξε τα 5 σημαντικότερα νέα για AI και γράψε σύνοψη στο Desktop/ai-news.md'],
    ['🧑‍💻 Κώδικας', 'Διάβασε τον φάκελο εργασίας, εξήγησέ μου το έργο και πρότεινε 3 βελτιώσεις'],
  ];
  $('messages').replaceChildren(
    h('div', { class: 'empty' },
      h('img', { class: 'logo', src: '/logo.svg', alt: '' }),
      h('h2', { text: 'Τι φτιάχνουμε σήμερα;' }),
      h('p', { text: state.status?.hasProvider ? 'Κώδικας, αρχεία, web, εικόνες, βίντεο, ήχος, αυτοματισμοί και έλεγχος υπολογιστή, με την έγκρισή σου.' : 'Ξεκίνα βάζοντας ένα API key (συνιστάται OpenRouter) στις Ρυθμίσεις.' }),
      state.status?.hasProvider
        ? h('div', { class: 'starters' }, starters.map(([t, p]) => h('div', { class: 'starter', onclick: () => { $('input').value = p; autosize(); $('input').focus(); } }, h('b', { text: t }), h('span', { text: p }))))
        : h('button', { class: 'primary', text: 'Άνοιγμα Ρυθμίσεων', onclick: () => showPage('settings') }),
    ),
  );
}

function clearEmpty() {
  const e = $('messages').querySelector('.empty');
  if (e) e.remove();
}

function scrollDown(force = false) {
  const s = $('scroller');
  if (force || s.scrollHeight - s.scrollTop - s.clientHeight < 220) s.scrollTop = s.scrollHeight;
}

function addUser(text, images = []) {
  clearEmpty();
  const bubble = h('div', { class: 'bubble', text });
  for (const img of images) bubble.append(h('img', { src: `data:${img.mediaType};base64,${img.data}`, style: 'display:block;max-width:220px;border-radius:8px;margin-top:6px' }));
  $('messages').append(h('div', { class: 'msg user' }, h('div', { class: 'avatar', text: 'Ε' }), bubble));
  scrollDown(true);
}

function addAssistant(text) {
  clearEmpty();
  const bubble = h('div', { class: 'bubble md' });
  bubble.innerHTML = md(text);
  const el = h('div', { class: 'msg assistant' }, h('div', { class: 'avatar', text: '⬡' }), bubble);
  $('messages').append(el);
  scrollDown();
  return bubble;
}

function toolCard({ id, name, detail, result, ok, ms }) {
  clearEmpty();
  const status = ok === null || ok === undefined ? 'run' : ok ? 'ok' : 'err';
  const card = h('details', { class: `tool ${status}` },
    h('summary', {}, h('span', { class: 'ico', text: status === 'run' ? '' : ok ? '✓' : '✗' }), h('span', { class: 'name', text: name }), h('span', { class: 'det', text: detail ?? '' }), h('span', { class: 'ms', text: ms ? `${ms} ms` : '' })),
    h('pre', { text: result ?? '…' }));
  if (id) state.tools.set(id, card);
  $('messages').append(card);
  scrollDown();
  return card;
}

function finishTool(e) {
  const card = state.tools.get(e.id) ?? toolCard({ id: e.id, name: e.name, detail: '' });
  card.className = `tool ${e.ok ? 'ok' : 'err'}`;
  card.querySelector('.ico').textContent = e.ok ? '✓' : '✗';
  card.querySelector('.ms').textContent = e.ms ? `${e.ms} ms` : '';
  card.querySelector('pre').textContent = e.preview ?? '';
  if (!e.ok) card.open = true;
}

function addLog(text) {
  clearEmpty();
  const t = String(text);
  if (/^\s*↳ μοντέλο|^\s*↳ κατάταξη/.test(t)) return; // φαίνονται στην πλαϊνή στήλη
  $('messages').append(h('div', { class: t.includes('⚠') ? 'err-msg' : 'log', text: t.trim() }));
  scrollDown();
}

function addMedia(e) {
  clearEmpty();
  const kind = kindOf(e.mediaType);
  const url = mediaUrl(e.file);
  const el = kind === 'image' ? h('img', { src: url, alt: '', onload: () => scrollDown(), onclick: () => modal(e.model ?? 'Εικόνα', h('img', { src: url, style: 'width:100%;border-radius:8px' })), style: 'cursor:zoom-in' }) : kind === 'video' ? h('video', { src: url, controls: true, onloadedmetadata: () => scrollDown() }) : h('audio', { src: url, controls: true });
  $('messages').append(h('div', { class: 'media-card' }, el, h('div', { class: 'cap' }, h('span', { text: e.model ?? kind }), h('a', { href: url, download: e.file.split(/[\\/]/).pop(), text: 'Λήψη' }))));
  scrollDown();
}

function addApproval(e) {
  clearEmpty();
  const isComputer = e.kind === 'computer';
  const title = isComputer ? '🖱 Ενέργεια στον υπολογιστή σου' : e.kind === 'media' ? '✦ Παραγωγή πολυμέσων (χρεώνεται)' : '🛡 Χρειάζεται έγκριση';
  const answer = async (a) => {
    card.classList.add('done');
    card.querySelectorAll('button').forEach((b) => (b.disabled = true));
    card.querySelector('.res').textContent = a === 'n' ? 'Απορρίφθηκε' : a === 'a' ? 'Επιτράπηκε για τη συνεδρία' : 'Επιτράπηκε';
    try {
      await api('/api/confirm', { id: e.id, answer: a });
    } catch (err) {
      toast(err.message, 'err');
    }
  };
  const card = h('div', { class: `approve${isComputer ? ' computer' : ''}`, 'data-confirm': e.id },
    h('h4', {}, title, h('span', { class: 'chip', text: e.tool ?? '' })),
    h('div', { class: 'what', text: e.detail ?? e.question }),
    h('div', { class: 'row' },
      h('button', { class: 'primary', text: 'Επίτρεψε', onclick: () => answer('y') }),
      h('button', { text: 'Πάντα σε αυτή τη συνεδρία', onclick: () => answer('a') }),
      h('button', { class: 'danger', text: 'Άρνηση', onclick: () => answer('n') }),
      h('span', { class: 'sub res', style: 'margin-left:auto' })));
  $('messages').append(card);
  scrollDown(true);
  if (document.hidden) document.title = '● Έγκριση · Hexacore';
}

function renderHistory(view) {
  state.tools.clear();
  $('messages').replaceChildren();
  if (!view.history.length) return renderEmpty();
  for (const item of view.history) {
    if (item.role === 'user') addUser(item.text);
    else if (item.role === 'assistant') addAssistant(item.text);
    else if (item.role === 'tool') toolCard(item);
    else if (item.role === 'note') $('messages').append(h('div', { class: 'note', text: item.text }));
  }
  for (const p of view.pending ?? []) addApproval(p);
  scrollDown(true);
}

function renderTodos(todos) {
  const box = $('todos');
  box.replaceChildren();
  if (!todos?.length) return box.append(h('div', { class: 'stat', text: 'Καμία ακόμα' }));
  for (const t of todos) box.append(h('div', { class: `todo ${t.status}` }, h('span', { class: 'b' }), h('span', { text: t.content })));
}

function renderStats(v) {
  const u = v.usage ?? { input: 0, output: 0, costUsd: 0 };
  $('stTokens').textContent = `${kfmt(u.input)} ↑ · ${kfmt(u.output)} ↓`;
  $('stCost').textContent = money(u.costUsd);
  if (v.lastModel) $('stModel').textContent = v.lastModel.split('/').slice(1).join('/') || v.lastModel;
  const pct = Math.min(v.context?.percent ?? 0, 100);
  $('ctxBar').style.width = `${pct}%`;
  $('ctxText').textContent = `${pct}%`;
}

function setBusy(b) {
  state.busy = b;
  $('btnSend').hidden = b;
  $('btnStop').hidden = !b;
}

// ---- streaming ----
let renderTimer = null;
function onDelta(text) {
  if (!state.streamEl) {
    state.streamText = '';
    state.streamEl = addAssistant('');
    state.streamEl.classList.add('cursor');
  }
  state.streamText += text;
  if (!renderTimer) {
    renderTimer = setTimeout(() => {
      renderTimer = null;
      if (state.streamEl) {
        state.streamEl.innerHTML = md(state.streamText);
        scrollDown();
      }
    }, 60);
  }
}

function endStream() {
  if (!state.streamEl) return;
  clearTimeout(renderTimer);
  renderTimer = null;
  state.streamEl.innerHTML = md(state.streamText);
  state.streamEl.classList.remove('cursor');
  state.streamEl = null;
  scrollDown();
}

// ---- αποστολή ----
async function send() {
  const text = $('input').value.trim();
  if (!text || state.busy) return;
  if (text.startsWith('/') && (await slashCommand(text))) return;
  if (!state.status?.hasProvider) {
    toast('Βάλε πρώτα API key στις Ρυθμίσεις.', 'err');
    return showPage('settings');
  }
  const images = state.attachments.splice(0);
  renderAttachments();
  $('input').value = '';
  autosize();
  try {
    const id = await ensureSession();
    addUser(text, images);
    setBusy(true);
    await api('/api/chat', { sessionId: id, text, images });
    loadSessions();
  } catch (err) {
    setBusy(false);
    addLog(`⚠ ${err.message}`);
  }
}

async function stop() {
  if (!state.sessionId) return;
  await api('/api/stop', { sessionId: state.sessionId }).catch(() => {});
}

$('btnSend').onclick = send;
$('btnStop').onclick = stop;

const SLASH = [
  ['/new', 'νέα συνομιλία'],
  ['/plan', 'εναλλαγή λειτουργίας σχεδίου (μόνο ανάγνωση)'],
  ['/compact', 'σύνοψη ιστορικού'],
  ['/computer on', 'άνοιγμα computer use'],
  ['/computer off', 'κλείσιμο computer use'],
  ['/image ', 'δημιουργία εικόνας'],
  ['/video ', 'δημιουργία βίντεο'],
  ['/speak ', 'κείμενο σε ομιλία'],
  ['/schedule ', 'νέος αυτοματισμός με δικά σου λόγια'],
];

async function slashCommand(text) {
  const [cmd, ...rest] = text.split(' ');
  const arg = rest.join(' ').trim();
  const done = () => {
    $('input').value = '';
    autosize();
    return true;
  };
  switch (cmd) {
    case '/new':
    case '/clear':
      newChat();
      return done();
    case '/plan':
      $('selPerm').value = $('selPerm').value === 'plan' ? 'default' : 'plan';
      await changeSetting({ permissionMode: $('selPerm').value });
      toast(`Άδειες: ${$('selPerm').selectedOptions[0].textContent}`);
      return done();
    case '/compact':
      done();
      await compact();
      return true;
    case '/computer':
      await toggleComputer(arg === 'on');
      return done();
    case '/image':
      $('input').value = `Δημιούργησε εικόνα με generate_image. Περιγραφή: ${arg}`;
      return false;
    case '/video':
      $('input').value = `Δημιούργησε βίντεο με generate_video. Περιγραφή: ${arg}`;
      return false;
    case '/speak':
      $('input').value = `Μετάτρεψε σε ομιλία με generate_speech ακριβώς αυτό το κείμενο: ${arg}`;
      return false;
    case '/schedule':
      $('input').value = `Δημιούργησε προγραμματισμένη εργασία με schedule_create: ${arg}`;
      return false;
    default:
      return false; // στέλνεται ως κανονικό μήνυμα (π.χ. δικές σου εντολές)
  }
}

// ---- composer ----
function autosize() {
  const el = $('input');
  el.style.height = 'auto';
  el.style.height = `${Math.min(el.scrollHeight, 240)}px`;
  const v = el.value;
  const slash = $('slash');
  if (v.startsWith('/') && !v.includes('\n') && v.length < 20) {
    const hits = SLASH.filter(([c]) => c.startsWith(v.split(' ')[0]) || c.startsWith(v));
    slash.replaceChildren(...hits.map(([c, d], i) => h('div', { class: i === 0 ? 'sel' : '', onclick: () => { el.value = c; slash.hidden = true; el.focus(); autosize(); } }, h('b', { text: c.trim() }), h('span', { text: d }))));
    slash.hidden = !hits.length;
  } else slash.hidden = true;
}
$('input').addEventListener('input', autosize);
$('input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    const sel = $('slash').hidden ? null : $('slash').querySelector('.sel b');
    if (sel && $('input').value.trim() !== sel.textContent && !$('input').value.includes(' ')) {
      e.preventDefault();
      $('input').value = `${sel.textContent} `;
      autosize();
      return;
    }
    e.preventDefault();
    send();
  }
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && state.busy && state.page === 'chat') stop();
  if (e.key === 'Escape' && !$('modal').hidden) closeModal();
});

function readImage(file) {
  return new Promise((resolve, reject) => {
    if (!/^image\/(png|jpeg|webp|gif)$/.test(file.type)) return reject(new Error('Μόνο εικόνες png/jpg/webp/gif'));
    if (file.size > 5_000_000) return reject(new Error('Η εικόνα ξεπερνά τα 5 MB'));
    const r = new FileReader();
    r.onload = () => resolve({ mediaType: file.type, data: String(r.result).split(',')[1], name: file.name });
    r.onerror = reject;
    r.readAsDataURL(file);
  });
}

async function addFiles(files) {
  for (const f of files) {
    try {
      if (state.attachments.length >= 6) break;
      state.attachments.push(await readImage(f));
    } catch (err) {
      toast(err.message, 'err');
    }
  }
  renderAttachments();
}

function renderAttachments() {
  $('attachments').replaceChildren(...state.attachments.map((a, i) => h('div', { class: 'att' }, h('img', { src: `data:${a.mediaType};base64,${a.data}` }), h('button', { text: '✕', onclick: () => { state.attachments.splice(i, 1); renderAttachments(); } }))));
}
$('btnAttach').onclick = () => $('file').click();
$('file').onchange = () => addFiles([...$('file').files]).then(() => ($('file').value = ''));
$('input').addEventListener('paste', (e) => {
  const files = [...(e.clipboardData?.files ?? [])].filter((f) => f.type.startsWith('image/'));
  if (files.length) {
    e.preventDefault();
    addFiles(files);
  }
});
const box = $('composerBox');
box.addEventListener('dragover', (e) => { e.preventDefault(); box.classList.add('drag'); });
box.addEventListener('dragleave', () => box.classList.remove('drag'));
box.addEventListener('drop', (e) => { e.preventDefault(); box.classList.remove('drag'); addFiles([...e.dataTransfer.files]); });

// ---- ρυθμίσεις συνεδρίας ----
async function changeSetting(patch) {
  if (!state.sessionId) return; // εφαρμόζεται στη δημιουργία
  try {
    applySession(await api('/api/session/settings', { sessionId: state.sessionId, ...patch }), { render: false });
  } catch (err) {
    toast(err.message, 'err');
  }
}

function updatePermPill() {
  const v = $('selPerm').value;
  $('pillPerm').className = `pill${v === 'bypass' ? ' danger' : v === 'plan' ? ' warn' : ''}`;
}

$('selModel').onchange = () => changeSetting({ model: $('selModel').value });
$('selPerm').onchange = () => {
  if ($('selPerm').value === 'bypass' && !confirm('«Αυτόματα όλα»: ο agent θα τρέχει εντολές και θα αλλάζει αρχεία χωρίς να ρωτά. Συνέχεια;')) {
    $('selPerm').value = state.session?.permissionMode ?? 'default';
    return;
  }
  updatePermPill();
  changeSetting({ permissionMode: $('selPerm').value });
};

function setComputer(on) {
  $('swComputer').classList.toggle('on', !!on);
  $('pillComputer').classList.toggle('danger', !!on);
}

async function toggleComputer(on) {
  if (on && !confirm('Computer use: ο agent θα βλέπει την οθόνη σου (στιγμιότυπα στέλνονται στο μοντέλο) και θα μπορεί να ελέγχει ποντίκι και πληκτρολόγιο.\n\nΚάθε ενέργεια θα ζητά την έγκρισή σου. Άνοιγμα για αυτή τη συνομιλία;')) return;
  setComputer(on);
  if (state.sessionId) await changeSetting({ computerEnabled: on });
}
$('pillComputer').onclick = () => toggleComputer(!$('swComputer').classList.contains('on'));

$('btnCwd').onclick = () => (state.sessionId ? changeSetting({ cwd: $('cwd').value.trim() }).then(() => toast('Ο φάκελος άλλαξε.', 'ok')) : toast('Θα ισχύσει στο πρώτο μήνυμα.'));
$('btnResetAllowed').onclick = () => changeSetting({ resetAllowed: true }).then(() => toast('Οι άδειες «πάντα» ακυρώθηκαν.', 'ok'));

async function compact() {
  if (!state.sessionId) return;
  try {
    toast('Συνοψίζω το ιστορικό…');
    const v = await api('/api/compact', { sessionId: state.sessionId });
    applySession(v);
    toast(v.summarized ? `Συνοψίστηκαν ${v.summarized} μηνύματα.` : 'Δεν υπάρχει αρκετό ιστορικό.', 'ok');
  } catch (err) {
    toast(err.message, 'err');
  }
}
$('btnCompact').onclick = compact;

// ------------------------------------------------------------ events (SSE)

function connectEvents() {
  const es = new EventSource('/api/events');
  es.onmessage = (m) => {
    let e;
    try {
      e = JSON.parse(m.data);
    } catch {
      return;
    }
    handleEvent(e);
  };
  es.onopen = () => {
    if (state.build) loadStatus().catch(() => {});
  };
  es.onerror = () => {
    es.close();
    setTimeout(connectEvents, 2000);
  };
}

function handleEvent(e) {
  // Γενικά γεγονότα (χωρίς συνομιλία)
  if (e.type === 'schedules' || e.type === 'job_start' || e.type === 'job_done') {
    if (e.type === 'job_done') toast(`${e.name}: ${e.status === 'ok' ? 'ολοκληρώθηκε' : e.status}`, e.status === 'ok' ? 'ok' : 'err');
    $('jobDot').hidden = e.type !== 'job_start';
    if (state.page === 'automations') loadJobs();
    if (e.type === 'job_done') loadSessions();
    return;
  }
  if (e.type === 'media_progress') {
    if (state.studioJob === e.jobId) $('stProgressText').textContent = e.text;
    return;
  }
  if (e.type === 'media_done') {
    if (state.studioJob === e.jobId) {
      state.studioJob = null;
      $('stProgress').hidden = true;
      $('btnGenerate').disabled = false;
      if (!e.ok) $('stErr').textContent = e.error;
      else toast(`Έτοιμο${e.costUsd ? ` · ${money(e.costUsd)}` : ''}`, 'ok');
    }
    return;
  }
  if (e.type === 'media') {
    if (!e.sessionId && e.jobId && e.jobId === state.studioJob) addStudioResult(e);
    if (state.page === 'gallery') loadGallery();
  }
  if (!e.sessionId || e.sessionId !== state.sessionId) {
    if (e.type === 'done') loadSessions();
    if (e.type === 'confirm' && e.sessionId) toast('Μια άλλη συνομιλία περιμένει έγκριση.', '');
    return;
  }
  switch (e.type) {
    case 'busy':
      setBusy(true);
      break;
    case 'delta':
      onDelta(e.text);
      break;
    case 'stream_end':
      endStream();
      break;
    case 'message':
      endStream();
      addAssistant(e.text);
      break;
    case 'log':
      addLog(e.text);
      break;
    case 'tool_start':
      endStream();
      toolCard({ id: e.id, name: e.name, detail: e.detail });
      break;
    case 'tool_end':
      finishTool(e);
      break;
    case 'confirm':
      endStream();
      addApproval(e);
      break;
    case 'confirm_done':
      document.querySelectorAll(`[data-confirm="${CSS.escape(e.id)}"]`).forEach((c) => {
        c.classList.add('done');
        c.querySelectorAll('button').forEach((b) => (b.disabled = true));
      });
      document.title = 'Hexacore';
      break;
    case 'todos':
      renderTodos(e.todos);
      break;
    case 'usage':
      renderStats({ usage: e.usage, context: state.session?.context, lastModel: state.session?.lastModel });
      break;
    case 'model':
      $('stModel').textContent = e.model;
      if (state.session) state.session.lastModel = `${e.provider}/${e.model}`;
      break;
    case 'media':
      addMedia(e);
      break;
    case 'compact':
      $('messages').append(h('div', { class: 'note', text: `Το ιστορικό συνοψίστηκε (${e.before} → ${e.after} μηνύματα) για να χωρέσει στο context.` }));
      break;
    case 'subagent_start':
      $('messages').append(h('div', { class: 'note', text: `⤷ subagent: ${e.description}` }));
      break;
    case 'permission_mode':
      $('selPerm').value = e.mode;
      updatePermPill();
      break;
    case 'error':
      endStream();
      addLog(`⚠ ${e.text}`);
      break;
    case 'done':
      endStream();
      setBusy(false);
      if (e.title) $('chatTitle').textContent = e.title;
      renderStats({ usage: e.usage, context: e.context, lastModel: state.session?.lastModel });
      if (state.session) state.session.context = e.context;
      loadSessions();
      break;
    default:
  }
}

// ------------------------------------------------------------ Studio

const STUDIO = {
  image: { label: 'Περιγραφή εικόνας', ph: 'π.χ. Ένα εξάγωνο λογότυπο τεχνολογίας, νέον μπλε και μωβ, σε σκούρο φόντο, minimal, 3D render', btn: 'Δημιουργία εικόνας' },
  video: { label: 'Περιγραφή βίντεο', ph: 'π.χ. Αργή κίνηση κάμερας drone πάνω από την Ακρόπολη στο ηλιοβασίλεμα, κινηματογραφικό', btn: 'Δημιουργία βίντεο' },
  speech: { label: 'Κείμενο για ομιλία', ph: 'Γράψε το κείμενο που θα διαβαστεί…', btn: 'Δημιουργία ομιλίας' },
  audio: { label: 'Τι να παραχθεί', ph: 'π.χ. Πες με ενθουσιασμό: «Καλώς ήρθες στο Hexacore!»', btn: 'Δημιουργία ήχου' },
};

function sel(id, options, value) {
  return h('select', { id, class: 'full' }, options.map(([v, t]) => h('option', { value: v, text: t, selected: v === value })));
}

function renderStudio() {
  const s = state.status;
  const k = state.studioKind;
  document.querySelectorAll('#studioTabs button').forEach((b) => b.classList.toggle('active', b.dataset.kind === k));
  $('studioProvider').textContent = s?.media.available ? `πάροχος: ${s.media.provider}` : 'χωρίς πάροχο';
  $('stPromptLabel').textContent = STUDIO[k].label;
  $('stPrompt').placeholder = STUDIO[k].ph;
  $('btnGenerate').textContent = STUDIO[k].btn;
  $('stuModel').value = s?.media.settings[k]?.model ?? '';
  const opts = $('stOpts');
  opts.replaceChildren();
  if (k === 'image') {
    opts.append(h('div', { class: 'grid3' },
      h('div', {}, h('label', { text: 'Αναλογία' }), sel('oAspect', [['', 'αυτόματα'], ['1:1', '1:1'], ['16:9', '16:9'], ['9:16', '9:16'], ['4:3', '4:3'], ['3:2', '3:2']], '')),
      h('div', {}, h('label', { text: 'Ανάλυση' }), sel('oRes', [['', 'αυτόματα'], ['1K', '1K'], ['2K', '2K'], ['4K', '4K']], '')),
      h('div', {}, h('label', { text: 'Πλήθος' }), sel('oN', [['1', '1'], ['2', '2'], ['4', '4']], '1'))));
  } else if (k === 'video') {
    opts.append(h('div', { class: 'grid3' },
      h('div', {}, h('label', { text: 'Διάρκεια' }), sel('oDur', [['', 'αυτόματα'], ['4', '4s'], ['5', '5s'], ['8', '8s'], ['10', '10s']], '')),
      h('div', {}, h('label', { text: 'Ανάλυση' }), sel('oRes', [['', 'αυτόματα'], ['720p', '720p'], ['1080p', '1080p']], '')),
      h('div', {}, h('label', { text: 'Αναλογία' }), sel('oAspect', [['', 'αυτόματα'], ['16:9', '16:9'], ['9:16', '9:16'], ['1:1', '1:1']], ''))),
      h('label', { style: 'display:flex;gap:6px;align-items:center;margin-top:10px' }, h('input', { type: 'checkbox', id: 'oAudio', checked: true }), 'Με ήχο (αν το υποστηρίζει το μοντέλο)'));
  } else {
    opts.append(h('label', { text: 'Φωνή' }), h('input', { id: 'oVoice', class: 'full', value: s?.media.settings[k]?.voice ?? '', placeholder: 'π.χ. Kore, Puck, alloy' }));
  }
  $('stCostNote').textContent = k === 'video' ? 'Το βίντεο κοστίζει συνήθως από $0.20 έως λίγα δολάρια και χρειάζεται 1-5 λεπτά.' : 'Η παραγωγή χρεώνεται στον λογαριασμό σου στο OpenRouter.';
}

document.querySelectorAll('#studioTabs button').forEach((b) => (b.onclick = () => { state.studioKind = b.dataset.kind; $('stErr').textContent = ''; renderStudio(); }));

$('btnStModels').onclick = async () => {
  try {
    const { models } = await api(`/api/media/models?kind=${state.studioKind}`);
    $('stModelList').replaceChildren(...models.map((m) => h('option', { value: m })));
    toast(`${models.length} μοντέλα διαθέσιμα· γράψε στο πεδίο για να τα δεις.`, 'ok');
  } catch (err) {
    toast(err.message, 'err');
  }
};

$('btnGenerate').onclick = async () => {
  $('stErr').textContent = '';
  const k = state.studioKind;
  const val = (id) => $(id)?.value ?? '';
  const body = { kind: k, prompt: $('stPrompt').value, model: $('stuModel').value };
  if (k === 'image') Object.assign(body, { aspectRatio: val('oAspect'), resolution: val('oRes'), n: Number(val('oN')) });
  if (k === 'video') Object.assign(body, { duration: Number(val('oDur')) || undefined, resolution: val('oRes'), aspectRatio: val('oAspect'), generateAudio: $('oAudio').checked });
  if (k === 'speech' || k === 'audio') body.voice = val('oVoice');
  try {
    $('btnGenerate').disabled = true;
    $('stProgress').hidden = false;
    $('stProgressText').textContent = 'Αποστολή…';
    if ($('stResults').querySelector('.sub')) $('stResults').replaceChildren();
    // Το id φτιάχνεται εδώ, ώστε τα γεγονότα που φτάνουν πριν από την απάντηση να μη χάνονται.
    state.studioJob = `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    await api('/api/media/generate', { ...body, jobId: state.studioJob });
  } catch (err) {
    state.studioJob = null;
    $('btnGenerate').disabled = false;
    $('stProgress').hidden = true;
    $('stErr').textContent = err.message;
  }
};

function mediaTile(e, { compact = false } = {}) {
  const kind = kindOf(e.mediaType);
  const url = mediaUrl(e.file);
  const thumb = kind === 'image' ? h('img', { src: url, loading: 'lazy', alt: '', onclick: () => modal(e.prompt?.slice(0, 80) || 'Εικόνα', h('img', { src: url, style: 'width:100%;border-radius:8px' })), style: 'cursor:zoom-in' })
    : kind === 'video' ? h('video', { src: url, controls: true, preload: 'metadata' })
      : h('audio', { src: url, controls: true, preload: 'none' });
  return h('div', { class: 'tile' },
    h('div', { class: 'thumb' }, thumb),
    h('div', { class: 'info' }, h('p', { text: e.prompt || e.file.split(/[\\/]/).pop() }), `${e.model ?? ''}${e.createdAt ? ` · ${when(e.createdAt)}` : ''}${e.costUsd ? ` · ${money(e.costUsd)}` : ''}`),
    compact ? null : h('div', { class: 'acts' },
      h('a', { href: url, download: e.file.split(/[\\/]/).pop() }, h('button', { class: 'small', text: 'Λήψη' })),
      h('button', { class: 'small ghost', text: 'Στον φάκελο', onclick: () => api('/api/media/open', { path: e.file }).catch((err) => toast(err.message, 'err')) })));
}

function addStudioResult(e) {
  $('stResults').prepend(mediaTile({ ...e, createdAt: new Date().toISOString() }));
}

// ------------------------------------------------------------ Συλλογή

async function loadGallery() {
  try {
    const data = await api('/api/media');
    state.media = data.items;
    $('galleryDir').textContent = data.outputDir;
    renderGallery();
  } catch (err) {
    toast(err.message, 'err');
  }
}

function renderGallery() {
  const f = state.galleryFilter;
  const items = state.media.filter((e) => !f || kindOf(e.mediaType) === f);
  $('gallery').replaceChildren(...(items.length ? items.map((e) => mediaTile(e)) : [h('div', { class: 'sub', text: 'Δεν υπάρχουν αρχεία ακόμα. Δοκίμασε το Studio ή ζήτα μια εικόνα στη συνομιλία.' })]));
}
document.querySelectorAll('#galleryFilter button').forEach((b) => (b.onclick = () => {
  state.galleryFilter = b.dataset.f;
  document.querySelectorAll('#galleryFilter button').forEach((x) => x.classList.toggle('active', x === b));
  renderGallery();
}));
$('btnOpenFolder').onclick = () => api('/api/media/open', {}).catch((err) => toast(err.message, 'err'));

// ------------------------------------------------------------ Αυτοματισμοί

const PRESETS = [['κάθε 15′', 'every 15m'], ['κάθε ώρα', 'hourly'], ['κάθε πρωί 08:00', 'daily 08:00'], ['καθημερινές 09:00', 'weekdays 09:00'], ['Δευτέρα 10:00', '0 10 * * 1'], ['1η του μήνα', '0 9 1 * *']];
const STATUS_TEXT = { ok: 'ok', error: 'σφάλμα', timeout: 'λήξη χρόνου', missed: 'χάθηκε' };

async function loadJobs() {
  try {
    state.jobs = await api('/api/schedules');
    renderJobs();
  } catch (err) {
    toast(err.message, 'err');
  }
}

function renderJobs() {
  const d = state.jobs;
  $('schedState').textContent = d.leader ? '● ο scheduler τρέχει' : '○ ο scheduler τρέχει σε άλλη διεργασία';
  $('btnStartup').textContent = d.startup ? 'Αφαίρεση από την εκκίνηση' : 'Ξεκίνημα με τα Windows';
  const list = $('jobs');
  list.replaceChildren();
  if (!d.jobs.length) {
    list.append(h('div', { class: 'card' }, h('h2', { text: 'Καμία εργασία ακόμα' }), h('p', { class: 'sub', text: 'Πάτα «Νέα εργασία» ή γράψε στη συνομιλία, π.χ. «κάθε Παρασκευή στις 18:00 κάνε backup τον φάκελο Projects».' })));
    return;
  }
  for (const j of d.jobs) {
    const running = d.running.includes(j.id);
    const runs = h('div', { class: 'runs', hidden: true }, (j.runs ?? []).slice(0, 8).map((r) =>
      h('div', { class: 'r' }, h('span', { class: `chip ${r.status === 'ok' ? 'ok' : 'err'}`, text: STATUS_TEXT[r.status] ?? r.status }), h('span', { text: when(r.startedAt) }), h('span', { text: (r.summary || '').replace(/\s+/g, ' ').slice(0, 120), style: 'flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap' }),
        h('button', { class: 'small ghost', text: 'Log', onclick: () => showLog(j.id, r.logFile) }),
        r.sessionId ? h('button', { class: 'small ghost', text: 'Συνομιλία', onclick: () => { showPage('chat'); openSession(r.sessionId); } }) : null)));
    if (!j.runs?.length) runs.append(h('div', { class: 'sub', text: 'Καμία εκτέλεση ακόμα.' }));
    list.append(h('div', { class: 'job' },
      h('span', { class: `switch${j.enabled ? ' on' : ''}`, style: j.enabled ? 'background:var(--ok)' : '', title: j.enabled ? 'Ενεργή' : 'Ανενεργή', onclick: () => api('/api/schedules/update', { id: j.id, enabled: !j.enabled }).then((x) => { state.jobs = x; renderJobs(); }) }),
      h('div', {},
        h('div', { class: 'title' }, j.name, ' ', running ? h('span', { class: 'chip run', text: 'τρέχει…' }) : j.lastStatus ? h('span', { class: `chip ${j.lastStatus === 'ok' ? 'ok' : 'err'}`, text: STATUS_TEXT[j.lastStatus] ?? j.lastStatus }) : null),
        h('div', { class: 'meta' }, h('span', { text: `⏱ ${j.description}` }), h('span', { text: `επόμενη: ${j.nextRunAt ? when(j.nextRunAt) : '—'}` }), h('span', { text: `άδειες: ${j.permissionMode}${j.allow?.length ? ` + ${j.allow.join(', ')}` : ''}` })),
        h('div', { class: 'prompt', text: j.prompt })),
      h('div', { class: 'acts' },
        running ? h('button', { class: 'small', text: 'Διακοπή', onclick: () => api('/api/schedules/cancel', { id: j.id }) }) : h('button', { class: 'small', text: '▶ Τώρα', onclick: () => api('/api/schedules/run', { id: j.id }).then(() => toast('Ξεκίνησε.', 'ok')).catch((err) => toast(err.message, 'err')) }),
        h('button', { class: 'small ghost', text: 'Ιστορικό', onclick: () => (runs.hidden = !runs.hidden) }),
        h('button', { class: 'small ghost', text: 'Επεξεργασία', onclick: () => editJob(j) }),
        h('button', { class: 'small ghost danger', text: '✕', title: 'Διαγραφή', onclick: async () => { if (confirm(`Διαγραφή της «${j.name}»;`)) { state.jobs = await api('/api/schedules/delete', { id: j.id }); renderJobs(); } } })),
      runs));
  }
}

async function showLog(id, file) {
  try {
    const { text } = await api(`/api/schedules/log?id=${encodeURIComponent(id)}&file=${encodeURIComponent(file)}`);
    const body = h('div', { class: 'md' });
    body.innerHTML = md(text);
    modal('Καταγραφή εκτέλεσης', body);
  } catch (err) {
    toast(err.message, 'err');
  }
}

function fillJobForm(j) {
  const s = state.status;
  $('jobFormTitle').textContent = j ? 'Επεξεργασία εργασίας' : 'Νέα εργασία';
  $('jName').value = j?.name ?? '';
  $('jSchedule').value = j?.schedule ?? 'daily 08:00';
  $('jPrompt').value = j?.prompt ?? '';
  $('jCwd').value = j?.cwd ?? s.cwd;
  $('jPerm').replaceChildren(...s.permissionModes.map((m) => h('option', { value: m.id, text: m.label })));
  $('jPerm').value = j?.permissionMode ?? 'default';
  $('jModel').replaceChildren(h('option', { value: 'auto', text: 'αυτόματο' }), ...s.models.map((m) => h('option', { value: m.id, text: m.id })));
  $('jModel').value = j?.model ?? 'auto';
  $('jAllow').value = (j?.allow ?? ['web_search', 'web_fetch']).join(', ');
  $('jNotify').checked = j?.notify ?? true;
  $('jCatch').checked = j?.catchUp ?? false;
  $('jErr').textContent = '';
  $('jPresets').replaceChildren(...PRESETS.map(([t, v]) => h('button', { class: 'small', text: t, onclick: () => { $('jSchedule').value = v; previewSchedule(); } })));
  previewSchedule();
}

function editJob(j) {
  state.editingJob = j?.id ?? null;
  fillJobForm(j);
  $('jobForm').hidden = false;
  $('jobForm').scrollIntoView({ behavior: 'smooth' });
}
$('btnNewJob').onclick = () => editJob(null);
$('btnCancelJob').onclick = () => ($('jobForm').hidden = true);

let previewTimer;
function previewSchedule() {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(async () => {
    try {
      const r = await api('/api/schedules/preview', { schedule: $('jSchedule').value });
      $('jPreview').textContent = `${r.description} · επόμενες: ${r.next.map((t) => new Date(t).toLocaleString('el-GR', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })).join(' · ') || '—'}`;
      $('jPreview').style.color = '';
    } catch (err) {
      $('jPreview').textContent = err.message;
      $('jPreview').style.color = 'var(--danger)';
    }
  }, 250);
}
$('jSchedule').oninput = previewSchedule;

$('btnSaveJob').onclick = async () => {
  const body = {
    name: $('jName').value,
    schedule: $('jSchedule').value,
    prompt: $('jPrompt').value,
    cwd: $('jCwd').value,
    permissionMode: $('jPerm').value,
    model: $('jModel').value,
    allow: $('jAllow').value,
    notify: $('jNotify').checked,
    catchUp: $('jCatch').checked,
  };
  try {
    state.jobs = state.editingJob ? await api('/api/schedules/update', { id: state.editingJob, ...body }) : await api('/api/schedules/create', body);
    $('jobForm').hidden = true;
    renderJobs();
    toast('Αποθηκεύτηκε.', 'ok');
  } catch (err) {
    $('jErr').textContent = err.message;
  }
};

$('btnStartup').onclick = async () => {
  try {
    const r = await api('/api/startup', { install: !state.jobs.startup });
    $('startupMsg').textContent = r.message;
    state.jobs = r;
    renderJobs();
  } catch (err) {
    toast(err.message, 'err');
  }
};

// ------------------------------------------------------------ Ρυθμίσεις

document.querySelectorAll('#setTabs button').forEach((b) => (b.onclick = () => {
  document.querySelectorAll('#setTabs button').forEach((x) => x.classList.toggle('active', x === b));
  document.querySelectorAll('[data-tab]').forEach((t) => (t.hidden = t.dataset.tab !== b.dataset.t));
}));

function renderSettings() {
  const s = state.status;
  if (!s) return;
  $('keysInfo').textContent = s.providers.length ? `Ενεργοί πάροχοι: ${s.providers.join(', ')}.` : 'Δεν υπάρχει ακόμα κανένα κλειδί.';
  $('keyProvider').replaceChildren(...s.keyProviders.map((p) => h('option', { value: p, text: p, selected: p === 'openrouter' })));
  renderKeys();
  $('mProvider').replaceChildren(...s.providers.map((p) => h('option', { value: p, text: p })));
  $('defMode').value = s.defaults.mode;
  $('defPerm').replaceChildren(...s.permissionModes.map((m) => h('option', { value: m.id, text: m.label })));
  $('defPerm').value = s.defaults.permissionMode;
  renderCatalog();
  // πολυμέσα
  $('mediaInfo').textContent = s.media.available ? `Πάροχος: ${s.media.provider}. Άφησε κενό για την προεπιλογή.` : 'Βάλε κλειδί OpenRouter (ή OpenAI) για πολυμέσα.';
  const labels = { image: 'Εικόνα', video: 'Βίντεο', speech: 'Ομιλία (TTS)', audio: 'Ήχος (audio output)', transcribe: 'Μεταγραφή' };
  $('mediaForm').replaceChildren(...Object.entries(labels).map(([k, t]) => h('div', {},
    h('label', { text: t }),
    h('div', { class: 'row' }, h('input', { id: `md_${k}_model`, value: s.media.settings[k]?.model ?? '', placeholder: 'μοντέλο', spellcheck: false }),
      k === 'speech' || k === 'audio' ? h('input', { id: `md_${k}_voice`, value: s.media.settings[k]?.voice ?? '', placeholder: 'φωνή', style: 'max-width:110px' }) : null))));
  $('mediaDir').value = s.media.outputDir;
  // άδειες
  $('permAllow').value = (s.permissions.allow ?? []).join('\n');
  $('permDeny').value = (s.permissions.deny ?? []).join('\n');
  $('permModes').replaceChildren(...s.permissionModes.map((m) => h('div', { class: 'stat' }, h('b', { text: m.id }), h('span', { text: m.label }))));
  // MCP
  $('mcpList').replaceChildren(...(s.mcp.length ? s.mcp.map((m) => h('div', { class: 'item' }, h('span', { text: m.ok ? '🟢' : '🔴' }), h('span', { class: 'mid', text: m.name }), h('span', { class: 'tag', text: m.ok ? `${m.tools} εργαλεία` : m.error }))) : [h('div', { class: 'item' }, h('span', { class: 'tag', text: 'Κανένας MCP server ρυθμισμένος.' }))]));
}

const KEY_SOURCE = { settings: 'αποθηκευμένο στο harness', project: 'harness.config.json', env: 'μεταβλητή περιβάλλοντος' };
async function renderKeys() {
  let keys = [];
  try {
    keys = (await api('/api/keys')).keys;
  } catch (err) {
    $('keyErr').textContent = /HTTP 404|Δεν βρέθηκε/.test(err.message)
      ? 'Τρέχει ακόμα η παλιά έκδοση του server. Πάτα «Επανεκκίνηση τώρα» στη μπάρα κάτω.'
      : err.message;
    if (/HTTP 404|Δεν βρέθηκε/.test(err.message)) showUpdateBar(true);
    return $('keyList').replaceChildren();
  }
  if (!keys.length) {
    $('keyList').replaceChildren(h('div', { class: 'item' }, h('span', { class: 'tag', text: 'Δεν υπάρχει αποθηκευμένο κλειδί.' })));
    return;
  }
  $('keyList').replaceChildren(...keys.map((k) => h('div', { class: 'item' },
    h('b', { text: k.provider, style: 'min-width:90px' }),
    h('span', { class: 'mid', text: k.masked, title: 'Εμφανίζονται μόνο η αρχή και τα 4 τελευταία ψηφία' }),
    h('span', { class: 'tag', text: `${KEY_SOURCE[k.source] ?? k.source}${k.source === 'env' ? ` (${k.where})` : ''}${k.active ? '' : ' · δεν χρησιμοποιείται'}` }),
    k.deletable
      ? h('button', { class: 'small ghost danger', text: 'Διαγραφή', onclick: async () => {
          if (!confirm(`Διαγραφή του κλειδιού ${k.provider} (${k.masked}); Ο πάροχος δεν θα είναι διαθέσιμος μέχρι να βάλεις νέο κλειδί.`)) return;
          $('keyErr').textContent = '';
          $('keyOk').textContent = '';
          try {
            await api('/api/key/delete', { provider: k.provider });
            $('keyOk').textContent = `Το κλειδί ${k.provider} διαγράφηκε.`;
            await loadStatus();
            renderSettings();
          } catch (err) {
            $('keyErr').textContent = err.message;
          }
        } })
      : h('span', { class: 'tag', text: k.source === 'env' ? 'αφαιρείται από τα Windows' : 'αφαιρείται από το αρχείο' }))));
}

function renderCatalog() {
  const s = state.status;
  const mine = new Set(s.userModels.map((m) => `${m.provider}/${m.model}`));
  if (!s.models.length) {
    $('catalog').replaceChildren(h('div', { class: 'sub', text: 'Δεν υπάρχει κανένα μοντέλο ακόμα. Πρόσθεσε ένα από τη φόρμα «Μοντέλα».' }));
    return;
  }
  $('catalog').replaceChildren(...s.models.map((m) => h('div', { class: 'item' },
    h('span', { class: 'mid', text: m.id }),
    h('span', { class: 'chip', text: m.tier }),
    h('span', { class: 'tag', text: `${m.source}${m.price !== undefined && m.price !== null ? ` · $${m.price}/1M` : ''}` }),
    mine.has(m.id) ? h('button', { class: 'small ghost danger', text: 'Αφαίρεση', onclick: async () => {
      const [provider, ...rest] = m.id.split('/');
      state.status = await api('/api/models/remove', { provider, model: rest.join('/') });
      await loadStatus();
      renderSettings();
    } }) : h('span', { class: 'tag', text: 'από αρχείο ρυθμίσεων' }))));
}

$('keyForm').onsubmit = async (e) => {
  e.preventDefault();
  $('keyErr').textContent = '';
  $('keyOk').textContent = '';
  try {
    await api('/api/key', { provider: $('keyProvider').value, key: $('keyValue').value });
    $('keyValue').value = '';
    $('keyOk').textContent = 'Αποθηκεύτηκε. Ισχύει αμέσως.';
    await loadStatus();
    renderSettings();
    if (!state.sessionId) renderEmpty();
  } catch (err) {
    $('keyErr').textContent = err.message;
  }
};

let providerModels = [];
$('btnLoadModels').onclick = async () => {
  $('mErr').textContent = '';
  try {
    $('btnLoadModels').disabled = true;
    const { models } = await api(`/api/models?provider=${encodeURIComponent($('mProvider').value)}`);
    providerModels = models;
    $('mFilter').hidden = false;
    $('mList').hidden = false;
    renderProviderModels();
  } catch (err) {
    $('mErr').textContent = err.message;
  } finally {
    $('btnLoadModels').disabled = false;
  }
};
$('mFilter').oninput = renderProviderModels;

function renderProviderModels() {
  const f = $('mFilter').value.trim().toLowerCase();
  const prov = $('mProvider').value;
  const have = new Set(state.status.models.map((m) => m.id));
  const items = providerModels.filter((m) => !f || m.toLowerCase().includes(f)).slice(0, 200);
  $('mList').replaceChildren(...items.map((m) => {
    const tier = h('select', { class: 'small' }, ['auto', 'fast', 'balanced', 'strong'].map((t) => h('option', { value: t, text: t })));
    return h('div', { class: 'item' }, h('span', { class: 'mid', text: m }), tier,
      have.has(`${prov}/${m}`) ? h('span', { class: 'chip ok', text: 'υπάρχει' }) : h('button', { class: 'small', text: 'Προσθήκη', onclick: async (ev) => {
        ev.target.disabled = true;
        try {
          await api('/api/models/add', { provider: prov, model: m, tier: tier.value });
          await loadStatus();
          renderCatalog();
          ev.target.replaceWith(h('span', { class: 'chip ok', text: 'προστέθηκε' }));
        } catch (err) {
          ev.target.disabled = false;
          $('mErr').textContent = err.message;
        }
      } }));
  }));
}

$('defMode').onchange = () => api('/api/settings/defaults', { mode: $('defMode').value }).then(loadStatus).then(() => toast('Αποθηκεύτηκε.', 'ok'));
$('defPerm').onchange = () => api('/api/settings/defaults', { permissionMode: $('defPerm').value }).then(loadStatus).then(() => toast('Αποθηκεύτηκε.', 'ok'));

$('btnSaveMedia').onclick = async () => {
  $('mediaOk').textContent = '';
  $('mediaErr').textContent = '';
  const body = { outputDir: $('mediaDir').value };
  for (const k of ['image', 'video', 'speech', 'audio', 'transcribe']) {
    body[k] = { model: $(`md_${k}_model`).value };
    if ($(`md_${k}_voice`)) body[k].voice = $(`md_${k}_voice`).value;
  }
  try {
    await api('/api/settings/media', body);
    await loadStatus();
    renderSettings();
    $('mediaOk').textContent = 'Αποθηκεύτηκε.';
  } catch (err) {
    $('mediaErr').textContent = err.message;
  }
};

$('btnSavePerms').onclick = async () => {
  const lines = (id) => $(id).value.split('\n').map((s) => s.trim()).filter(Boolean);
  try {
    await api('/api/settings/permissions', { allow: lines('permAllow'), deny: lines('permDeny') });
    await loadStatus();
    $('permOk').textContent = 'Αποθηκεύτηκε. Ισχύει στο επόμενο μήνυμα.';
  } catch (err) {
    toast(err.message, 'err');
  }
};

async function restartServer() {
  try {
    await api('/api/restart', {});
  } catch (err) {
    toast(err.message, 'err');
    return false;
  }
  const before = state.status?.build;
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    try {
      const r = await fetch('/api/status');
      if (r.ok && (await r.json()).build !== before) return location.reload();
    } catch {
      // ακόμα ξεκινά
    }
  }
  toast('Ο server δεν ξεκίνησε ξανά. Άνοιξε ξανά το Start Harness.bat.', 'err');
  return false;
}

// Ενημερώσεις: αν τα αρχεία άλλαξαν στον δίσκο αλλά τρέχει ακόμα ο παλιός server, εμφανίζεται
// μπάρα με «Επανεκκίνηση». Αν ο server άλλαξε (νέο build), η σελίδα φορτώνει ξανά μόνη της.
function checkBuild(s) {
  if (state.build && s.build && s.build !== state.build) return location.reload();
  state.build ??= s.build;
  showUpdateBar(!s.build || s.stale);
}

function showUpdateBar(show) {
  let bar = document.getElementById('updateBar');
  if (!show) return bar?.remove();
  if (bar) return;
  const btn = h('button', { class: 'small primary', text: 'Επανεκκίνηση τώρα' });
  btn.onclick = async () => {
    btn.disabled = true;
    btn.textContent = 'Επανεκκίνηση…';
    if (!(await restartServer())) {
      btn.disabled = false;
      btn.textContent = 'Επανεκκίνηση τώρα';
    }
  };
  bar = h('div', { id: 'updateBar', class: 'update-bar' },
    h('span', { text: 'Υπάρχει νέα έκδοση του Hexacore, αλλά τρέχει ακόμα η παλιά. Κάνε επανεκκίνηση για να ισχύσουν οι αλλαγές.' }),
    btn);
  document.body.append(bar);
}

setInterval(async () => {
  if (document.hidden) return;
  try {
    const r = await fetch('/api/status');
    if (r.ok) checkBuild(await r.json());
  } catch {
    // ο server κάνει επανεκκίνηση
  }
}, 30_000);

// ------------------------------------------------------------ modal, έξοδος

function modal(title, content) {
  $('modalTitle').textContent = title;
  $('modalBody').replaceChildren(content);
  $('modal').hidden = false;
}
function closeModal() {
  $('modal').hidden = true;
}
$('modalClose').onclick = closeModal;
$('modal').onclick = (e) => e.target === $('modal') && closeModal();

$('btnExit').onclick = async () => {
  if (!confirm('Τερματισμός του Hexacore; Οι αυτοματισμοί σταματούν μέχρι να το ανοίξεις ξανά.')) return;
  await api('/api/shutdown', {}).catch(() => {});
  document.body.replaceChildren(h('div', { class: 'empty', style: 'margin-top:20vh' }, h('img', { class: 'logo', src: '/logo.svg' }), h('h2', { text: 'Το Hexacore έκλεισε' }), h('p', { text: 'Μπορείς να κλείσεις αυτό το παράθυρο.' })));
};

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) document.title = 'Hexacore';
});

// ------------------------------------------------------------ εκκίνηση

(async function start() {
  try {
    await loadStatus();
  } catch (err) {
    toast(err.message, 'err');
  }
  connectEvents();
  await loadSessions().catch(() => {});
  newChat();
  if (!state.status?.hasProvider) showPage('settings');
})();
