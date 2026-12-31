// 가짜 LLM: 회사마다 다른 주고받는 모양을 흉내 낸다. 실제 회사의 주소로는 아무것도 보내지 않는다.
//   brain({ n, tools, last, final, body }) 가 { calls: [[이름, 조건]] } 또는 { text } 를 돌려준다. n 은 이 질문에서 몇 번째로 불렸는지
// 순서와 짝이 틀리면 400 으로 거절한다 (실제 서비스가 거절하는 것들).
const http = require('node:http');

module.exports = async function llm(kind, brain) {
  const got = [];
  let id = 0;
  const bad = (m) => Object.assign(new Error(m), { bad: true });
  const pair = (calls, outs) => { if (JSON.stringify([...calls].sort()) !== JSON.stringify([...outs].sort())) throw bad(`조회와 결과의 짝이 맞지 않는다: ${calls} / ${outs}`); };
  const S = {
    openai: {
      path: '/responses', auth: (h) => h.authorization === 'Bearer sk-test-key-0123456789',
      read(b) {
        if (b.store !== false) throw bad('store 를 끄지 않았다');
        pair(b.input.filter((x) => x.type === 'function_call').map((x) => x.call_id), b.input.filter((x) => x.type === 'function_call_output').map((x) => x.call_id));
        const calls = b.input.filter((x) => x.type === 'function_call').length, think = b.input.filter((x) => x.type === 'reasoning').length;
        if (calls && !think) throw bad('reasoning 이 빠졌다');
        return { n: think, tools: (b.tools || []).map((t) => t.name), final: b.tool_choice === 'none', last: b.input.filter((x) => x.type === 'function_call_output').slice(-1).map((x) => x.output)[0] || '' };
      },
      say: (r) => ({ status: 'completed', usage: { input_tokens: 100, output_tokens: 10 }, output: [{ type: 'reasoning', id: `rs_${++id}`, encrypted_content: 'x' }, ...(r.text ? [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: r.text }] }] : []), ...(r.calls || []).map(([name, a]) => ({ type: 'function_call', call_id: `c${++id}`, name, arguments: JSON.stringify(a) }))] }),
      list: ['/models', { data: [{ id: 'gpt-b' }, { id: 'gpt-a' }] }],
    },
    gemini: {
      path: '/models/m1:generateContent', auth: (h) => h['x-goog-api-key'] === 'sk-test-key-0123456789',
      read(b) {
        if (b.store !== false) throw bad('store 를 끄지 않았다');
        const P = b.contents.flatMap((c) => c.parts);
        pair(P.filter((p) => p.functionCall).map((p) => p.functionCall.id), P.filter((p) => p.functionResponse).map((p) => p.functionResponse.id));
        if (P.some((p) => p.functionCall && !p.thoughtSignature)) throw bad('thoughtSignature 가 빠졌다');
        b.contents.forEach((c, i) => { if (i && c.role === b.contents[i - 1].role) throw bad('같은 쪽이 두 번 이어 말했다'); });
        return { n: b.contents.filter((c) => c.parts.some((p) => p.functionCall)).length, tools: b.tools ? b.tools[0].functionDeclarations.map((t) => t.name) : [], final: !!b.toolConfig && b.toolConfig.functionCallingConfig.mode === 'NONE', last: (P.filter((p) => p.functionResponse).slice(-1)[0] || { functionResponse: { response: {} } }).functionResponse.response.result || '' };
      },
      say: (r) => ({ usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 6, thoughtsTokenCount: 4 }, candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [...(r.text ? [{ text: '생각', thought: true }, { text: r.text }] : []), ...(r.calls || []).map(([name, args]) => ({ functionCall: { id: `c${++id}`, name, args }, thoughtSignature: 'sig' }))] } }] }),
      list: ['/models', { models: [{ name: 'models/gem-1', supportedGenerationMethods: ['generateContent'] }, { name: 'models/embed', supportedGenerationMethods: ['embedContent'] }] }],
    },
    claude: {
      path: '/messages', auth: (h) => h['x-api-key'] === 'sk-test-key-0123456789' && h['anthropic-version'] === '2026-10-21',
      read(b) {
        for (const k of ['temperature', 'top_p', 'top_k', 'thinking']) if (k in b) throw bad(`${k} 를 보냈다`);
        const C = b.messages.map((m) => ({ role: m.role, c: Array.isArray(m.content) ? m.content : [] }));
        C.forEach((m, i) => { const u = m.c.filter((x) => x.type === 'tool_use').map((x) => x.id); if (u.length) { if (m.c[0].type !== 'thinking') throw bad('thinking 이 빠졌다'); pair(u, C[i + 1].c.filter((x) => x.type === 'tool_result').map((x) => x.tool_use_id)); } if (i && m.role === C[i - 1].role) throw bad('같은 쪽이 두 번 이어 말했다'); });
        const last = C.flatMap((m) => m.c).filter((x) => x.type === 'tool_result').slice(-1)[0];
        return { n: C.filter((m) => m.c.some((x) => x.type === 'tool_use')).length, tools: (b.tools || []).map((t) => t.name), final: !!b.tool_choice && b.tool_choice.type === 'none', last: last ? last.content : '' };
      },
      say: (r) => ({ stop_reason: r.calls ? 'tool_use' : 'end_turn', usage: { input_tokens: 40, cache_creation_input_tokens: 30, cache_read_input_tokens: 30, output_tokens: 10 }, content: [{ type: 'thinking', thinking: '', signature: 's' }, ...(r.text ? [{ type: 'text', text: r.text }] : []), ...(r.calls || []).map(([name, input]) => ({ type: 'tool_use', id: `c${++id}`, name, input }))] }),
      list: ['/models', { data: [{ id: 'cl-1' }] }],
    },
    ollama: {
      path: '/api/chat', auth: () => true,
      read(b) {
        if (b.stream !== true || !(b.options.num_ctx >= 8192) || !(b.options.temperature < 0.5)) throw bad('stream · num_ctx · temperature');
        const last = b.messages.filter((m) => m.role === 'tool').slice(-1)[0];
        if (last && !last.tool_name) throw bad('tool_name 이 없다');
        return { n: b.messages.filter((m) => m.tool_calls).length, tools: (b.tools || []).map((t) => t.function.name), final: !b.tools, last: last ? last.content : '' };
      },
      // 글자를 조금씩 나눠 보낸다
      say: (r) => ({ lines: [{ message: { role: 'assistant', content: '', thinking: '음' } }, ...(r.text ? [...`<think>음</think>${r.text}`].reduce((a, x, i) => { if (i % 5) a[a.length - 1] += x; else a.push(x); return a; }, []).map((content) => ({ message: { role: 'assistant', content } })) : []),
        ...(r.calls || []).map(([name, a]) => ({ message: { role: 'assistant', content: '', tool_calls: [{ function: { name, arguments: a } }] } })), ...(r.broken ? [] : [{ done: true, done_reason: 'stop', prompt_eval_count: 100, eval_count: 10, message: { role: 'assistant', content: '' } }])] }),
      list: ['/api/tags', { models: [{ name: 'qwen:27b' }] }],
    },
    compat: {
      path: '/chat/completions', auth: () => true,
      read(b) {
        pair(b.messages.flatMap((m) => (m.tool_calls || []).map((x) => x.id)), b.messages.filter((m) => m.role === 'tool').map((m) => m.tool_call_id));
        const last = b.messages.filter((m) => m.role === 'tool').slice(-1)[0];
        return { n: b.messages.filter((m) => m.tool_calls).length, tools: (b.tools || []).map((t) => t.function.name), final: !b.tools, last: last ? last.content : '' };
      },
      say: (r) => ({ usage: { prompt_tokens: 100, completion_tokens: 10 }, choices: [{ finish_reason: r.calls ? 'tool_calls' : 'stop', message: { role: 'assistant', content: r.text || null, ...(r.calls ? { tool_calls: r.calls.map(([name, a]) => ({ id: `c${++id}`, type: 'function', function: { name, arguments: JSON.stringify(a) } })) } : {}) } }] }),
      list: ['/models', { data: [{ id: 'local-1' }] }],
    },
  }[kind];
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', async () => {
      const out = (code, b, h) => { res.writeHead(code, { 'content-type': 'application/json', ...h }); res.end(JSON.stringify(b)); };
      if (!S.auth(req.headers)) return out(401, { error: { message: 'bad key' } });
      const p = req.url.split('?')[0];
      if (req.method === 'GET') return p === S.list[0] ? out(200, S.list[1]) : out(404, { error: { message: 'no' } });
      if (p !== S.path) return out(404, { error: { message: 'no such path ' + p } });
      try {
        const body = JSON.parse(raw); got.push(raw);
        const r = await brain({ ...S.read(body), body, raw });
        if (r.status) return out(r.status, { error: { message: r.error || 'x' } }, r.headers);
        const said = S.say(r);
        if (!said.lines) return out(200, said);
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        const all = Buffer.from(said.lines.map((l) => JSON.stringify(l) + '\n').join('')); // 글자 가운데서 끊어 보낸다
        for (let i = 0; i < all.length; i += 97) { res.write(all.subarray(i, i + 97)); if (r.slow) await new Promise((ok) => setTimeout(ok, r.slow)); }
        res.end();
      } catch (e) { out(e.bad ? 400 : 500, { error: { message: e.message } }); }
    });
  });
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  return { url: `http://127.0.0.1:${srv.address().port}`, got, set: (f) => { brain = f; }, stop: () => new Promise((ok) => { srv.closeAllConnections(); srv.close(ok); }) };
};
