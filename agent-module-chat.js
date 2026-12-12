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
    host.innerHTML = '<div class="agent-label">◈ 统一 Agent · 模拟数据</div><p style="white-space:pre-wrap">' + esc(data.answer) + '</p>';
    for (const call of data.tool_calls || []) {
      const rows = (call.result.data.snapshots || []).flatMap(snapshot => snapshot.items.map(item => ({ account: snapshot.queryAccount, ...item })));
      if (rows.length) {
        const columns = Object.keys(rows[0]).filter(key => !Array.isArray(rows[0][key]) && typeof rows[0][key] !== 'object').slice(0, 9);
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
    if (!db.chats.includes(current)) { current.title = question.slice(0, 28); db.chats.unshift(current); }
    const chat = current;
    chat.platformId ||= crypto.randomUUID();
    chat.messages.push({ role: 'user', text: question }); $('input').value = '';
    busy = true; abort = new AbortController(); $('send').textContent = '■'; render();
    const progress = document.createElement('div'); progress.className = 'trace'; progress.textContent = '正在识别账号、校验权限并查询共享模块数据…'; $('feed').append(progress);
    try {
      const result = await api('/api/agent/chat', { channel: 'platform', conversation_id: chat.platformId, request_id: crypto.randomUUID(), message: question, accounts: selectedScope });
      chat.messages.push({ role: 'assistant', platform: result }); save(); render();
    } catch (error) {
      chat.messages.push({ role: 'assistant', platform: { answer: error.name === 'AbortError' ? '已停止等待。未确认的变更不会执行；可在模块页核对待审批计划。' : '请求失败：' + error.message, tool_calls: [] } }); save(); render();
    } finally { busy = false; abort = undefined; $('send').textContent = '↑'; $('feed').scrollTop = $('feed').scrollHeight; }
  };
  $('send').onclick = () => send();
  render();
})();
