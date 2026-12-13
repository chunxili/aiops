// Ordinary chat and module pages share backend snapshots and approval plans.
(() => {
  const oldRender = render;
  let abort;
  async function api(path, body) {
    const response = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: abort?.signal });
    const data = await response.json();
    if (!response.ok) throw new Error(data.detail || '请求失败');
    return data;
  }
  function card(message) {
    const data = message.platform, host = document.createElement('div');
    host.className = 'answer';
    host.innerHTML = '<div class="agent-label">' + (data.runtime?.engine === 'dsh' ? '◈ DSH · 内部模型 · AWS 假数据' : '◈ 统一 Agent · 模拟数据') + (data.streaming ? ' · 正在分析' : data.incomplete ? ' · 未完成' : '') + '</div>';
    const context = data.context || data.trace?.find(event => event.type === 'context')?.context;
    if (context) {
      const scope = document.createElement('div'); scope.className = 'trace';
      scope.textContent = '沿用上下文：' + [context.accounts?.join(' / '), context.cluster, context.workload, context.pod, context.namespace, context.service, context.comparePrevious ? '本月 ↔ 上月' : context.topics?.includes('logs') ? '最近 ' + context.logMinutes + ' 分钟' : context.topics?.includes('cost') ? context.period === 'previous' ? '上月' : '本月' : '当前快照'].filter(Boolean).join(' · ');
      host.append(scope);
    }
    if (data.trace?.length) {
      const account = data.trace.find(event => event.type === 'account');
      if (account?.accounts?.length) {
        const scope = document.createElement('div'); scope.className = 'trace'; scope.textContent = '查询账号：' + account.accounts.join(' / '); host.append(scope);
      }
      const timeline = document.createElement('details'); timeline.open = Boolean(data.streaming || data.incomplete); timeline.className = 'agent-process';
      const completedQueries = data.trace.filter(event => event.type === 'tool_result' || (event.type === 'investigation' && event.step?.startsWith('query_') && event.status === 'completed')).length;
      timeline.innerHTML = '<summary>账号识别 · 工具调用 · 联动分析过程（' + completedQueries + ' 次查询完成）</summary>';
      const list = document.createElement('ol');
      for (const event of data.trace) {
        if (['tool_start', 'tool_result'].includes(event.type)) continue;
        const item = document.createElement('li');
        const source = { message: '用户问题', picker: '手动范围', conversation: '会话上下文' }[event.source];
        item.textContent = [event.time ? new Date(event.time).toLocaleTimeString('zh-CN', { hour12: false }) : '', event.label || event.type, event.accounts?.join(' / '), source, event.tool, event.account, event.count === undefined ? '' : event.count + ' 条', event.tools?.join('、')].filter(Boolean).join(' · ');
        list.append(item);
      }
      timeline.append(list);
      const tools = new Map();
      for (const event of data.trace.filter(event => ['tool_start', 'tool_result'].includes(event.type))) tools.set(event.tool + ':' + event.account, event);
      for (const event of data.trace.filter(event => event.type === 'investigation' && event.step?.startsWith('query_'))) tools.set(event.step + ':' + event.account, { ...event, tool:event.step, type:event.status === 'completed' ? 'tool_result' : 'tool_start' });
      if (tools.size) {
        const table = document.createElement('div'); table.className = 'table';
        table.innerHTML = '<table><thead><tr><th>账号</th><th>工具</th><th>状态</th><th>记录数</th></tr></thead><tbody>' + [...tools.values()].map(event => '<tr><td>' + esc(event.account) + '</td><td>' + esc(event.tool) + '</td><td>' + (event.type === 'tool_result' ? '✓ 已完成' : data.incomplete ? '未完成' : '正在查询…') + '</td><td>' + esc(event.count ?? '—') + '</td></tr>').join('') + '</tbody></table>';
        timeline.append(table);
      }
      host.append(timeline);
    }
    const answer = document.createElement('p'); answer.className = 'stream-answer'; answer.style.whiteSpace = 'pre-wrap'; answer.textContent = data.answer || (data.streaming ? '等待工具证据与分析结论…' : ''); host.append(answer);
    for (const investigation of data.investigations || []) {
      const section = document.createElement('details'); section.className = 'agent-process';
      section.innerHTML = '<summary>' + esc(investigation.account) + ' · 证据 RCA / 调查 ' + esc(investigation.rounds) + ' 轮 · ' + esc(investigation.knowledgeVersion) + '</summary>';
      const report = investigation.report;
      if (report) {
        const facts = document.createElement('pre'); facts.style.whiteSpace = 'pre-wrap'; facts.textContent = report.facts.map(f => `[${f.id}] ${f.scope} · ${f.observation}`).join('\n'); section.append(facts);
        const limitations = document.createElement('p'); limitations.textContent = '缺失证据：' + report.missingEvidence.join('；'); section.append(limitations);
      }
      const meta = document.createElement('p'); meta.textContent = `模型 ${investigation.model} · 停止原因 ${investigation.stopReason} · 解读校验 ${investigation.modelSummaryStatus}`; section.append(meta); host.append(section);
    }
    if (!data.streaming && !data.incomplete && message.id?.endsWith(':assistant')) {
      const feedback = document.createElement('div'), reason = document.createElement('select'); reason.setAttribute('aria-label','回复反馈原因');
      for (const [value,label] of [['helpful','有帮助'],['inaccurate','结论不准确'],['incomplete','信息不完整'],['wrong_scope','账号资源错误'],['wrong_tools','工具选择错误'],['slow','耗时过长']]) { const option = document.createElement('option'); option.value = value; option.textContent = label; reason.append(option); }
      const submit = document.createElement('button'); submit.textContent = data.feedback ? '更新反馈' : '提交回复反馈';
      submit.onclick = async () => { submit.disabled = true; try { const response = await fetch('/api/agent/workspace/conversations/' + encodeURIComponent(current.id) + '/feedback', { method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({requestId:message.id.slice(0,-10),value:reason.value==='helpful'?'helpful':'unhelpful',reason:reason.value}) }); if (!response.ok) throw new Error('反馈保存失败'); submit.textContent = '反馈已保存'; } catch(error) { submit.textContent = error.message; } finally { submit.disabled = false; } };
      feedback.append(reason,submit); host.append(feedback);
    }
    if (!data.streaming && data.clarification_choices?.length) {
      const choices = document.createElement('div'); choices.className = 'follow';
      for (const text of data.clarification_choices) choices.append(button(text, () => { if (busy) return; $('input').value = text; send(); }));
      host.append(choices);
    }
    for (const call of data.tool_calls || []) {
      const rows = (call.result.data.snapshots || []).flatMap(snapshot => snapshot.items.map(item => ({ account: snapshot.queryAccount, ...item })));
      if (rows.length) {
        const order = ['account','id','name','region','status','cluster','namespace','pod','workload','service','current','previous','delta','changePercent','amount','currency','timestamp','level','message'];
        const columns = Object.keys(rows[0]).filter(key => !Array.isArray(rows[0][key]) && typeof rows[0][key] !== 'object').sort((a,b) => (order.indexOf(a) + 1 || 999) - (order.indexOf(b) + 1 || 999)).slice(0, 9);
        const table = document.createElement('div'); table.className = 'table';
        table.innerHTML = '<strong>' + esc(call.result.summary) + '</strong><table><thead><tr>' + columns.map(key => '<th>' + esc(key) + '</th>').join('') + '</tr></thead><tbody>' + rows.map(row => '<tr>' + columns.map(key => '<td>' + esc(row[key] ?? '—') + '</td>').join('') + '</tr>').join('') + '</tbody></table>';
        host.append(table);
      }
      const details = document.createElement('details');
      details.innerHTML = '<summary>' + esc(call.result.summary) + ' · 查看结构化证据</summary><pre style="white-space:pre-wrap;max-height:360px;overflow:auto">' + esc(JSON.stringify(call.result.data, null, 2)) + '</pre>';
      host.append(details);
    }
    if (data.change) {
      const plan = data.change, section = document.createElement('section');
      section.className = 'insight';
      section.innerHTML = '<b>变更计划 · ' + esc(plan.status) + '</b><pre style="white-space:pre-wrap">' + esc(JSON.stringify(plan, null, 2)) + '</pre>';
      if (['pending_approval', 'approved'].includes(plan.status)) {
        const label = document.createElement('label'), check = document.createElement('input');
        check.type = 'checkbox'; label.append(check, ' 我已核对账号、资源和参数，确认本次' + (plan.status === 'approved' ? '模拟执行' : '审批'));
        section.append(label);
        for (const action of plan.status === 'approved' ? ['execute'] : ['approve', 'reject']) {
          const btn = button({ approve: '批准计划', reject: '拒绝计划', execute: '确认模拟执行' }[action], async () => {
            if (!check.checked) { alert('请先勾选人工确认'); return; }
            if (busy) return;
            busy = true; btn.disabled = true;
            try { data.change = (await api('/api/modules/changes/' + encodeURIComponent(plan.id) + '/' + action, { confirmation: true })).change; save(); render(); }
            catch (error) { alert(error.message); }
            finally { busy = false; btn.disabled = false; }
          });
          section.append(btn);
        }
      }
      const link = document.createElement('a'); link.href = plan.module === 'waf' ? '/waf' : '/certificates'; link.textContent = '在模块中查看最新状态和审计记录 ↗'; section.append(link); host.append(section);
    }
    return host;
  }
  render = function () {
    oldRender();
    if (!current?.messages.length) {
      const cards = $('feed').querySelector('.cards');
      if (cards) {
        cards.innerHTML = ['两个账号全面检查集群、AWS Health、费用、证书和 WAF', '对比两个账号本月费用', '查询 prd WAF 黑名单', 'stg 续期证书'].map(question => '<button data-q="' + esc(question) + '">' + esc(question) + '</button>').join('');
        bind();
      }
      return;
    }
    [...$('feed').children].forEach((element, index) => {
      const message = current.messages[index];
      if (message?.platform) element.replaceWith(card(message));
    });
  };
  send = async function () {
    if (busy) { abort?.abort(); return; }
    const question = $('input').value.trim(); if (!question) return;
    if (!current) current = { title: question.slice(0, 28), messages: [] };
    if (!db.chats.some(chat => chat === current || (chat.id && chat.id === current.id))) { current.title = question.slice(0, 28); db.chats.unshift(current); }
    const chat = current;
    if (window.AgentWorkspace) {
      if (!window.AgentWorkspace.loaded) return;
      busy = true;
      try { await window.AgentWorkspace.ensureChat(chat); }
      catch (error) { alert(error.message); return; }
      finally { busy = false; }
    }
    chat.platformId ||= crypto.randomUUID();
    chat.messages.push({ role: 'user', text: question }); $('input').value = '';
    const message = { role: 'assistant', platform: { answer: '', tool_calls: [], trace: [], streaming: true } };
    chat.messages.push(message);
    busy = true; abort = new AbortController(); $('send').textContent = '■'; $('send').title = '停止生成'; render();
    try {
      const response = await fetch('/api/agent/chat', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' }, body: JSON.stringify({ channel: 'platform', conversation_id: chat.platformId, request_id: crypto.randomUUID(), message: question, accounts: selectedScope }), signal: abort.signal });
      if (!response.ok) { const error = await response.json(); throw new Error(error.detail || '请求失败'); }
      if (!response.headers.get('content-type')?.includes('text/event-stream')) throw new Error('服务器未返回事件流');
      await AgentSSE.read(response.body, event => {
        const data = message.platform;
        if (event.type === 'done') { message.platform = { ...event.result, streaming: false }; save(); }
        else if (event.type === 'delta') data.answer += event.text;
        else {
          const { result, ...metadata } = event; data.trace.push(metadata);
          if (event.type === 'tool_result') {
            let call = data.tool_calls.find(call => call.name === event.tool);
            if (!call) { call = { name: event.tool, result: { summary: event.tool, data: { snapshots: [] } } }; data.tool_calls.push(call); }
            call.result.data.snapshots.push(result);
          }
        }
        const atBottom = $('feed').scrollHeight - $('feed').scrollTop - $('feed').clientHeight < 100;
        render(); if (atBottom) $('feed').scrollTop = $('feed').scrollHeight;
      });
    } catch (error) {
      message.platform.streaming = false; message.platform.incomplete = true;
      message.platform.answer += '\n' + (error.name === 'AbortError' ? '已停止生成。保留已取得的证据和部分结论，未确认的变更不会执行。' : '分析未完成：' + error.message);
      save(); render();
    } finally { busy = false; abort = undefined; $('send').textContent = '↑'; $('send').title = '发送'; $('feed').scrollTop = $('feed').scrollHeight; }
  };
  $('send').onclick = () => send();
  render();
})();
