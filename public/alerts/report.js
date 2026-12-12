window.AlertUI = (() => {
  const el = (tag, text, className) => {
    const node = document.createElement(tag); if (text != null) node.textContent = text;
    if (className) node.className = className; return node;
  };
  const labels = { hypothesis: '待验证假设', insufficient_evidence: '证据不足', no_anomaly: '采样未发现异常', failed: '调查失败' };
  const time = value => new Date(value).toLocaleString('zh-CN', { hour12: false });
  async function api(path, method = 'GET', body, signal) {
    const response = await fetch('/api/alert-center' + path, { method, signal,
      headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    if (!response.ok) {
      if (response.status === 409) {
        const error = await response.json().catch(() => null);
        throw new Error(error?.detail || '配置已变化，请重新预览');
      }
      throw new Error(response.status === 403 ? '没有访问告警证据的权限' : response.status === 404 ? '记录不存在或不属于当前用户' : '请求失败：' + response.status);
    }
    return response.status === 204 ? null : response.json();
  }
  function report(host, alert) {
    const data = alert.report;
    host.append(el('h2', 'RCA · ' + (labels[alert.rcaStatus] || alert.rcaStatus)));
    if (!data) { host.append(el('p', alert.error || '尚无可用报告')); return; }
    for (const hypothesis of data.hypotheses) {
      const card = el('div', null, 'hypothesis');
      card.append(el('strong', hypothesis.explanation), el('p', '证据：' + hypothesis.evidenceIds.join(' · ')), el('p', hypothesis.limitations.join('；'))); host.append(card);
    }
    if (!data.hypotheses.length) host.append(el('p', '当前证据未形成根因假设，请先补齐缺失项。'));
    host.append(el('h2', '取证明细'));
    const wrapper = el('div', null, 'table'); const table = el('table');
    const head = table.createTHead().insertRow();
    for (const title of ['证据编号', '来源 / 账号', '观测事实', '采集时间']) head.append(el('th', title));
    for (const fact of data.facts) {
      const row = table.insertRow();
      for (const value of [fact.id, fact.tool + '\n' + fact.scope, fact.observation, time(fact.collectedAt)]) row.append(el('td', value));
    }
    wrapper.append(table); host.append(wrapper, el('h2', '最近发布与故障时间线'));
    const timeline = el('ol', null, 'timeline');
    for (const event of alert.timeline) {
      const item = el('li', null, event.type);
      item.append(el('time', time(event.time)), el('strong', event.title), el('p', event.detail), el('small', event.evidenceIds.length ? '关联证据 ' + event.evidenceIds.join(' · ') : '任务记录')); timeline.append(item);
    }
    host.append(timeline);
    if (!alert.timeline.some(event => event.type === 'release')) host.append(el('p', '未取得匹配的近期发布记录，不能认定“没有发布”或排除发布因素。'));
    host.append(el('h2', '缺失证据与下一步'));
    const list = el('ul'); for (const item of [...data.missingEvidence, ...data.nextSteps]) list.append(el('li', item)); host.append(list);
  }
  return { el, labels, time, api, report };
})();
