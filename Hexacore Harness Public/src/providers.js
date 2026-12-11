// Adapters για τους providers. Όλοι μιλούν μία εσωτερική μορφή μηνυμάτων:
//   { role: 'user', content, images?: [{ mediaType, data }] }
//   { role: 'assistant', content, toolCalls: [{ id, name, input }] }
//   { role: 'tool', toolCallId, name, content, isError, images?: [{ mediaType, data }] }
// και επιστρέφουν { text, toolCalls, stopReason, usage: { input, output, costUsd? } }.
//
// Με onText(chunk) η απάντηση έρχεται με streaming (SSE). Χωρίς αυτό, ένα απλό αίτημα.
import { redact, registerSecret } from './redact.js';

export function createProvider(name, cfg) {
  if (cfg.apiKey) registerSecret(cfg.apiKey);
  switch (cfg.type) {
    case 'anthropic':
      return anthropicProvider(name, cfg);
    case 'openai': // OpenAI, OpenRouter, Groq, DeepSeek, Gemini (OpenAI-compat), Ollama, LM Studio, κ.λπ.
      return openaiCompatProvider(name, cfg);
    default:
      throw new Error(`Άγνωστος τύπος provider "${cfg.type}" για "${name}"`);
  }
}

const isOpenRouter = (baseUrl) => /openrouter\.ai/i.test(baseUrl ?? '');
export const OPENROUTER_HEADERS = { 'X-Title': 'Hexacore Harness', 'HTTP-Referer': 'http://localhost/hexacore-harness' };

function combineSignals(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeout;
  return typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeout]) : signal;
}

function errorFrom(res, text, url) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  const msg = data?.error?.message ?? (typeof data?.error === 'string' ? data.error : null) ?? text.slice(0, 500);
  const err = new Error(redact(`HTTP ${res.status} από ${url}: ${msg}`));
  err.status = res.status;
  err.detail = redact(msg);
  return err;
}

async function request(url, headers, body, { timeoutMs = 300_000, signal } = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: combineSignals(signal, timeoutMs),
  });
  if (!res.ok) throw errorFrom(res, await res.text(), url);
  return res;
}

async function postJson(url, headers, body, opts) {
  const res = await request(url, headers, body, opts);
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Μη έγκυρη απάντηση JSON από ${url}: ${text.slice(0, 200)}`);
  }
}

// Διαβάζει ένα SSE stream και καλεί onEvent({ event, data }) για κάθε γεγονός.
export async function readSse(res, onEvent) {
  const decoder = new TextDecoder();
  let buffer = '';
  let event = null;
  let data = [];
  const flush = () => {
    if (data.length) onEvent({ event, data: data.join('\n') });
    event = null;
    data = [];
  };
  for await (const chunk of res.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).replace(/\r$/, '');
      buffer = buffer.slice(idx + 1);
      if (line === '') flush();
      else if (line.startsWith(':')) continue; // σχόλιο / keep-alive
      else if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) {
    for (const line of buffer.split('\n')) if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
  }
  flush();
}

// ---------------------------------------------------------------- Anthropic

function anthropicProvider(name, { apiKey, baseUrl = 'https://api.anthropic.com' }) {
  if (!apiKey) throw new Error(`Ο provider "${name}" θέλει API key`);
  const url = `${baseUrl.replace(/\/$/, '')}/v1/messages`;
  const headers = { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' };
  return {
    name,
    type: 'anthropic',
    async chat({ model, system, messages, tools = [], maxTokens = 8192, onText, signal }) {
      const body = { model, max_tokens: maxTokens, system, messages: toAnthropicMessages(messages) };
      if (tools.length) {
        body.tools = tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
      }
      if (!onText) {
        const data = await postJson(url, headers, body, { signal });
        const blocks = data.content ?? [];
        return {
          text: blocks.filter((b) => b.type === 'text').map((b) => b.text).join(''),
          toolCalls: blocks.filter((b) => b.type === 'tool_use').map((b) => ({ id: b.id, name: b.name, input: b.input ?? {} })),
          stopReason: data.stop_reason,
          usage: { input: data.usage?.input_tokens, output: data.usage?.output_tokens },
        };
      }
      const res = await request(url, headers, { ...body, stream: true }, { signal });
      const blocks = [];
      const out = { text: '', toolCalls: [], stopReason: null, usage: { input: 0, output: 0 } };
      await readSse(res, ({ data }) => {
        let ev;
        try {
          ev = JSON.parse(data);
        } catch {
          return;
        }
        switch (ev.type) {
          case 'message_start':
            out.usage.input = ev.message?.usage?.input_tokens ?? 0;
            break;
          case 'content_block_start':
            blocks[ev.index] = { ...ev.content_block, json: '' };
            break;
          case 'content_block_delta': {
            const b = blocks[ev.index];
            if (!b) break;
            if (ev.delta.type === 'text_delta') {
              out.text += ev.delta.text;
              onText(ev.delta.text);
            } else if (ev.delta.type === 'input_json_delta') b.json += ev.delta.partial_json;
            break;
          }
          case 'message_delta':
            out.stopReason = ev.delta?.stop_reason ?? out.stopReason;
            out.usage.output = ev.usage?.output_tokens ?? out.usage.output;
            break;
          case 'error':
            throw new Error(redact(`Anthropic stream: ${ev.error?.message ?? data}`));
          default:
        }
      });
      for (const b of blocks) {
        if (b?.type === 'tool_use') out.toolCalls.push({ id: b.id, name: b.name, input: safeParse(b.json) });
      }
      return out;
    },
  };
}

const imageBlock = (img) => ({ type: 'image', source: { type: 'base64', media_type: img.mediaType, data: img.data } });

export function toAnthropicMessages(messages) {
  const out = [];
  for (const m of messages) {
    if (m.role === 'user') {
      const content = m.images?.length ? [...m.images.map(imageBlock), { type: 'text', text: m.content || '(εικόνα)' }] : m.content;
      const last = out[out.length - 1];
      // Δύο συνεχόμενα user μηνύματα ενώνονται (π.χ. μετά από ακυρωμένη σειρά).
      if (last?.role === 'user' && typeof last.content === 'string' && typeof content === 'string') {
        last.content += `\n\n${content}`;
      } else out.push({ role: 'user', content });
    } else if (m.role === 'assistant') {
      const blocks = [];
      if (m.content) blocks.push({ type: 'text', text: m.content });
      for (const tc of m.toolCalls ?? []) blocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.input ?? {} });
      out.push({ role: 'assistant', content: blocks.length ? blocks : [{ type: 'text', text: '...' }] });
    } else if (m.role === 'tool') {
      const content = m.images?.length
        ? [{ type: 'text', text: m.content || '(εικόνα)' }, ...m.images.map(imageBlock)]
        : m.content || '(κενό αποτέλεσμα)';
      const block = { type: 'tool_result', tool_use_id: m.toolCallId, content, is_error: !!m.isError };
      const last = out[out.length - 1];
      // Τα αποτελέσματα εργαλείων ενός βήματος μπαίνουν στο ίδιο user μήνυμα, όπως απαιτεί το Anthropic API.
      if (last?.role === 'user' && Array.isArray(last.content) && last.content.every((b) => b.type === 'tool_result')) {
        last.content.push(block);
      } else {
        out.push({ role: 'user', content: [block] });
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------- OpenAI-compatible

const dataUrl = (img) => `data:${img.mediaType};base64,${img.data}`;

export function toOpenAiMessages(system, messages) {
  const msgs = [{ role: 'system', content: system }];
  let pendingImages = []; // εικόνες από εργαλεία: μπαίνουν σε user μήνυμα μετά τα tool μηνύματα
  const flushImages = () => {
    if (!pendingImages.length) return;
    msgs.push({
      role: 'user',
      content: [
        { type: 'text', text: 'Εικόνες από τα αποτελέσματα των εργαλείων:' },
        ...pendingImages.map((img) => ({ type: 'image_url', image_url: { url: dataUrl(img) } })),
      ],
    });
    pendingImages = [];
  };
  for (const m of messages) {
    if (m.role !== 'tool') flushImages();
    if (m.role === 'user') {
      if (m.images?.length) {
        msgs.push({
          role: 'user',
          content: [{ type: 'text', text: m.content || '(εικόνα)' }, ...m.images.map((img) => ({ type: 'image_url', image_url: { url: dataUrl(img) } }))],
        });
      } else msgs.push({ role: 'user', content: m.content });
    } else if (m.role === 'assistant') {
      const msg = { role: 'assistant', content: m.content || null };
      if (m.toolCalls?.length) {
        msg.tool_calls = m.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: { name: tc.name, arguments: JSON.stringify(tc.input ?? {}) },
        }));
      }
      msgs.push(msg);
    } else if (m.role === 'tool') {
      msgs.push({ role: 'tool', tool_call_id: m.toolCallId, content: m.content || '(κενό αποτέλεσμα)' });
      if (m.images?.length) pendingImages.push(...m.images);
    }
  }
  flushImages();
  return msgs;
}

function openaiCompatProvider(name, { apiKey, baseUrl }) {
  if (!baseUrl) throw new Error(`Ο provider "${name}" θέλει baseUrl`);
  const url = `${baseUrl.replace(/\/$/, '')}/chat/completions`;
  const headers = { ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}), ...(isOpenRouter(baseUrl) ? OPENROUTER_HEADERS : {}) };
  return {
    name,
    type: 'openai',
    async chat({ model, system, messages, tools = [], maxTokens = 8192, onText, onReasoning, signal }) {
      const body = { model, messages: toOpenAiMessages(system, messages), max_tokens: maxTokens };
      if (tools.length) {
        body.tools = tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
      }
      if (isOpenRouter(baseUrl)) body.usage = { include: true }; // το OpenRouter επιστρέφει και το κόστος
      const toNoTools = (err) => {
        // Πολλά μοντέλα (π.χ. μέσω OpenRouter ή τοπικών servers) απορρίπτουν το αίτημα όταν έχει tools.
        const says = /tool/i.test(err.detail ?? err.message);
        if (body.tools && (err.status === 400 || err.status === 404) && says) {
          const noTools = new Error(`Το μοντέλο ${model} δεν δέχεται εργαλεία: ${err.detail ?? err.message}`);
          noTools.code = 'NO_TOOLS';
          return noTools;
        }
        return err;
      };

      if (!onText) {
        let data;
        try {
          data = await postJson(url, headers, body, { signal });
        } catch (err) {
          throw toNoTools(err);
        }
        if (data.error) throw new Error(redact(`${name}: ${data.error.message ?? JSON.stringify(data.error)}`));
        const choice = data.choices?.[0] ?? {};
        const msg = choice.message ?? {};
        return {
          text: msg.content ?? '',
          toolCalls: (msg.tool_calls ?? []).map((tc) => ({ id: tc.id, name: tc.function.name, input: safeParse(tc.function.arguments) })),
          stopReason: choice.finish_reason,
          usage: { input: data.usage?.prompt_tokens, output: data.usage?.completion_tokens, costUsd: data.usage?.cost },
        };
      }

      let res;
      try {
        res = await request(url, headers, { ...body, stream: true, stream_options: { include_usage: true } }, { signal });
      } catch (err) {
        throw toNoTools(err);
      }
      const out = { text: '', toolCalls: [], stopReason: null, usage: { input: 0, output: 0 } };
      const calls = [];
      await readSse(res, ({ data }) => {
        if (data === '[DONE]') return;
        let ev;
        try {
          ev = JSON.parse(data);
        } catch {
          return;
        }
        if (ev.error) throw new Error(redact(`${name}: ${ev.error.message ?? JSON.stringify(ev.error)}`));
        if (ev.usage) {
          out.usage = { input: ev.usage.prompt_tokens ?? 0, output: ev.usage.completion_tokens ?? 0, costUsd: ev.usage.cost };
        }
        const choice = ev.choices?.[0];
        if (!choice) return;
        const delta = choice.delta ?? {};
        if (delta.content) {
          out.text += delta.content;
          onText(delta.content);
        }
        if (delta.reasoning && onReasoning) onReasoning(delta.reasoning);
        for (const tc of delta.tool_calls ?? []) {
          const i = tc.index ?? calls.length;
          calls[i] ??= { id: '', name: '', args: '' };
          if (tc.id) calls[i].id = tc.id;
          if (tc.function?.name) calls[i].name += tc.function.name;
          if (tc.function?.arguments) calls[i].args += tc.function.arguments;
        }
        if (choice.finish_reason) out.stopReason = choice.finish_reason;
      });
      out.toolCalls = calls
        .filter((c) => c?.name)
        .map((c, i) => ({ id: c.id || `call_${Date.now()}_${i}`, name: c.name, input: safeParse(c.args) }));
      return out;
    },
  };
}

function safeParse(s) {
  try {
    return JSON.parse(s || '{}');
  } catch {
    return {};
  }
}

// Ρωτά τον πάροχο ποια μοντέλα έχει διαθέσιμα για το κλειδί του.
// Anthropic: GET /v1/models (με σελίδες). Όλοι οι άλλοι: GET /models (OpenAI-compatible).
export async function listProviderModels(cfg) {
  const base = (cfg.baseUrl ?? '').replace(/\/$/, '');
  const ids = [];
  if (cfg.type === 'anthropic') {
    const headers = { 'x-api-key': cfg.apiKey, 'anthropic-version': '2023-06-01' };
    let afterId = null;
    for (let page = 0; page < 10; page++) {
      const query = `limit=1000${afterId ? `&after_id=${encodeURIComponent(afterId)}` : ''}`;
      const data = await getJson(`${base}/v1/models?${query}`, headers);
      ids.push(...(data.data ?? []).map((m) => m.id));
      if (!data.has_more || !data.last_id) break;
      afterId = data.last_id;
    }
  } else {
    const headers = cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {};
    const data = await getJson(`${base}/models`, headers);
    ids.push(...(data.data ?? []).map((m) => m.id));
  }
  return [...new Set(ids.filter((id) => typeof id === 'string' && id))].sort();
}

export async function getJson(url, headers, timeoutMs = 30_000) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  if (!res.ok) throw errorFrom(res, text, url);
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}
