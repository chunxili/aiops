(() => {
  const $ = id => document.getElementById(id), module = $('module').value;
  const isCost = ['cost-overview', 'cost-explorer', 'commitments', 'unit-cost'].includes(module);
  const descriptions = { eks: '节点、Pod 与运行证据，可关联共享 Agent RCA', health: '多账号事件、受影响资源与人工处理记录', certificates: '证书续期、验证及部署的模拟审批流程', waf: 'Web ACL、IPv4 黑名单和模拟审批记录', 'cost-overview': '跨账号账单与服务费用分布', 'cost-explorer': '按账期、账号、服务查询及分组', commitments: '演示 RI / Savings Plans 覆盖率和利用率', 'unit-cost': '每千次演示请求的分摊费用' };
  const labels = { Healthy: '正常', Warning: '需关注', open: '待处理', acknowledged: '已确认', resolved: '已处理（模拟）', issued: '已签发', pending_validation: '待验证', ready_to_deploy: '待部署', pending_approval: '待审批', approved: '已批准', rejected: '已拒绝', executed: '已模拟执行', renew_certificate: '模拟证书续期', validate_certificate: '模拟域名验证', deploy_certificate: '模拟证书部署', block_ip: '加入 IPv4 黑名单', unblock_ip: '移除 IPv4 黑名单' };
  let data, busy = false, loadSequence = 0;
  const analysisKeys = new Map();
  const el = (tag, text, className) => { const node = document.createElement(tag); if (text != null) node.textContent = text; if (className) node.className = className; return node; };
  const money = value => '$' + Number(value).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const percent = value => (Number(value) * 100).toFixed(1) + '%';
  async function api(path, method = 'GET', body) {
    const response = await fetch('/api/modules' + path, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const result = await response.json().catch(() => null);
    if (!response.ok) throw new Error(typeof result?.detail === 'string' ? result.detail : '请求失败：' + response.status);
    return result;
  }
  function button(text, action, disabled = false) { const node = el('button', text); node.type = 'button'; node.disabled = disabled; node.onclick = action; return node; }
  function table(headers, rows) {
    const wrapper = el('div', null, 'table'), result = el('table'), head = result.createTHead().insertRow();
    headers.forEach(title => head.append(el('th', title)));
    for (const values of rows) { const row = result.insertRow(); for (const value of values) { const cell = el('td'); cell.append(value instanceof Node ? value : document.createTextNode(String(value ?? '—'))); row.append(cell); } }
    wrapper.append(result); return wrapper;
  }
  function modal(title) {
    const dialog = $('detail'); dialog.replaceChildren(); const header = el('header');
    header.append(el('h2', title), button('关闭详情', () => dialog.close())); dialog.append(header); if (!dialog.open) dialog.showModal(); return dialog;
  }
  function showError(error) { $('notice').textContent = error.message; }
  async function analyze(item) {
    if (busy) return; busy = true; $('notice').textContent = '共享 Agent 正在分析模拟集群证据…';
    try {
      if (!analysisKeys.has(item.id)) analysisKeys.set(item.id, crypto.randomUUID());
      const result = await api('/eks/' + item.id + '/analyze', 'POST', { key: analysisKeys.get(item.id) }), dialog = modal('共享 Agent RCA 已完成');
      analysisKeys.delete(item.id);
      dialog.append(el('p', '本次为模拟取证，结论为待验证假设。'), el('pre', result.run.answer || result.run.result?.answer || result.run.error, 'detail-block'));
      const link = el('a', '查看 RCA 告警报告并继续追问'); link.href = result.alertUrl; dialog.append(link); $('notice').textContent = '调查完成，报告已接入告警中心。';
    } catch (error) { showError(error); } finally { busy = false; }
  }
  function clusterDetail(item) {
    const dialog = modal(item.account + ' / ' + item.name);
    dialog.append(el('h3', '节点'), table(['名称', '状态', 'CPU'], item.nodeItems.map(node => [node.name, node.status, node.cpuPercent + '%'])),
      el('h3', 'Pod'), table(['名称', '命名空间', '状态', '重启'], item.pods.map(pod => [pod.name, pod.namespace, pod.status, pod.restarts])),
      el('h3', '事件与日志'), el('pre', [...item.events, ...item.logs].join('\n'), 'detail-block'), button('发起 RCA 分析', () => { dialog.close(); analyze(item); }));
  }
  function healthDetail(item) {
    const dialog = modal(item.title); dialog.append(el('p', item.account + ' / ' + item.service), el('p', new Date(item.startsAt).toLocaleString('zh-CN')), el('p', item.impact));
    for (const [state, title] of [['acknowledged', '确认已读'], ['resolved', '标记已处理（模拟）']]) dialog.append(button(title, () => {
      const target = modal(title), form = el('form'), reason = el('textarea'); reason.required = true; reason.maxLength = 500; reason.placeholder = '填写处理原因'; reason.setAttribute('aria-label', '处理原因');
      const submit = el('button', '保存处理记录'); submit.type = 'submit'; form.append(reason, submit); target.append(form);
      form.onsubmit = async event => { event.preventDefault(); submit.disabled = true; try { await api('/health/' + item.id + '/state', 'POST', { state, reason: reason.value }); target.close(); await load(); } catch (error) { showError(error); target.append(el('p', error.message)); } finally { submit.disabled = false; } };
    }));
  }
  function propose(type, target, cidr) {
    const dialog = modal(labels[type]), form = el('form');
    dialog.append(el('p', '生成模拟待审批计划。审批并执行后仅修改本地假数据。'));
    const reason = el('textarea'); reason.required = true; reason.maxLength = 500; reason.placeholder = '填写变更原因'; reason.setAttribute('aria-label', '变更原因');
    const address = el('input'); address.required = true; address.placeholder = '例如 198.51.100.7 或 198.51.100.0/24'; address.setAttribute('aria-label', 'IPv4 或 CIDR'); address.value = cidr || ''; address.readOnly = Boolean(cidr);
    if (type.endsWith('_ip')) form.append(address);
    const submit = el('button', '生成待审批计划'); submit.type = 'submit'; const key = crypto.randomUUID(); form.append(reason, submit); dialog.append(form);
    form.onsubmit = async event => {
      event.preventDefault(); submit.disabled = true;
      try { await api('/changes', 'POST', { type, target, reason: reason.value, key, ...(type.endsWith('_ip') ? { cidr: address.value } : {}) }); dialog.close(); await load(); $('notice').textContent = '计划已生成，请在下方人工确认后审批与模拟执行。'; }
      catch (error) { dialog.append(el('p', error.message)); } finally { submit.disabled = false; }
    };
  }
  function transition(plan, action) {
    const title = { approve: '批准模拟计划', reject: '拒绝模拟计划', execute: '执行模拟计划' }[action], dialog = modal(title), form = el('form');
    dialog.append(el('p', labels[plan.type] + ' / ' + plan.account), el('p', plan.reason), el('pre', JSON.stringify({ target: plan.target, cidr: plan.cidr, version: plan.version }, null, 2), 'detail-block'));
    const label = el('label', null, 'check'), confirm = el('input'); confirm.type = 'checkbox'; confirm.required = true; label.append(confirm, document.createTextNode('我已确认本次仅操作模拟数据'));
    const submit = el('button', title); submit.type = 'submit'; form.append(label, submit); dialog.append(form);
    form.onsubmit = async event => { event.preventDefault(); submit.disabled = true; try { await api('/changes/' + plan.id + '/' + action, 'POST', { confirmation: true }); dialog.close(); await load(); } catch (error) { dialog.append(el('p', error.message)); } finally { submit.disabled = false; } };
  }
  function render() {
    const items = data.items.filter(item => !$('status').value || (item.state || item.status) === $('status').value);
    $('title').textContent = data.title; $('description').textContent = descriptions[module]; $('content').replaceChildren(); $('metrics').replaceChildren();
    const metrics = isCost ? [['账单总额（USD）', money(data.summary.total)], ['对照上月（USD）', money(data.summary.previous)], ['本月较上月变化', data.summary.changePercent.toFixed(1) + '%'], ['当前分组', items.length]] : [['匹配资源', items.length], ['查询账号', $('account').value || '全部演示账号'], ['环境', 'MOCK'], ['采集时间', new Date(data.collectedAt).toLocaleTimeString('zh-CN')]];
    for (const [title, value] of metrics) { const metric = el('div', title, 'metric'); metric.append(el('strong', value)); $('metrics').append(metric); }
    const content = $('content');
    if (!items.length) content.append(el('p', '没有符合当前条件的数据。', 'empty'));
    else if (module === 'eks') content.append(table(['账号 / 集群', '状态', '节点', 'Pod 就绪', 'CPU / 内存', '操作'], items.map(item => [item.account + '\n' + item.name, labels[item.status], item.nodes, item.readyPods + '/' + item.totalPods, item.cpuPercent + '% / ' + item.memoryPercent + '%', button('查看节点、Pod 与日志', () => clusterDetail(item))])));
    else if (module === 'health') content.append(table(['账号', '事件', '服务 / 级别', '开始时间', '处理状态', '操作'], items.map(item => [item.account, item.title, item.service + ' / ' + item.severity, new Date(item.startsAt).toLocaleString('zh-CN'), labels[item.state], button('查看影响 / 处理', () => healthDetail(item))])));
    else if (module === 'certificates') content.append(table(['账号 / 域名', '到期时间', '剩余天数', '状态', '部署次数', '操作'], items.map(item => [item.account + '\n' + item.domain, new Date(item.expiresAt).toLocaleDateString('zh-CN'), item.remainingDays, labels[item.state], item.deployments, button(item.state === 'issued' ? '生成续期计划' : item.state === 'pending_validation' ? '生成验证计划' : '生成部署计划', () => propose(item.state === 'issued' ? 'renew_certificate' : item.state === 'pending_validation' ? 'validate_certificate' : 'deploy_certificate', item.id), !data.canWrite)])));
    else if (module === 'waf') {
      content.append(table(['账号 / Web ACL', 'IPv4 黑名单', '模拟请求数', '模拟阻断数', '操作'], items.map(item => [item.account + '\n' + item.name, item.blockCount, item.requests, item.blockedRequests, button('新增黑名单计划', () => propose('block_ip', item.id), !data.canWrite)])));
      content.append(el('h2', '当前 IPv4 IP Set'), table(['账号', 'CIDR', '操作'], data.blocks.map(item => [item.account, item.cidr, button('生成移除计划', () => propose('unblock_ip', item.aclId, item.cidr), !data.canWrite)])));
    } else if (module === 'commitments') {
      content.append(el('p', 'EC2 / EKS 演示承诺覆盖和利用率；CloudWatch 不纳入覆盖计算。'), table(['账号', '服务', '覆盖率', '利用率', '已覆盖费用', '未覆盖费用'], items.map(item => [item.account, item.service, percent(item.coverage), percent(item.utilization), money(item.coveredAmount), money(item.uncoveredAmount)])));
    } else if (module === 'unit-cost') content.append(table(['账号', '分摊费用（USD）', '模拟请求量', '每千次请求（USD）'], items.map(item => [item.account, money(item.amount), item.requests.toLocaleString('en-US'), '$' + item.perThousand.toFixed(6)])));
    else {
      const chart = el('div'); for (const item of items) { const row = el('div', null, 'chart-row'), meter = el('meter'); meter.min = 0; meter.max = data.summary.total || 1; meter.value = item.amount; meter.setAttribute('aria-label', item.name + '费用占比'); row.append(el('span', item.name), meter, el('strong', money(item.amount))); chart.append(row); }
      content.append(chart, table(['分组', '费用（USD）', '占比'], items.map(item => [item.name, money(item.amount), data.summary.total ? percent(item.amount / data.summary.total) : '0%'])));
    }
    $('changes').replaceChildren();
    if (['certificates', 'waf'].includes(module)) {
      $('changes').append(el('h2', '模拟变更审批与执行'), el('p', data.canWrite ? '本地演示允许当前用户审批本人计划；实际生产审批职责应由宿主平台定义。' : '当前只有查询权限，不能创建或审批变更。'));
      if (!data.changes.length) $('changes').append(el('p', '暂无变更计划。'));
      for (const plan of data.changes) {
        const card = el('div', null, 'plan ' + plan.status), actions = el('div', null, 'actions');
        card.append(el('strong', labels[plan.type] + ' · ' + labels[plan.status]), el('p', plan.account + ' / ' + plan.target + (plan.cidr ? ' / ' + plan.cidr : '')), el('p', plan.reason));
        if (plan.status === 'pending_approval') actions.append(button('审批计划', () => transition(plan, 'approve'), !data.canWrite), button('拒绝计划', () => transition(plan, 'reject'), !data.canWrite));
        if (plan.status === 'approved') actions.append(button('模拟执行', () => transition(plan, 'execute'), !data.canWrite));
        card.append(actions); $('changes').append(card);
      }
    }
    $('audits').replaceChildren(); if (data.audits.length) $('audits').append(el('h2', '操作记录（最近 20 条）'), table(['时间', '用户', '动作', '原因'], data.audits.slice(0, 20).map(item => [new Date(item.time).toLocaleString('zh-CN'), item.actor, item.action, item.reason])));
  }
  async function load() {
    const sequence = ++loadSequence;
    $('refresh').disabled = true; $('notice').textContent = '正在加载模拟数据…';
    const query = new URLSearchParams(); if ($('account').value) query.set('account', $('account').value); if ($('search').value.trim()) query.set('search', $('search').value.trim());
    if (isCost) { query.set('period', $('period').value); if ($('service').value) query.set('service', $('service').value); query.set('groupBy', $('group').value); }
    try {
      const result = await api('/' + module + '?' + query); if (sequence !== loadSequence) return;
      data = result; const selected = $('status').value;
      $('status').replaceChildren(el('option', '全部状态')); $('status').firstChild.value = '';
      for (const value of [...new Set(data.items.map(item => item.state || item.status).filter(Boolean))]) { const option = el('option', labels[value] || value); option.value = value; $('status').append(option); }
      if ([...$('status').options].some(option => option.value === selected)) $('status').value = selected;
      render(); $('notice').textContent = data.summary.source + ' · ' + new Date(data.collectedAt).toLocaleString('zh-CN');
    } catch (error) { if (sequence === loadSequence) showError(error); } finally { if (sequence === loadSequence) $('refresh').disabled = false; }
  }
  for (const id of ['period-field', 'service-field', 'group-field']) $(id).hidden = !isCost;
  $('status-field').hidden = isCost || module === 'waf';
  $('filters').onsubmit = event => { event.preventDefault(); load(); }; $('refresh').onclick = load;
  for (const id of ['account', 'period', 'service', 'group']) $(id).onchange = load; $('status').onchange = () => { if (data) render(); };
  load();
})();
