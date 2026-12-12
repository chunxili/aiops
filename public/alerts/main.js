const { el, labels, api, report } = window.AlertUI;
const $ = id => document.getElementById(id);
let alerts = [], selected = new URLSearchParams(location.search).get('alert') || undefined;
let mutating = false;
const stateLabel = value => ({ firing: '活跃', acknowledged: '已确认', resolved: '人工标记恢复' }[value] || value);
function detail(id) {
  const alert = alerts.find(item => item.id === id); if (!alert) return;
  selected = id;
  const host = $('detail'); host.replaceChildren(el('h2', alert.title));
  host.append(el('p', alert.account + ' / ' + alert.cluster + ' / render-worker · ' + stateLabel(alert.state) + ' · 模拟数据'));
  host.append(el('p', '报告发送：' + notificationLabel(alert.notification) + ' · ' + alert.notification.reason));
  host.append(el('p', retryLabel(alert.retryProgress)));
  const actions = el('div', null, 'actions');
  const chat = el('a', '进入 Agent Chat 继续追问', 'primary action'); chat.href = alert.chatUrl;
  const trace = el('button', '展开任务轨迹', 'action'); trace.type = 'button';
  trace.onclick = () => {
    const existing = host.querySelector('.investigation-trace'); if (existing) { existing.remove(); trace.textContent = '展开任务轨迹'; return; }
    const section = el('section', null, 'investigation-trace'); section.append(el('h2', '本次调查轨迹'));
    for (const event of alert.events || []) section.append(el('p', new Date(event.time).toLocaleTimeString('zh-CN') + ' · ' + event.step + ' · ' + event.status + ' · ' + event.detail));
    host.append(section); trace.textContent = '收起任务轨迹';
  };
  const notify = el('button', '预览 / 手动补发 RCA 报告'); notify.type = 'button';
  notify.onclick = () => window.AlertNotifications.preview(alert.id);
  const rerun = el('button', '重新调查并自动模拟发送'); rerun.type = 'button';
  rerun.disabled = alert.state === 'resolved';
  let executionKey;
  rerun.onclick = async () => {
    rerun.disabled = true; mutating = true; executionKey ||= crypto.randomUUID();
    try {
      const result = await api('/' + encodeURIComponent(id) + '/reinvestigate', 'POST', { key: executionKey });
      selected = result.id; await refresh();
    } catch (error) { $('notice').textContent = error.message; }
    finally { rerun.disabled = false; mutating = false; }
  };
  const history = el('button', '调查历史（' + alert.investigations.length + '）'); history.type = 'button';
  history.onclick = () => showHistory(alert);
  actions.append(chat, trace, notify, rerun, history); host.append(actions);
  const handling = el('form'); handling.className = 'handling-form';
  const reason = el('input'); reason.required = true; reason.maxLength = 1000; reason.placeholder = '处理原因（人工标记不代表 AWS 已恢复）'; reason.setAttribute('aria-label', '处理原因');
  const state = el('select'); state.setAttribute('aria-label', '处理状态');
  for (const value of ['acknowledged', 'resolved', 'firing']) { const option = el('option', stateLabel(value)); option.value = value; state.append(option); }
  const submit = el('button', '保存处理状态'); submit.type = 'submit'; handling.append(state, reason, submit);
  handling.onsubmit = async event => {
    event.preventDefault(); mutating = true; submit.disabled = true;
    try { await api('/' + id + '/state', 'PUT', { status: state.value, reason: reason.value }); await refresh(); }
    catch (error) { $('notice').textContent = error.message; }
    finally { mutating = false; submit.disabled = false; }
  };
  host.append(el('h2', '人工处理'), handling);
  for (const event of alert.handlingHistory) host.append(el('p', new Date(event.time).toLocaleString('zh-CN') + ' · ' + event.actor + ' · ' + stateLabel(event.status) + ' · ' + event.reason));
  report(host, alert); list();
  if (alert.investigation) host.append(el('p', '知识包 ' + alert.investigation.knowledgeVersion + ' · 模型 ' + alert.investigation.model + ' · 调查 ' + alert.investigation.rounds + ' 轮 · 停止原因 ' + alert.investigation.stopReason));
}
function showHistory(alert) {
  const dialog = $('investigation-history'); dialog.replaceChildren(el('h2', '调查历史 · ' + alert.title));
  const close = el('button', '关闭调查历史'); close.onclick = () => dialog.close(); dialog.append(close);
  const preview = el('section');
  for (const item of alert.investigations) {
    const button = el('button', new Date(item.startedAt).toLocaleString('zh-CN') + ' · ' + item.status); button.className = 'history-item';
    button.onclick = async () => {
      try {
        const value = await api('/' + item.id); preview.replaceChildren(el('h2', '历史调查快照'));
        const chat = el('a', '基于该次调查继续追问'); chat.href = value.chatUrl; preview.append(chat); report(preview, value);
      } catch (error) { preview.textContent = error.message; }
    }; dialog.append(button);
  }
  dialog.append(preview); dialog.showModal();
}
function notificationLabel(notification) {
  return ({ simulated: '已模拟发送', skipped: '发送已跳过', failed: '发送失败，可重试或补发', manual_required: '需要人工处理', pending: '等待自动发送', not_ready: '尚未生成报告' })[notification?.status] || '等待自动发送';
}
function retryLabel(progress) {
  if (!progress) return '';
  const states = { idle: '暂无尝试', cancelled: '自动重试已停止', waiting: '等待自动重试', exhausted: '自动重试次数耗尽，需要人工处理', manual_required: '自动重试已停止，需要人工处理', paused: '自动重试已暂停', succeeded: '已成功，无需重试', skipped: '已跳过，不自动重试' };
  return (states[progress.state] || progress.state) + ' · 自动重试 ' + progress.used + '/' + progress.maxRetries +
    (progress.nextAt ? ' · 下次 ' + new Date(progress.nextAt).toLocaleString('zh-CN', { hour12: false }) : '');
}
function visibleAlerts() {
  return alerts.filter(alert => (! $('account').value || alert.account === $('account').value) &&
    (!$('severity').value || alert.severity === $('severity').value) && (!$('alert-state').value || alert.state === $('alert-state').value) &&
    (!$('delivery-state').value || alert.notification.status === $('delivery-state').value) &&
    (! $('rca').value || alert.rcaStatus === $('rca').value) &&
    (alert.title + alert.account + alert.scenario).toLowerCase().includes($('search').value.trim().toLowerCase()));
}
function choose() {
  const visible = visibleAlerts(), target = visible.find(alert => alert.id === selected) || visible[0];
  if (target) detail(target.id); else { selected = undefined; $('detail').replaceChildren(el('h2', '没有符合条件的告警')); list(); }
  if (window.AlertNotifications) window.AlertNotifications.refreshRecords().catch(error => { $('notice').textContent = error.message; });
}
function list() {
  const visible = visibleAlerts();
  $('alerts').replaceChildren();
  for (const alert of visible) {
    const button = el('button', null, 'alert-card' + (selected === alert.id ? ' selected' : ''));
    button.append(el('small', (alert.severity === 'critical' ? '● 严重 · ' : '● 警告 · ') + stateLabel(alert.state)), el('strong', alert.title), el('span', alert.account), el('span', labels[alert.rcaStatus] || alert.rcaStatus), el('span', notificationLabel(alert.notification)), el('span', retryLabel(alert.retryProgress)));
    button.onclick = () => { selected = alert.id; choose(); }; $('alerts').append(button);
  }
  if (!visible.length) $('alerts').append(el('p', '没有匹配的告警'));
}
async function refresh() {
  $('refresh').disabled = true; $('notice').textContent = '正在加载模拟告警与证据…';
  try {
    alerts = (await api('/')).alerts;
    if (!alerts.length) { await api('/demo', 'POST'); alerts = (await api('/')).alerts; }
    $('metrics').replaceChildren();
    for (const [title, count] of [['未恢复告警', alerts.filter(a => a.state !== 'resolved').length], ['人工标记恢复', alerts.filter(a => a.state === 'resolved').length], ['待验证假设', alerts.filter(a => a.rcaStatus === 'hypothesis').length], ['需人工处理通知', alerts.filter(a => ['exhausted', 'manual_required'].includes(a.retryProgress.state)).length]]) {
      const card = el('div', title, 'metric'); card.append(el('strong', count)); $('metrics').append(card);
    }
    choose();
    if (window.AlertNotifications) await window.AlertNotifications.refreshRecords();
    $('notice').textContent = '共享 Agent 已完成模拟调查；可查看证据，或带上下文继续追问。';
  } catch (error) { $('notice').textContent = error.message; }
  finally { $('refresh').disabled = false; }
}
$('filters').onsubmit = event => event.preventDefault();
for (const id of ['search', 'account', 'rca', 'severity', 'alert-state', 'delivery-state']) $(id).oninput = choose;
$('refresh').onclick = refresh; refresh();
let polling = false;
setInterval(async () => {
  if (polling || mutating || document.visibilityState === 'hidden' || document.querySelector('dialog[open]') || document.activeElement?.closest('.handling-form') || !alerts.some(a => a.retryProgress?.state === 'waiting' || a.rcaStatus === 'running')) return;
  polling = true;
  try {
    alerts = (await api('/')).alerts; choose();
    if (window.AlertNotifications) await window.AlertNotifications.refreshRecords();
  } catch (error) { $('notice').textContent = error.message; }
  finally { polling = false; }
}, 2000);
