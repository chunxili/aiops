const { el, labels, api, report } = window.AlertUI;
const $ = id => document.getElementById(id);
let alerts = [], selected;
function detail(id) {
  const alert = alerts.find(item => item.id === id); if (!alert) return;
  selected = id;
  const host = $('detail'); host.replaceChildren(el('h2', alert.title));
  host.append(el('p', alert.account + ' / render-cluster / render-worker · 活跃 · 模拟数据'));
  host.append(el('p', '报告发送：' + notificationLabel(alert.notification) + ' · ' + alert.notification.reason));
  const actions = el('div', null, 'actions');
  const chat = el('a', '进入 Agent Chat 继续追问', 'primary action'); chat.href = alert.chatUrl;
  const trace = el('a', '查看任务轨迹', 'action'); trace.href = '/operations?run=' + encodeURIComponent(id);
  const notify = el('button', '预览 / 手动补发 RCA 报告'); notify.type = 'button';
  notify.onclick = () => window.AlertNotifications.preview(alert.id);
  const rerun = el('button', '重新调查并自动模拟发送'); rerun.type = 'button';
  rerun.onclick = async () => {
    rerun.disabled = true;
    try {
      const result = await api('/' + encodeURIComponent(id) + '/reinvestigate', 'POST', {});
      selected = result.id; await refresh();
    } catch (error) { $('notice').textContent = error.message; }
    finally { rerun.disabled = false; }
  };
  actions.append(chat, trace, notify, rerun); host.append(actions); report(host, alert); list();
}
function notificationLabel(notification) {
  return ({ simulated: '已模拟发送', skipped: '发送已跳过', failed: '发送失败，可重试或补发', pending: '等待自动发送', not_ready: '尚未生成报告' })[notification?.status] || '等待自动发送';
}
function list() {
  const visible = alerts.filter(alert => (! $('account').value || alert.account === $('account').value) &&
    (! $('rca').value || alert.rcaStatus === $('rca').value) &&
    (alert.title + alert.account + alert.scenario).toLowerCase().includes($('search').value.trim().toLowerCase()));
  $('alerts').replaceChildren();
  for (const alert of visible) {
    const button = el('button', null, 'alert-card' + (selected === alert.id ? ' selected' : ''));
    button.append(el('small', alert.severity === 'critical' ? '● 严重 · 活跃' : '● 警告 · 活跃'), el('strong', alert.title), el('span', alert.account), el('span', labels[alert.rcaStatus] || alert.rcaStatus), el('span', notificationLabel(alert.notification)));
    button.onclick = () => detail(alert.id); $('alerts').append(button);
  }
  if (!visible.length) $('alerts').append(el('p', '没有匹配的告警'));
}
async function refresh() {
  $('refresh').disabled = true; $('notice').textContent = '正在加载模拟告警与证据…';
  try {
    await api('/demo', 'POST'); alerts = (await api('/')).alerts;
    $('metrics').replaceChildren();
    for (const [title, count] of [['活跃告警', alerts.length], ['严重', alerts.filter(a => a.severity === 'critical').length], ['待验证假设', alerts.filter(a => a.rcaStatus === 'hypothesis').length], ['证据不足', alerts.filter(a => a.rcaStatus === 'insufficient_evidence').length]]) {
      const card = el('div', title, 'metric'); card.append(el('strong', count)); $('metrics').append(card);
    }
    const target = alerts.find(a => a.id === selected) || alerts.find(a => a.scenario === 'release_change') || alerts[0];
    if (target) detail(target.id); else list();
    if (window.AlertNotifications) await window.AlertNotifications.refreshRecords();
    $('notice').textContent = '共享 Agent 已完成模拟调查；可查看证据，或带上下文继续追问。';
  } catch (error) { $('notice').textContent = error.message; }
  finally { $('refresh').disabled = false; }
}
$('filters').onsubmit = event => event.preventDefault();
for (const id of ['search', 'account', 'rca']) $(id).oninput = list;
$('refresh').onclick = refresh; refresh();
