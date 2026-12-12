// Shared incremental SSE decoder. Never treats EOF as successful completion.
globalThis.AgentSSE = {
  async read(body, onEvent) {
    if (!body) throw new Error('没有收到流式响应');
    const reader = body.getReader(), decoder = new TextDecoder();
    let buffer = '', completed = false;
    try {
      while (!completed) {
        const { value, done } = await reader.read();
        buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
        if (buffer.length > 2_000_000) throw new Error('流事件过大，请缩小查询范围');
        let boundary;
        while ((boundary = buffer.search(/\r?\n\r?\n/)) >= 0) {
          const block = buffer.slice(0, boundary), separator = buffer.slice(boundary).match(/^\r?\n\r?\n/)[0];
          buffer = buffer.slice(boundary + separator.length);
          const data = block.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
          if (!data) continue;
          const event = JSON.parse(data);
          if (event.type === 'error') throw new Error(event.message || '分析失败');
          await onEvent(event);
          if (event.type === 'done') { completed = true; break; }
        }
        if (done) break;
      }
      if (!completed) throw new Error('连接中断，分析尚未完成，请重试');
    } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  }
};
