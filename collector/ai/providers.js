// LLM 과 이야기하는 방법. 회사마다 다른 주고받는 모양을 여기서 하나로 맞춘다.
//   openai  Responses API          gemini  generateContent          claude  Messages API
//   local   Ollama 의 /api/chat, 또는 OpenAI 와 같은 모양(/chat/completions)을 받는 실행 프로그램 (vLLM · LM Studio · llama.cpp)
//
// create(conf).session({ system, tools, history, user }) 는 질문 하나를 맡는다.
//   next({ results, final, signal, on }) → { text, calls: [{ id, name, args, bad }], use: { in, out }, cut }
// on(하는 일) 은 모델이 생각하는지(think) 답을 쓰는지(write) 알려 준다. 조금씩 보내 주는 Ollama 에서만 부른다.
// tools 를 비우면 조회 없이 글만 받는다.
// 받은 답은 고치지 않고 그대로 이어 붙여 되돌려 보낸다. 모델의 생각이 담긴 칸을 빼거나 바꾸면 거절하는 곳이 있다.
// 모델 이름은 여기에 적지 않는다. 고를 목록도 list() 로 그 회사에 물어본다.
const http = require('node:http');
const https = require('node:https');
const { StringDecoder } = require('node:string_decoder');

const CLOUD = {
  openai: { title: 'GPT (OpenAI)', url: 'https://api.openai.com/v1' },
  gemini: { title: '제미나이 (Google)', url: 'https://generativelanguage.googleapis.com/v1beta' },
  claude: { title: '클로드 (Anthropic)', url: 'https://api.anthropic.com/v1' },
};
const LOCAL = { ollama: 'http://127.0.0.1:11434', openai: '' };
const CLAUDE_VERSION = '2026-10-21';
const MAX_BODY = 10 * 1024 * 1024;
const COOL = 0.2; // 로컬 모델의 temperature. 기본값(대개 1)이면 답에 다른 나라 말이 섞이고 숫자를 틀리기 쉽다. 클라우드의 새 모델은 이 값을 받지 않아 보내지 않는다
const LAST = '조회는 여기까지입니다. 더 조회하지 말고, 지금까지 확인한 것만으로 답을 정리해 주세요. 확인하지 못한 것은 확인하지 못했다고 적어 주세요.';

class AiError extends Error {
  constructor(message, detail = '', status = 0) { super(message); this.detail = String(detail).slice(0, 400); this.status = status; }
}
const wait = (ms, signal) => new Promise((ok, no) => {
  const stop = () => { clearTimeout(t); no(new AiError('멈췄습니다')); };
  const t = setTimeout(() => { if (signal) signal.removeEventListener('abort', stop); ok(); }, ms);
  if (signal) signal.addEventListener('abort', stop, { once: true });
});

// 한 번 보낸다. 다른 주소로 넘기는 답(3xx)은 따라가지 않는다: 키가 엉뚱한 곳으로 가지 않게.
function once(method, url, headers, body, { signal, timeout, line }) {
  return new Promise((ok, no) => {
    if (signal && signal.aborted) return no(new AiError('멈췄습니다'));
    const u = new URL(url), data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = (u.protocol === 'https:' ? https : http).request(u, { method, headers: { accept: 'application/json', ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}), ...headers } }, (res) => {
      const parts = [], dec = new StringDecoder('utf8'); let n = 0, rest = '';
      res.on('data', (d) => { n += d.length; if (n > MAX_BODY) req.destroy(new AiError('LLM 의 답이 너무 큽니다')); else parts.push(d); if (line && res.statusCode === 200) { const l = (rest + dec.write(d)).split('\n'); rest = l.pop(); l.forEach(line); } });
      res.on('end', () => { end(); ok({ status: res.statusCode, headers: res.headers, text: Buffer.concat(parts).toString('utf8') }); });
      res.on('error', fail);
    });
    const end = () => { clearTimeout(t); if (signal) signal.removeEventListener('abort', stop); };
    const fail = (e) => { end(); no(e); };
    const stop = () => req.destroy(new AiError('멈췄습니다'));
    const t = setTimeout(() => req.destroy(new AiError(`LLM 이 ${timeout < 60000 ? `${Math.round(timeout / 1000)}초` : `${Math.round(timeout / 60000)}분`} 안에 답을 마치지 못했습니다. 더 작은 모델로 바꾸거나 질문을 좁혀 보세요`)), timeout);
    if (signal) signal.addEventListener('abort', stop, { once: true });
    req.on('error', fail);
    req.end(data || undefined);
  });
}

const SAY = {
  401: 'API 키가 맞지 않습니다', 403: '이 API 키로는 쓸 수 없습니다', 404: '모델 이름이나 주소가 맞지 않습니다', 413: '보낸 내용이 너무 깁니다', 429: 'LLM 의 사용 한도에 닿았습니다. 잠시 뒤에 다시 시도하세요',
};
const TRY = new Set([408, 429, 500, 502, 503, 504, 529]);
const NET = { ECONNREFUSED: '실행 중이 아니거나 포트가 다릅니다', ENOTFOUND: '주소를 찾을 수 없습니다', EAI_AGAIN: '주소를 찾을 수 없습니다', ETIMEDOUT: '연결되지 않습니다', EHOSTUNREACH: '연결되지 않습니다', ENETUNREACH: '연결되지 않습니다' };

// 잠깐의 오류(한도 · 서버 오류 · 끊김)는 두 번까지 다시 보낸다
async function call(method, url, headers, body, opt) {
  for (let i = 0; ; i++) {
    let r;
    try { r = await once(method, url, headers, body, opt); } catch (e) {
      if (e instanceof AiError) throw e;
      if (e.code === 'ECONNRESET' && i < 2) { await wait(1000 * (i + 1), opt.signal); continue; }
      throw new AiError(`LLM 에 연결하지 못했습니다${NET[e.code] ? `: ${NET[e.code]}` : ''}`, e.message);
    }
    if (r.status >= 200 && r.status < 300) {
      try { return (opt.read || JSON.parse)(r.text); } catch (e) { if (e instanceof AiError) throw e; throw new AiError('LLM 의 답을 읽지 못했습니다. 주소가 맞는지 확인하세요', r.text); }
    }
    const after = Number(r.headers['retry-after']);
    if (TRY.has(r.status) && i < 2 && !(after > 20)) { await wait(after > 0 ? after * 1000 : 1500 * 2 ** i, opt.signal); continue; }
    let why = r.text;
    try { const j = JSON.parse(r.text), e = (Array.isArray(j) ? j[0] : j).error; why = (e && e.message) || (typeof e === 'string' ? e : r.text); } catch { /* JSON 이 아니면 그대로 */ }
    throw new AiError(SAY[r.status] || (r.status >= 500 ? 'LLM 쪽에 문제가 있습니다. 잠시 뒤에 다시 시도하세요' : `LLM 이 요청을 받지 않았습니다 (${r.status})`), why, r.status);
  }
}

const num = (v) => (Number.isFinite(v) ? v : 0);
const argsOf = (v) => { if (v && typeof v === 'object') return { args: v }; try { const o = JSON.parse(v || '{}'); return o && typeof o === 'object' ? { args: o } : { args: {}, bad: true }; } catch { return { args: {}, bad: true }; } };
const refused = () => new AiError('모델이 이 질문에 답하기를 거절했습니다. 질문을 바꾸거나 다른 모델을 골라 보세요');
// Ollama 가 조금씩 보낸 줄들을 답 하나로 모은다
function gather(text) {
  const m = { role: 'assistant', content: '' }; let end = null;
  for (const l of text.split('\n')) {
    if (!l.trim()) continue;
    const j = JSON.parse(l), x = j.message || {};
    if (j.error) throw new AiError('LLM 이 답을 만들다 멈췄습니다', j.error);
    m.content += x.content || '';
    if (x.thinking) m.thinking = (m.thinking || '') + x.thinking;
    if (x.tool_calls) m.tool_calls = [...(m.tool_calls || []), ...x.tool_calls];
    if (j.done) end = j;
  }
  if (!end) throw new AiError('LLM 의 답이 중간에 끊겼습니다. 다시 물어봐 주세요');
  return { ...end, message: m };
}
const turns = (history, make) => history.flatMap((h) => [make('user', h.q), make('assistant', h.a)]);

function create(conf) {
  const local = conf.provider === 'local', kind = local ? conf.kind : conf.provider;
  const base = conf.url || (local ? LOCAL[conf.kind] : CLOUD[conf.provider].url);
  const opt = (signal) => ({ signal, timeout: local ? 600000 : 180000 });
  const bearer = conf.key ? { authorization: `Bearer ${conf.key}` } : {};
  const google = { 'x-goog-api-key': conf.key || '' }, claude = { 'x-api-key': conf.key || '', 'anthropic-version': CLAUDE_VERSION };

  const make = {
    openai({ system, tools, history, user }) {
      const input = [...turns(history, (role, content) => ({ role, content })), { role: 'user', content: user }];
      return async ({ results, final, signal }) => {
        for (const r of results || []) input.push({ type: 'function_call_output', call_id: r.id, output: r.text });
        if (final) input.push({ role: 'user', content: LAST });
        const j = await call('POST', `${base}/responses`, bearer, {
          model: conf.model, instructions: system, input, store: false, include: ['reasoning.encrypted_content'], max_output_tokens: 32000,
          ...(tools.length ? { tools: tools.map((t) => ({ type: 'function', name: t.name, description: t.description, parameters: t.parameters, strict: false })), tool_choice: final ? 'none' : 'auto' } : {}),
        }, opt(signal));
        const out = Array.isArray(j.output) ? j.output : [];
        input.push(...out);
        const parts = out.filter((x) => x.type === 'message').flatMap((x) => x.content || []);
        const text = parts.filter((x) => x.type === 'output_text').map((x) => x.text).join('');
        if (j.status === 'failed') throw new AiError('LLM 이 답을 만들지 못했습니다', j.error && j.error.message);
        if (!text && parts.some((x) => x.type === 'refusal')) throw refused();
        const cut = j.status === 'incomplete';
        return { text, cut, calls: cut ? [] : out.filter((x) => x.type === 'function_call').map((x) => ({ id: x.call_id, name: x.name, ...argsOf(x.arguments) })), use: { in: num(j.usage && j.usage.input_tokens), out: num(j.usage && j.usage.output_tokens) } };
      };
    },

    gemini({ system, tools, history, user }) {
      const contents = [...turns(history, (role, t) => ({ role: role === 'user' ? 'user' : 'model', parts: [{ text: t }] })), { role: 'user', parts: [{ text: user }] }];
      return async ({ results, final, signal }) => {
        if (results) contents.push({ role: 'user', parts: [...results.map((r) => ({ functionResponse: { ...(r.id ? { id: r.id } : {}), name: r.name, response: { result: r.text } } })), ...(final ? [{ text: LAST }] : [])] });
        const j = await call('POST', `${base}/models/${encodeURIComponent(conf.model.replace(/^models\//, ''))}:generateContent`, google, {
          systemInstruction: { parts: [{ text: system }] }, contents, store: false, generationConfig: { maxOutputTokens: 32000 },
          ...(tools.length ? { tools: [{ functionDeclarations: tools.map((t) => ({ name: t.name, description: t.description, ...(Object.keys(t.parameters.properties).length ? { parameters: t.parameters } : {}) })) }], toolConfig: { functionCallingConfig: { mode: final ? 'NONE' : 'AUTO' } } } : {}),
        }, opt(signal));
        const c = (j.candidates || [])[0], parts = (c && c.content && c.content.parts) || [], u = j.usageMetadata || {};
        if (!c && j.promptFeedback && j.promptFeedback.blockReason) throw refused();
        if (parts.length) contents.push(c.content);
        const text = parts.filter((p) => typeof p.text === 'string' && !p.thought).map((p) => p.text).join('');
        const calls = parts.filter((p) => p.functionCall).map((p) => ({ id: p.functionCall.id, name: p.functionCall.name, args: p.functionCall.args || {} }));
        if (!text && !calls.length && c && /SAFETY|PROHIBITED|BLOCKLIST|SPII|RECITATION/.test(c.finishReason || '')) throw refused();
        return { text, calls, cut: !!c && c.finishReason === 'MAX_TOKENS', use: { in: num(u.promptTokenCount) + num(u.toolUsePromptTokenCount), out: num(u.candidatesTokenCount) + num(u.thoughtsTokenCount) } };
      };
    },

    claude({ system, tools, history, user }) {
      const messages = [...turns(history, (role, content) => ({ role, content })), { role: 'user', content: user }];
      return async ({ results, final, signal }) => {
        // 조회한 결과는 모두 한 번에 돌려준다
        if (results) messages.push({ role: 'user', content: [...results.map((r) => ({ type: 'tool_result', tool_use_id: r.id, content: r.text, ...(r.bad ? { is_error: true } : {}) })), ...(final ? [{ type: 'text', text: LAST }] : [])] });
        const j = await call('POST', `${base}/messages`, claude, {
          model: conf.model, max_tokens: 16000, system, messages, cache_control: { type: 'ephemeral' },
          ...(tools.length ? { tools: tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters })), tool_choice: { type: final ? 'none' : 'auto' } } : {}),
        }, opt(signal));
        const content = Array.isArray(j.content) ? j.content : [], u = j.usage || {};
        if (j.stop_reason === 'refusal') throw refused();
        if (j.stop_reason === 'schema_enforcement_failed') throw new AiError('모델이 답의 모양을 맞추지 못했습니다. 다시 물어봐 주세요');
        if (content.length) messages.push({ role: 'assistant', content });
        return {
          text: content.filter((x) => x.type === 'text').map((x) => x.text).join(''), cut: /^(max_tokens|model_context_window_exceeded)$/.test(j.stop_reason),
          calls: j.stop_reason === 'tool_use' ? content.filter((x) => x.type === 'tool_use').map((x) => ({ id: x.id, name: x.name, args: x.input && typeof x.input === 'object' ? x.input : {} })) : [],
          use: { in: num(u.input_tokens) + num(u.cache_creation_input_tokens) + num(u.cache_read_input_tokens), out: num(u.output_tokens) },
        };
      };
    },

    // Ollama 는 정한 길이(num_ctx)를 넘은 앞부분을 말없이 버리므로, 길이를 늘 함께 보낸다
    ollama({ system, tools, history, user, quick }) {
      const messages = [{ role: 'system', content: system }, ...turns(history, (role, content) => ({ role, content })), { role: 'user', content: user }];
      return async ({ results, final, signal, on }) => {
        for (const r of results || []) messages.push({ role: 'tool', tool_name: r.name, content: r.text });
        if (final) messages.push({ role: 'user', content: LAST });
        let doing = '';
        const line = (l) => { if (!on) return; const w = /"thinking":"[^"]/.test(l) ? 'think' : /"content":"[^"]/.test(l) ? 'write' : doing; if (w !== doing) { doing = w; on(w); } };
        const think = quick ? 'off' : conf.think;
        const j = await call('POST', `${base}/api/chat`, bearer, {
          model: conf.model, messages, stream: true, options: { num_ctx: conf.ctx, temperature: COOL }, ...(think ? { think: think === 'off' ? false : think } : {}), ...(final || !tools.length ? {} : { tools: tools.map((t) => ({ type: 'function', function: t })) }),
        }, { ...opt(signal), line, read: gather });
        const m = j.message || {};
        messages.push({ ...m, role: 'assistant', content: m.content || '' });
        return { text: m.content || '', cut: j.done_reason === 'length', calls: (m.tool_calls || []).map((x) => ({ id: x.id, name: x.function && x.function.name, ...argsOf(x.function && x.function.arguments) })), use: { in: num(j.prompt_eval_count), out: num(j.eval_count) } };
      };
    },

    compat({ system, tools, history, user }) {
      const messages = [{ role: 'system', content: system }, ...turns(history, (role, content) => ({ role, content })), { role: 'user', content: user }];
      return async ({ results, final, signal }) => {
        for (const r of results || []) messages.push({ role: 'tool', tool_call_id: r.id, content: r.text });
        if (final) messages.push({ role: 'user', content: LAST });
        const j = await call('POST', `${base}/chat/completions`, bearer, { model: conf.model, messages, stream: false, temperature: COOL, ...(final || !tools.length ? {} : { tools: tools.map((t) => ({ type: 'function', function: t })) }) }, opt(signal));
        const c = (j.choices || [])[0] || {}, m = c.message || {}, u = j.usage || {}, cut = c.finish_reason === 'length';
        messages.push({ ...m, role: 'assistant', content: m.content || '' });
        return { text: m.content || '', cut, calls: cut ? [] : (m.tool_calls || []).map((x) => ({ id: x.id, name: x.function && x.function.name, ...argsOf(x.function && x.function.arguments) })), use: { in: num(u.prompt_tokens), out: num(u.completion_tokens) } };
      };
    },
  };

  // 고를 수 있는 모델: 그 회사(또는 실행 프로그램)가 알려 주는 것
  async function list(signal) {
    const o = { signal, timeout: 20000 };
    if (local && kind === 'ollama') return ((await call('GET', `${base}/api/tags`, bearer, undefined, o)).models || []).map((m) => m.name);
    if (kind === 'gemini') return ((await call('GET', `${base}/models?pageSize=1000`, google, undefined, o)).models || []).filter((m) => (m.supportedGenerationMethods || []).includes('generateContent')).map((m) => String(m.name).replace(/^models\//, ''));
    if (kind === 'claude') return ((await call('GET', `${base}/models?limit=1000`, claude, undefined, o)).data || []).map((m) => m.id);
    return ((await call('GET', `${base}/models`, bearer, undefined, o)).data || []).map((m) => m.id);
  }

  return { list, session: (o) => ({ next: make[local && kind === 'openai' ? 'compat' : kind](o) }) };
}

module.exports = { CLOUD, LOCAL, AiError, create };
