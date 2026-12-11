// Παραγωγή πολυμέσων: εικόνα, βίντεο, ομιλία (TTS), ήχος/μουσική και μεταγραφή ομιλίας.
// Adapters: OpenRouter (/images, /videos, /audio/speech, /audio/transcriptions, audio μέσω chat) και OpenAI.
// Ό,τι δεν υποστηρίζει ο πάροχος αποτυγχάνει με καθαρό μήνυμα. Τίποτα δεν "προσποιείται".
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redact } from './redact.js';
import { OPENROUTER_HEADERS, readSse } from './providers.js';

export const MEDIA_KINDS = ['image', 'video', 'speech', 'audio', 'transcribe'];

// Προεπιλογές ανά πάροχο. Αλλάζουν από τις Ρυθμίσεις ή το "media" του config.
export const MEDIA_DEFAULTS = {
  openrouter: {
    image: { model: 'google/gemini-2.5-flash-image' },
    video: { model: 'google/veo-3.1' },
    speech: { model: 'google/gemini-3.8-flash-lite-tts', voice: 'Kore' },
    audio: { model: 'openai/gpt-audio', voice: 'alloy' },
    transcribe: { model: 'openai/whisper-1' },
  },
  openai: {
    image: { model: 'gpt-image-1' },
    speech: { model: 'gpt-4o-mini-tts', voice: 'alloy' },
    audio: { model: 'gpt-4o-audio-preview', voice: 'alloy' },
    transcribe: { model: 'whisper-1' },
  },
};

const EXT = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/pcm': 'pcm',
  'audio/ogg': 'ogg',
};
const MIME_OF = Object.fromEntries(Object.entries(EXT).map(([m, e]) => [e, m]));
MIME_OF.jpeg = 'image/jpeg';
MIME_OF.m4a = 'audio/mp4';
MIME_OF.flac = 'audio/flac';
MIME_OF.webm = 'video/webm';

export function defaultOutputDir() {
  return path.join(os.homedir(), 'Hexacore Media');
}

function expandHome(p) {
  return p?.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p;
}

function slugify(text) {
  return (
    String(text ?? '')
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^\p{L}\p{N}]+/gu, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'media'
  );
}

// Επιλέγει πάροχο πολυμέσων: ρητός από το config, αλλιώς OpenRouter, αλλιώς OpenAI.
export function resolveMediaProvider(providersCfg, mediaCfg = {}) {
  const wanted = mediaCfg.provider;
  const candidates = wanted ? [wanted] : ['openrouter', 'openai'];
  for (const name of candidates) {
    const p = providersCfg[name];
    if (p?.apiKey && MEDIA_DEFAULTS[name]) return { name, baseUrl: p.baseUrl.replace(/\/$/, ''), apiKey: p.apiKey };
  }
  return null;
}

export class MediaStudio {
  constructor({ providers = {}, config = {}, fetchImpl = fetch } = {}) {
    this.config = config;
    this.provider = resolveMediaProvider(providers, config);
    this.fetch = fetchImpl;
    this.outputDir = path.resolve(expandHome(config.outputDir) || defaultOutputDir());
  }

  get available() {
    return !!this.provider;
  }

  settingsFor(kind) {
    const base = this.provider ? MEDIA_DEFAULTS[this.provider.name]?.[kind] : null;
    return { ...(base ?? {}), ...(this.config[kind] ?? {}) };
  }

  #require(kind) {
    if (!this.provider) {
      throw new Error('Δεν υπάρχει πάροχος πολυμέσων. Βάλε κλειδί OpenRouter (ή OpenAI) στις Ρυθμίσεις.');
    }
    if (!MEDIA_DEFAULTS[this.provider.name][kind] && !this.config[kind]?.model) {
      throw new Error(`Ο πάροχος ${this.provider.name} δεν υποστηρίζει ${kind}. Χρησιμοποίησε OpenRouter για αυτό.`);
    }
    return this.provider;
  }

  #headers(extra = {}) {
    const p = this.provider;
    return {
      authorization: `Bearer ${p.apiKey}`,
      ...(p.name === 'openrouter' ? OPENROUTER_HEADERS : {}),
      ...extra,
    };
  }

  async #post(url, body, { raw = false, timeoutMs = 300_000, signal } = {}) {
    const res = await this.fetch(url, {
      method: 'POST',
      headers: this.#headers({ 'content-type': 'application/json' }),
      body: JSON.stringify(body),
      signal: signal ?? AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw await this.#error(res, url);
    if (raw) return res;
    return res.json();
  }

  async #error(res, url) {
    const text = await res.text().catch(() => '');
    let msg = text.slice(0, 400);
    try {
      const data = JSON.parse(text);
      msg = data?.error?.message ?? (typeof data?.error === 'string' ? data.error : msg);
    } catch {
      // όχι JSON
    }
    const hint =
      res.status === 401 ? ' (λάθος ή ληγμένο κλειδί)' : res.status === 402 ? ' (δεν υπάρχει υπόλοιπο στον λογαριασμό)' : res.status === 404 ? ' (το μοντέλο ή η λειτουργία δεν υπάρχει σε αυτόν τον πάροχο)' : '';
    const err = new Error(redact(`HTTP ${res.status}${hint} από ${url}: ${msg}`));
    err.status = res.status;
    return err;
  }

  // Αποθηκεύει bytes στον φάκελο πολυμέσων και γράφει εγγραφή στο ευρετήριο της Συλλογής.
  save(kind, buffer, { mediaType, prompt, model, costUsd, name } = {}) {
    const day = new Date().toISOString().slice(0, 10);
    const dir = path.join(this.outputDir, day);
    fs.mkdirSync(dir, { recursive: true });
    const ext = EXT[mediaType] ?? 'bin';
    const stamp = new Date().toISOString().slice(11, 19).replace(/:/g, '');
    let file = path.join(dir, `${kind}-${stamp}-${slugify(name ?? prompt)}.${ext}`);
    for (let i = 2; fs.existsSync(file); i++) file = file.replace(/(-\d+)?\.(\w+)$/, `-${i}.$2`);
    fs.writeFileSync(file, buffer);
    const entry = { file, kind, mediaType, model, prompt: String(prompt ?? '').slice(0, 500), costUsd: costUsd ?? null, createdAt: new Date().toISOString(), bytes: buffer.length };
    fs.appendFileSync(path.join(this.outputDir, 'index.jsonl'), JSON.stringify(entry) + '\n', 'utf8');
    return entry;
  }

  list({ limit = 200 } = {}) {
    const index = path.join(this.outputDir, 'index.jsonl');
    if (!fs.existsSync(index)) return [];
    return fs
      .readFileSync(index, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter((e) => e && fs.existsSync(e.file))
      .reverse()
      .slice(0, limit);
  }

  async #download(url, { auth = false } = {}) {
    // Το κλειδί στέλνεται μόνο στον ίδιο τον πάροχο, και τα redirects ακολουθούνται χωρίς αυτό.
    const sameOrigin = new URL(url).origin === new URL(this.provider.baseUrl).origin;
    let res = await this.fetch(url, {
      headers: auth && sameOrigin ? this.#headers() : {},
      redirect: 'manual',
      signal: AbortSignal.timeout(300_000),
    });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      res = await this.fetch(new URL(res.headers.get('location'), url).toString(), { signal: AbortSignal.timeout(300_000) });
    }
    if (!res.ok) throw await this.#error(res, url.split('?')[0]);
    const mediaType = (res.headers.get('content-type') ?? '').split(';')[0].trim();
    return { buffer: Buffer.from(await res.arrayBuffer()), mediaType };
  }

  // ------------------------------------------------------------ εικόνα

  async generateImage({ prompt, model, aspectRatio, resolution, n = 1, inputImages = [], signal } = {}) {
    const p = this.#require('image');
    model ||= this.settingsFor('image').model;
    if (!prompt) throw new Error('Λείπει η περιγραφή (prompt) της εικόνας.');
    const refs = inputImages.map((file) => fileToDataUrl(file));
    let items;
    let costUsd = null;
    if (p.name === 'openai') {
      const body = { model, prompt, n };
      if (resolution) body.size = resolution;
      const data = await this.#post(`${p.baseUrl}/images/generations`, body, { signal });
      items = data.data ?? [];
    } else {
      const body = { model, prompt, n };
      if (aspectRatio) body.aspect_ratio = aspectRatio;
      if (resolution) body.resolution = resolution;
      if (refs.length) body.input_references = refs.map((url) => ({ type: 'image_url', image_url: { url } }));
      try {
        const data = await this.#post(`${p.baseUrl}/images`, body, { signal });
        items = data.data ?? [];
        costUsd = data.usage?.cost ?? null;
      } catch (err) {
        if (err.status !== 404 && err.status !== 405) throw err;
        // Παλαιότερα μοντέλα εικόνας δουλεύουν μόνο μέσω chat completions με modalities.
        ({ items, costUsd } = await this.#imageViaChat({ prompt, model, aspectRatio, refs, signal }));
      }
    }
    if (!items.length) throw new Error(`Το μοντέλο ${model} δεν επέστρεψε εικόνα.`);
    const saved = [];
    for (const item of items) {
      let buffer;
      let mediaType = item.media_type ?? 'image/png';
      if (item.b64_json) buffer = Buffer.from(item.b64_json, 'base64');
      else if (item.url?.startsWith('data:')) ({ buffer, mediaType } = parseDataUrl(item.url));
      else if (item.url) ({ buffer, mediaType } = await this.#download(item.url));
      else continue;
      saved.push(this.save('image', buffer, { mediaType: mediaType || 'image/png', prompt, model, costUsd: saved.length ? null : costUsd }));
    }
    return { files: saved, costUsd, model };
  }

  async #imageViaChat({ prompt, model, aspectRatio, refs, signal }) {
    const p = this.provider;
    const content = refs.length ? [{ type: 'text', text: prompt }, ...refs.map((url) => ({ type: 'image_url', image_url: { url } }))] : prompt;
    const body = { model, messages: [{ role: 'user', content }], modalities: ['image', 'text'], usage: { include: true } };
    if (aspectRatio) body.image_config = { aspect_ratio: aspectRatio };
    const data = await this.#post(`${p.baseUrl}/chat/completions`, body, { signal });
    const images = data.choices?.[0]?.message?.images ?? [];
    return { items: images.map((img) => ({ url: img.image_url?.url ?? img.url })), costUsd: data.usage?.cost ?? null };
  }

  // ------------------------------------------------------------ βίντεο (ασύγχρονο)

  async generateVideo({ prompt, model, duration, resolution, aspectRatio, generateAudio, firstFrame, onProgress, signal, pollMs = 5000, maxWaitMs = 20 * 60_000 } = {}) {
    const p = this.#require('video');
    if (p.name !== 'openrouter') throw new Error('Η παραγωγή βίντεο γίνεται μέσω OpenRouter. Βάλε κλειδί OpenRouter.');
    model ||= this.settingsFor('video').model;
    if (!prompt && !firstFrame) throw new Error('Λείπει η περιγραφή (prompt) του βίντεο.');
    const body = { model };
    if (prompt) body.prompt = prompt;
    if (duration) body.duration = Math.round(Number(duration));
    if (resolution) body.resolution = resolution;
    if (aspectRatio) body.aspect_ratio = aspectRatio;
    if (typeof generateAudio === 'boolean') body.generate_audio = generateAudio;
    if (firstFrame) body.frame_images = [{ type: 'image_url', image_url: { url: fileToDataUrl(firstFrame) }, frame_type: 'first_frame' }];
    const job = await this.#post(`${p.baseUrl}/videos`, body, { signal });
    const pollUrl = job.polling_url ?? `${p.baseUrl}/videos/${job.id}`;
    if (new URL(pollUrl).origin !== new URL(p.baseUrl).origin) throw new Error('Μη αναμενόμενο polling URL από τον πάροχο.');
    onProgress?.(`Το βίντεο μπήκε στην ουρά (${job.id}).`);
    const started = Date.now();
    let status = job;
    while (!['completed', 'failed', 'cancelled', 'expired'].includes(status.status)) {
      if (signal?.aborted) throw new Error('Διακόπηκε από τον χρήστη (η δουλειά μπορεί να συνεχίζει στον πάροχο).');
      if (Date.now() - started > maxWaitMs) throw new Error(`Το βίντεο δεν ολοκληρώθηκε σε ${Math.round(maxWaitMs / 60000)} λεπτά (id ${job.id}).`);
      await new Promise((r) => setTimeout(r, pollMs));
      const res = await this.fetch(pollUrl, { headers: this.#headers(), signal: AbortSignal.timeout(60_000) });
      if (!res.ok) throw await this.#error(res, pollUrl);
      status = await res.json();
      onProgress?.(`Βίντεο: ${status.status} (${Math.round((Date.now() - started) / 1000)}s)`);
    }
    if (status.status !== 'completed') throw new Error(`Η παραγωγή βίντεο απέτυχε (${status.status}): ${redact(JSON.stringify(status.error ?? ''))}`);
    const urls = status.unsigned_urls?.length ? status.unsigned_urls : [`${p.baseUrl}/videos/${job.id}/content?index=0`];
    const costUsd = status.usage?.cost ?? null;
    const files = [];
    for (const url of urls) {
      const { buffer, mediaType } = await this.#download(url, { auth: true });
      files.push(this.save('video', buffer, { mediaType: mediaType.startsWith('video/') ? mediaType : 'video/mp4', prompt, model, costUsd: files.length ? null : costUsd }));
    }
    return { files, costUsd, model, jobId: job.id };
  }

  // ------------------------------------------------------------ ομιλία (TTS)

  async generateSpeech({ text, model, voice, format = 'mp3', instructions, signal } = {}) {
    const p = this.#require('speech');
    const s = this.settingsFor('speech');
    model ||= s.model;
    voice ||= s.voice;
    if (!text) throw new Error('Λείπει το κείμενο για ομιλία.');
    const body = { model, input: text, response_format: format };
    if (voice) body.voice = voice;
    if (instructions) body.instructions = instructions;
    const res = await this.#post(`${p.baseUrl}/audio/speech`, body, { raw: true, signal });
    const type = (res.headers.get('content-type') ?? '').split(';')[0].trim();
    let buffer = Buffer.from(await res.arrayBuffer());
    let mediaType = type || (format === 'wav' ? 'audio/wav' : 'audio/mpeg');
    if (type.includes('json')) {
      // output_delivery=url: JSON με σύνδεσμο
      const data = JSON.parse(buffer.toString('utf8'));
      if (!data.url) throw new Error('Ο πάροχος δεν επέστρεψε ήχο.');
      ({ buffer, mediaType } = await this.#download(data.url));
    }
    if (mediaType === 'audio/pcm' || format === 'pcm') {
      buffer = pcm16ToWav(buffer);
      mediaType = 'audio/wav';
    }
    return { files: [this.save('speech', buffer, { mediaType, prompt: text, model })], model };
  }

  // ------------------------------------------------------------ ήχος/μουσική μέσω chat (audio output)

  async generateAudio({ prompt, model, voice, signal } = {}) {
    const p = this.#require('audio');
    const s = this.settingsFor('audio');
    model ||= s.model;
    voice ||= s.voice;
    if (!prompt) throw new Error('Λείπει η περιγραφή του ήχου.');
    const body = {
      model,
      messages: [{ role: 'user', content: prompt }],
      modalities: ['text', 'audio'],
      audio: { voice, format: 'pcm16' },
      stream: true,
    };
    if (p.name === 'openrouter') body.usage = { include: true };
    const res = await this.#post(`${p.baseUrl}/chat/completions`, body, { raw: true, signal });
    const parts = [];
    let transcript = '';
    let costUsd = null;
    await readSse(res, ({ data }) => {
      if (data === '[DONE]') return;
      let ev;
      try {
        ev = JSON.parse(data);
      } catch {
        return;
      }
      if (ev.error) throw new Error(redact(ev.error.message ?? JSON.stringify(ev.error)));
      if (ev.usage?.cost !== undefined) costUsd = ev.usage.cost;
      const audio = ev.choices?.[0]?.delta?.audio;
      if (audio?.data) parts.push(audio.data);
      if (audio?.transcript) transcript += audio.transcript;
    });
    if (!parts.length) throw new Error(`Το μοντέλο ${model} δεν επέστρεψε ήχο (μάλλον δεν έχει audio output).`);
    const pcm = Buffer.concat(parts.map((b64) => Buffer.from(b64, 'base64')));
    const entry = this.save('audio', pcm16ToWav(pcm), { mediaType: 'audio/wav', prompt, model, costUsd });
    return { files: [entry], transcript, costUsd, model };
  }

  // ------------------------------------------------------------ μεταγραφή (speech-to-text)

  async transcribe({ file, model, language, signal } = {}) {
    const p = this.#require('transcribe');
    model ||= this.settingsFor('transcribe').model;
    const ext = path.extname(file).slice(1).toLowerCase();
    const data = fs.readFileSync(file);
    if (data.length > 25_000_000) throw new Error('Το αρχείο ήχου ξεπερνά τα 25 MB.');
    if (p.name === 'openai') {
      const form = new FormData();
      form.append('model', model);
      if (language) form.append('language', language);
      form.append('file', new Blob([data], { type: MIME_OF[ext] ?? 'application/octet-stream' }), path.basename(file));
      const res = await this.fetch(`${p.baseUrl}/audio/transcriptions`, { method: 'POST', headers: this.#headers(), body: form, signal: signal ?? AbortSignal.timeout(300_000) });
      if (!res.ok) throw await this.#error(res, `${p.baseUrl}/audio/transcriptions`);
      return { text: (await res.json()).text ?? '', model };
    }
    const body = { model, input_audio: { data: data.toString('base64'), format: ext || 'mp3' } };
    if (language) body.language = language;
    const out = await this.#post(`${p.baseUrl}/audio/transcriptions`, body, { signal });
    return { text: out.text ?? '', model, costUsd: out.usage?.cost ?? null };
  }

  // Λίστα μοντέλων του παρόχου για ένα είδος (για τις Ρυθμίσεις).
  async listModels(kind) {
    const p = this.#require(kind === 'transcribe' ? 'transcribe' : kind);
    const route = { image: '/images/models', video: '/videos/models', speech: '/audio/speech/models', transcribe: '/audio/transcriptions/models' }[kind];
    if (!route || p.name !== 'openrouter') return [];
    const res = await this.fetch(`${p.baseUrl}${route}`, { headers: this.#headers(), signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw await this.#error(res, `${p.baseUrl}${route}`);
    const data = await res.json();
    return (data.data ?? data.models ?? []).map((m) => (typeof m === 'string' ? m : m.id)).filter(Boolean).sort();
  }
}

export function parseDataUrl(url) {
  const m = String(url).match(/^data:([^;,]+)?(;base64)?,(.*)$/s);
  if (!m) throw new Error('Μη έγκυρο data URL');
  return { mediaType: m[1] || 'application/octet-stream', buffer: m[2] ? Buffer.from(m[3], 'base64') : Buffer.from(decodeURIComponent(m[3])) };
}

export function fileToDataUrl(file) {
  const ext = path.extname(file).slice(1).toLowerCase();
  const type = MIME_OF[ext];
  if (!type?.startsWith('image/')) throw new Error(`Μόνο εικόνες png/jpg/webp/gif ως είσοδος: ${file}`);
  const data = fs.readFileSync(file);
  if (data.length > 10_000_000) throw new Error('Η εικόνα εισόδου ξεπερνά τα 10 MB.');
  return `data:${type};base64,${data.toString('base64')}`;
}

// Τυλίγει ωμό PCM16 (mono, 24 kHz) σε αρχείο WAV ώστε να παίζει παντού.
export function pcm16ToWav(pcm, sampleRate = 24_000, channels = 1) {
  const header = Buffer.alloc(44);
  const byteRate = sampleRate * channels * 2;
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}
