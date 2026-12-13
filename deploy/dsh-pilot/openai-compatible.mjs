// Provider-neutral DSH messages <-> OpenAI Chat Completions. No fixed plans,
// keyword routing, external-provider fallback, or successful response fabrication.
export function completionEndpoint(base) {
  const url = new URL(base);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw Error('Invalid internal model URL');
  let pathname = url.pathname.replace(/\/+$/, '');
  if (!pathname.endsWith('/chat/completions')) pathname += pathname.endsWith('/v1') ? '/chat/completions' : '/v1/chat/completions';
  url.pathname = pathname;
  return url.toString();
}
const textOf = content => typeof content === 'string' ? content : (content ?? []).filter(b => b.type === 'text').map(b => b.text).join('\n');
export function projectMessages(options) {
  const messages = [];
  if (options.system) messages.push({ role: 'system', content: options.system });
  for (const message of options.messages) {
    const blocks = Array.isArray(message.content) ? message.content : [];
    if (blocks.some(b => ['image', 'file'].includes(b.type))) throw Error('DSH pilot accepts text only');
    const text = textOf(message.content);
    if (message.role === 'tool') {
      if (!message.toolCallId) throw Error('Missing tool call identity');
      messages.push({ role: 'tool', tool_call_id: message.toolCallId, content: text || (message.isError ? 'Tool failed' : '') });
    } else if (message.role === 'assistant') {
      const calls = blocks.filter(b => b.type === 'tool-call');
      if (text || calls.length) messages.push({ role: 'assistant', content: text || null, ...(calls.length ? { tool_calls: calls.map(b => ({ id: b.id, type: 'function', function: { name: b.name, arguments: b.arguments } })) } : {}) });
    } else {
      // Developer events include Skill catalogs/instructions. Keep their ordered
      // text; tool-schema updates are represented by this request's tools field.
      if (text) messages.push({ role: message.role === 'developer' ? 'system' : message.role, content: text });
    }
  }
  return messages;
}
async function* sseData(response, signal) {
  if (!response.body) throw Error('Internal model returned no stream');
  const reader = response.body.getReader(), decoder = new TextDecoder();
  let buffer = '', event = [], total = 0;
  function take(line) {
    if (line.startsWith('data:')) event.push(line.slice(5).replace(/^ /, ''));
    if (!line && event.length) { const data = event.join('\n'); event = []; return data; }
  }
  try {
    while (true) {
      signal.throwIfAborted(); const { value, done } = await reader.read();
      buffer += decoder.decode(value, { stream: !done }); total += value?.byteLength ?? 0;
      if (total > 4_000_000 || buffer.length > 200_000) throw Error('Internal model response exceeds pilot budget');
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) { const line = buffer.slice(0, end).replace(/\r$/, ''); buffer = buffer.slice(end + 1); const data = take(line); if (data !== undefined) yield data; }
      if (done) { if (buffer) take(buffer.replace(/\r$/, '')); const data = take(''); if (data !== undefined) yield data; break; }
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}
function checkedCall(call, names, ids) {
  if (typeof call.id !== 'string' || !call.id || call.id.length > 200 || ids.has(call.id)) throw Error('Invalid or duplicate model tool-call identity');
  ids.add(call.id);
  if (!names.has(call.name)) throw Error('Model selected an unauthorized tool');
  if (typeof call.arguments !== 'string' || call.arguments.length > 64000) throw Error('Invalid model tool arguments');
  let args; try { args = JSON.parse(call.arguments); } catch { throw Error('Model returned malformed tool arguments'); }
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw Error('Model tool arguments must be an object');
  return { type: 'tool-call', id: call.id, name: call.name, arguments: call.arguments };
}
function* settledCalls(calls, names, finish) {
  if (!['stop', 'tool_calls'].includes(finish)) throw Error('Internal model did not complete: ' + String(finish));
  if (finish === 'tool_calls' && !calls.length) throw Error('Model finished tool_calls without calls');
  const ids = new Set();
  for (let n = 0; n < calls.length; n++) {
    const block = checkedCall(calls[n], names, ids), index = n + 1;
    yield { type: 'block-start', index, blockType: 'tool-call' };
    yield { type: 'tool-call-delta', index, id: block.id, name: block.name, argumentsDelta: block.arguments };
    yield { type: 'block-end', index, block };
  }
}
export async function* openAIStream(options, config) {
  const signal = AbortSignal.any([...(options.signal ? [options.signal] : []), AbortSignal.timeout(config.timeoutMs)]);
  const names = new Set((options.tools ?? []).map(t => t.name));
  const payload = { model: config.model, messages: projectMessages(options), stream: true, temperature: 0.1, max_tokens: options.maxTokens ?? 4096,
    ...(names.size ? { tools: options.tools.map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } })), tool_choice: 'auto' } : {}) };
  let response;
  try {
    response = await fetch(completionEndpoint(config.baseUrl), { method: 'POST', redirect: 'error', signal,
      headers: { 'Content-Type': 'application/json', ...(config.apiKey ? { Authorization: 'Bearer ' + config.apiKey } : {}) }, body: JSON.stringify(payload) });
  } catch { throw Error(signal.aborted ? 'Internal model request cancelled or timed out' : 'Internal model connection failed'); }
  // Never include raw server error bodies, URLs, credentials or prompt data in errors.
  if (!response.ok) { await response.body?.cancel(); throw Error('Internal model HTTP ' + response.status); }
  let text = '', finish, started = false, count = 0;
  const calls = new Map();
  const contentType = response.headers.get('content-type') ?? '';
  if (contentType.includes('text/event-stream')) {
    for await (const data of sseData(response, signal)) {
      if (data === '[DONE]') break;
      let event; try { event = JSON.parse(data); } catch { throw Error('Malformed internal model SSE'); }
      if (event.error) throw Error('Internal model stream failed');
      const choice = event.choices?.find(c => c.index === 0 || c.index === undefined);
      if (!choice) continue; count++;
      const delta = choice.delta ?? {};
      if (typeof delta.content === 'string' && delta.content) {
        if (finish !== undefined) throw Error('Internal model data after finish');
        if (!started) { started = true; yield { type: 'block-start', index: 0, blockType: 'text' }; }
        text += delta.content; if (text.length > 100000) throw Error('Internal model text budget exceeded');
        yield { type: 'text-delta', index: 0, text: delta.content };
      }
      // Reasoning deltas are intentionally neither displayed nor used as tool arguments.
      for (const part of delta.tool_calls ?? []) {
        if (!Number.isSafeInteger(part.index) || part.index < 0 || part.index >= 8 || finish !== undefined) throw Error('Invalid tool-call stream index');
        const call = calls.get(part.index) ?? { id: '', name: '', arguments: '' };
        if (part.id !== undefined) { if (call.id && call.id !== part.id) throw Error('Conflicting tool-call identity'); call.id = part.id; }
        if (part.function?.name !== undefined) call.name += part.function.name;
        if (part.function?.arguments !== undefined) call.arguments += part.function.arguments;
        if (call.arguments.length > 64000) throw Error('Model tool arguments exceed budget');
        calls.set(part.index, call);
      }
      if (choice.finish_reason !== null && choice.finish_reason !== undefined) finish = choice.finish_reason;
    }
    if (!count || finish === undefined) throw Error('Internal model stream truncated before finish');
  } else if (contentType.includes('application/json')) {
    const raw = await response.text(); if (raw.length > 1_000_000) throw Error('Internal model response exceeds budget');
    let body; try { body = JSON.parse(raw); } catch { throw Error('Malformed internal model JSON'); }
    const choice = body.choices?.[0]; if (!choice?.message) throw Error('Internal model returned no assistant message');
    text = choice.message.content ?? ''; if (typeof text !== 'string') throw Error('Unsupported model content');
    if (text) { started = true; yield { type: 'block-start', index: 0, blockType: 'text' }; yield { type: 'text-delta', index: 0, text }; }
    for (const [index, part] of (choice.message.tool_calls ?? []).entries()) calls.set(index, { id: part.id, name: part.function?.name, arguments: part.function?.arguments });
    finish = choice.finish_reason;
  } else { await response.body?.cancel(); throw Error('Unsupported internal model content type'); }
  if (started) yield { type: 'block-end', index: 0, block: { type: 'text', text } };
  yield* settledCalls([...calls.entries()].sort((a,b) => a[0]-b[0]).map(([,v]) => v), names, finish);
  if (!text.trim() && !calls.size) throw Error('Internal model returned empty output');
  yield { type: 'finish', reason: { kind: calls.size ? 'tool-calls' : 'stop' } };
}
