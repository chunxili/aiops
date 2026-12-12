// Alert evidence and follow-up history are loaded from the owner-scoped backend.
(() => {
  const { el, api, report } = window.AlertUI;
  const contexts = new Map();
  const loading = new Set();
  const baseRender = render;
  const baseSend = send;
  let controller;
  const errorMessage = new Map();
  async function load(id) {
    if (loading.has(id)) return;
    loading.add(id);
    try { contexts.set(id, await api('/' + encodeURIComponent(id))); errorMessage.delete(id); }
    catch (error) { contexts.delete(id); errorMessage.set(id, error.message); }
    finally { loading.delete(id); if (current?.alertId === id) render(); }
  }
  render = function () {
    if (!current?.alertId) {
      $('scope').disabled = false;
      $('scope').textContent = selectedScope.length ? selectedScope.join(' / ') + ' ⌄' : '自动识别账号 ⌄';
      baseRender(); return;
    }
    sidebar();
    $('projectTitle').textContent = '告警调查 · 共享 Agent';
    $('scope').textContent = '告警绑定账号（只读）';
    $('scope').disabled = true;
    const id = current.alertId, alert = contexts.get(id), host = $('feed');
    host.replaceChildren();
    if (!alert) {
      host.append(el('p', errorMessage.get(id) || '正在加载告警上下文…'));
      if (!errorMessage.has(id)) load(id);
      return;
    }
    const banner = el('div', null, 'trace');
    const back = el('a', '← 返回告警中心'); back.href = '/alert-center';
    banner.append(back, el('h2', alert.title), el('p', alert.account + ' / ' + alert.cluster + ' / render-worker'),
      el('small', '模拟证据快照 · 与告警中心相同的报告 · 追问历史由后端保存'));
    const expand = el('details', null, 'alert-chat-report');
    expand.open = !alert.followUps.length;
    expand.append(el('summary', '查看 RCA 证据与最近发布时间线')); report(expand, alert);
    host.append(banner, expand);
    for (const turn of alert.followUps) {
      host.append(el('div', turn.question, 'user'), el('div', turn.answer, 'alert-chat-answer'));
    }
    if (busy) host.append(el('p', '共享 Agent 正在基于告警证据调查…'));
    const suggestions = el('div', null, 'follow');
    for (const question of ['这次发布改了什么？证据在哪里？', '如何进一步验证根因？', '还缺哪些证据才能判断？']) {
      const button = el('button', question); button.onclick = () => { $('input').value = question; $('input').focus(); }; suggestions.append(button);
    }
    host.append(suggestions);
    if (errorMessage.has(id)) host.append(el('p', errorMessage.get(id)));
  };
  send = async function () {
    if (!current?.alertId) return baseSend();
    if (busy) { controller?.abort(); return; }
    const question = $('input').value.trim();
    if (!question || !contexts.has(current.alertId)) return;
    const id = current.alertId;
    busy = true; controller = new AbortController();
    $('input').value = ''; $('send').textContent = '■'; render();
    $('feed').append(el('div', question, 'user'));
    try {
      await api('/' + encodeURIComponent(id) + '/chat', 'POST', { message: question }, controller.signal);
      contexts.set(id, await api('/' + encodeURIComponent(id)));
      errorMessage.delete(id);
    } catch (error) { errorMessage.set(id, error.name === 'AbortError' ? '已停止接收。后台调查可能已保存，刷新页面可查看记录。' : error.message); }
    finally { busy = false; $('send').textContent = '↑'; render(); $('feed').scrollTop = $('feed').scrollHeight; }
  };
  $('send').onclick = send;
  const id = new URLSearchParams(location.search).get('alert');
  if (id) {
    current = db.chats.find(chat => chat.alertId === id);
    if (!current) {
      current = { title: '告警 RCA · ' + id.slice(0, 8), alertId: id, project: '告警调查', messages: [] };
      db.chats.unshift(current); if (!db.projects.includes('告警调查')) db.projects.push('告警调查'); save();
    }
  }
  render();
})();
