// Ψεύτικος OpenRouter για τα tests: chat (με και χωρίς streaming, με εργαλεία), /images, /videos, /audio/speech,
// /audio/transcriptions. Κάθε κλήση chat παίρνει την επόμενη απάντηση από τη λίστα `script`.
import http from 'node:http';

export const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

export async function startMock({ script = [], videoPolls = 1 } = {}) {
  const calls = [];
  const queue = [...script];
  let polls = 0;
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? (() => { try { return JSON.parse(raw); } catch { return raw; } })() : null;
    const url = new URL(req.url, 'http://x');
    calls.push({ method: req.method, path: url.pathname, body, headers: req.headers });
    const json = (code, data) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    if (req.headers.authorization !== 'Bearer sk-or-v1-testkey000000000000') return json(401, { error: { message: 'bad key' } });

    if (url.pathname === '/api/v1/chat/completions') {
      if (body.modalities?.includes('audio')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const pcm = Buffer.alloc(4800).toString('base64');
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { audio: { data: pcm, transcript: 'γεια' } } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {} , finish_reason: 'stop'}], usage: { cost: 0.002 } })}\n\n`);
        return res.end('data: [DONE]\n\n');
      }
      const next = queue.shift() ?? { text: 'τέλος' };
      if (!body.stream) {
        return json(200, {
          choices: [{ message: { content: next.text ?? '', tool_calls: (next.tools ?? []).map((t, i) => ({ id: `c${i}`, type: 'function', function: { name: t.name, arguments: JSON.stringify(t.input) } })) }, finish_reason: next.tools ? 'tool_calls' : 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.001 },
        });
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': OPENROUTER PROCESSING\n\n');
      for (const piece of (next.text ?? '').match(/.{1,4}/gsu) ?? []) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`);
      }
      (next.tools ?? []).forEach((t, i) => {
        const args = JSON.stringify(t.input);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: i, id: `call${i}`, function: { name: t.name, arguments: args.slice(0, 5) } }] } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: i, function: { arguments: args.slice(5) } }] } }] })}\n\n`);
      });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: next.tools ? 'tool_calls' : 'stop' }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 7, cost: 0.0005 } })}\n\n`);
      return res.end('data: [DONE]\n\n');
    }
    if (url.pathname === '/api/v1/images') {
      if (body.model === 'old/chat-only-image') return json(404, { error: { message: 'not found' } });
      return json(200, { data: Array.from({ length: body.n ?? 1 }, () => ({ b64_json: PNG_1PX.toString('base64'), media_type: 'image/png' })), usage: { cost: 0.04 } });
    }
    if (url.pathname === '/api/v1/videos' && req.method === 'POST') {
      const port = server.address().port;
      return json(202, { id: 'vid1', polling_url: `http://127.0.0.1:${port}/api/v1/videos/vid1`, status: 'pending' });
    }
    if (url.pathname === '/api/v1/videos/vid1') {
      polls++;
      const port = server.address().port;
      if (polls < videoPolls) return json(200, { id: 'vid1', status: 'in_progress' });
      return json(200, { id: 'vid1', status: 'completed', unsigned_urls: [`http://127.0.0.1:${port}/api/v1/videos/vid1/content?index=0`], usage: { cost: 0.25 } });
    }
    if (url.pathname === '/api/v1/videos/vid1/content') {
      res.writeHead(200, { 'content-type': 'video/mp4' });
      return res.end(Buffer.from('fake-mp4-bytes'));
    }
    if (url.pathname === '/api/v1/audio/speech') {
      res.writeHead(200, { 'content-type': 'audio/mpeg' });
      return res.end(Buffer.from('ID3fake-mp3'));
    }
    if (url.pathname === '/api/v1/audio/transcriptions') {
      return json(200, { text: `μεταγραφή ${body.input_audio.format}`, usage: { cost: 0.001 } });
    }
    json(404, { error: { message: `no route ${url.pathname}` } });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  return { server, base, calls, close: () => new Promise((r) => server.close(r)) };
}

export const TEST_KEY = 'sk-or-v1-testkey000000000000';
