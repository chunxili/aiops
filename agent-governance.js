// Page-local governance: no extra navigation item and no hidden model reasoning.
(() => {
  const el = (tag, text) => { const node = document.createElement(tag); if (text != null) node.textContent = text; return node; };
  async function api(path, method = 'GET', body) {
    const response = await fetch('/api/operations' + path, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    if (!response.ok) throw new Error(response.status === 403 ? '没有运行治理权限' : '请求失败 ' + response.status);
    return response.json();
  }
  const open = el('button', '运行概览与能力'); open.id = 'governance-open';
  const tools = el('div'); tools.className = 'agent-header-tools';
  const fresh = el('button', '新对话'); fresh.id = 'header-new-chat'; fresh.onclick = () => { if (!busy) document.getElementById('new').click(); };
  const history = el('button', '历史与项目'); history.className = 'history-toggle'; history.onclick = () => document.querySelector('body>aside').classList.toggle('history-open');
  const closeHistory = el('button', '关闭历史'); closeHistory.className = 'history-close'; closeHistory.onclick = () => document.querySelector('body>aside').classList.remove('history-open'); document.querySelector('body>aside').prepend(closeHistory);
  tools.append(fresh,history,open); document.querySelector('main>header').append(tools);
  const style = el('style'); style.textContent = '.agent-header-tools{display:flex;gap:10px;align-items:center;flex-wrap:wrap}.agent-header-tools button{padding:7px 9px;border:1px solid #dbe3dc;border-radius:6px}.history-toggle,.history-close{display:none}@media(max-width:600px){main>header{height:auto;min-height:70px;flex-wrap:wrap;gap:8px;padding:10px}.history-toggle,.history-close{display:block}.history-close{margin-bottom:12px}.history-open{display:flex!important;z-index:30;left:0;top:0;width:min(300px,90vw);box-shadow:4px 0 30px #0003}}'; document.head.append(style);
  const dialog = el('dialog'); dialog.id = 'agent-governance'; dialog.style.cssText = 'width:min(1050px,92vw);max-height:88vh;border:1px solid #dbe2ea;border-radius:16px;padding:24px;color:#233044';
  const heading = el('header'); heading.style.cssText = 'display:flex;justify-content:space-between'; heading.append(el('h2', 'Agent Chat · 运行概览与能力'));
  const close = el('button', '关闭概览'); close.onclick = () => dialog.close(); heading.append(close);
  const content = el('div'); dialog.append(heading, content); document.body.append(dialog);
  function section(title, values) { const block = el('section'); block.append(el('h3', title)); for (const value of values) block.append(el('p', value)); content.append(block); return block; }
  function showEvaluation(data, target) {
    target.replaceChildren(); if (!data) { target.append(el('p', '尚未运行评测')); return; }
    target.append(el('p', `固定假数据回归：${data.passed}/${data.total} · ${data.version} · ${data.note}`));
    for (const row of data.results) target.append(el('p', `${row.passed ? '✓' : '✗'} ${row.name} · precision ${row.precision ?? '—'} · recall ${row.recall ?? '—'}`));
  }
  async function showRun(id) {
    const run = await api('/runs/' + encodeURIComponent(id));
    const block = section('任务详情 · ' + run.account, [run.status + ' · ' + run.scenario, run.result?.answer || run.error || '尚未完成']);
    block.style.whiteSpace = 'pre-wrap';
    for (const event of run.events) block.append(el('p', event.step + ' · ' + event.status + ' · ' + event.detail));
    const reason = el('select'); reason.setAttribute('aria-label', '反馈原因');
    for (const [value,label] of [['helpful','有帮助'],['inaccurate','结论不准确'],['incomplete','信息不完整'],['wrong_scope','账号资源错误'],['wrong_tools','工具选择错误'],['slow','耗时过长']]) { const option = el('option',label); option.value = value; reason.append(option); }
    const feedback = el('button', '提交任务反馈'); feedback.onclick = async () => { try { await api('/runs/' + encodeURIComponent(id) + '/feedback', 'PUT', { value: reason.value === 'helpful' ? 'helpful' : 'unhelpful', reason: reason.value }); feedback.textContent = '反馈已保存'; } catch(error) { feedback.textContent = error.message; } }; block.append(reason, feedback);
  }
  async function refresh() {
    content.replaceChildren(el('p','正在读取当前用户的运行数据…'));
    try {
      const [metrics, pack, capacity, evaluation, runs] = await Promise.all([api('/metrics'),api('/knowledge'),api('/capacity'),api('/evaluations'),api('/runs')]);
      content.replaceChildren();
      section('运行状态', [`调查任务 ${metrics.total} · 完成 ${metrics.completed} · 失败 ${metrics.failed} · P95 ${metrics.p95Ms == null ? '—' : Math.round(metrics.p95Ms) + 'ms'}`, `个人会话轮次 ${metrics.chat.turns} · 完成 ${metrics.chat.completed} · 中断 ${metrics.chat.interrupted}`, `内部推理活跃 ${capacity.active} · 排队 ${capacity.queued}`, 'GPU / Token / 成本：未接推理遥测，保持未知；调用完成率不等于 RCA 准确率']);
      const model = section('模型调用阶段', []);
      for (const item of metrics.chatModelMetrics || []) model.append(el('p', `聊天 ${item.stage} · ${item.status} · ${item.calls} 次 · 累计排队 ${Math.round(item.queue_ms)}ms · 累计执行 ${Math.round(item.duration_ms)}ms`));
      for (const item of metrics.modelCalls || []) model.append(el('p', `${item.stage} · ${item.status} · 排队 ${Math.round(item.queueMs)}ms · 执行 ${Math.round(item.durationMs)}ms`));
      const knowledge = section('版本化运维知识包', [`${pack.version} · SHA-256 ${pack.sha256}`, '版本随 Git 评审发布；配置 AIOPS_KNOWLEDGE_VERSION 回退已验证版本，运行记录保留版本和哈希。']);
      for (const domain of pack.domains) knowledge.append(el('p', `${domain.title}：${domain.instructions.join('；')}`));
      const reports = section('质量回归评测', []), results = el('div'), evaluate = el('button', '运行假数据回归评测');
      showEvaluation(evaluation?.report,results); evaluate.onclick = async () => { evaluate.disabled = true; try { showEvaluation(await api('/evaluations','POST',{}),results); } catch(error) { results.textContent = error.message; } finally { evaluate.disabled = false; } }; reports.append(evaluate,results);
      const tasks = section('我的调查任务', []);
      for (const run of runs.slice(0,30)) { const button = el('button',`${run.scenario} · ${run.account} · ${run.status}`); button.style.margin = '4px'; button.onclick = () => showRun(run.id).catch(error => tasks.append(el('p',error.message))); tasks.append(button); }
      const requested = new URLSearchParams(location.search).get('run'); if (requested) await showRun(requested);
    } catch(error) { content.replaceChildren(el('p',error.message)); }
  }
  open.onclick = () => { dialog.showModal(); refresh(); };
  if (new URLSearchParams(location.search).get('view') === 'governance') { dialog.showModal(); refresh(); }
})();
