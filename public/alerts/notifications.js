window.AlertNotifications = (() => {
  const { el, api, time } = window.AlertUI;
  const $ = id => document.getElementById(id);
  let rules = [], pending;
  const accountLabel = value => value === '*' ? '全部账号' : value;
  const severityLabel = value => ({ '*': '全部级别', critical: '严重', warning: '警告' }[value] || value);
  const form = $('rule-editor');
  const field = name => form.elements.namedItem(name);
  function reset() { form.reset(); field('id').value = ''; $('settings-notice').textContent = ''; }
  async function loadRules() {
    rules = (await api('/notification-rules')).rules;
    $('recipient-rules').replaceChildren();
    if (!rules.length) $('recipient-rules').append(el('p', '暂无收件规则。可添加示例规则，或填写下方表单。'));
    for (const rule of rules) {
      const card = el('div', null, 'recipient-rule');
      card.append(el('strong', rule.name + (rule.enabled ? ' · 已启用' : ' · 已停用')),
        el('p', accountLabel(rule.account) + ' / ' + severityLabel(rule.severity)), el('p', rule.recipients.join('；')));
      const actions = el('div', null, 'actions');
      const edit = el('button', '编辑规则'); edit.type = 'button'; edit.onclick = () => {
        for (const key of ['id', 'name', 'account', 'severity']) field(key).value = rule[key];
        field('recipients').value = rule.recipients.join('\n'); field('enabled').checked = rule.enabled;
        field('name').focus(); $('settings-notice').textContent = '正在编辑：' + rule.name;
      };
      const toggle = el('button', rule.enabled ? '停用规则' : '启用规则'); toggle.type = 'button';
      toggle.onclick = async () => {
        toggle.disabled = true;
        try { const { name, account, severity, recipients, enabled } = rule;
          await api('/notification-rules/' + rule.id, 'PUT', { name, account, severity, recipients, enabled: !enabled }); await loadRules();
        } catch (error) { $('settings-notice').textContent = error.message; toggle.disabled = false; }
      };
      const remove = el('button', '删除规则'); remove.type = 'button'; remove.onclick = async () => {
        remove.disabled = true;
        try { await api('/notification-rules/' + rule.id, 'DELETE'); if (field('id').value === rule.id) reset(); await loadRules(); }
        catch (error) { $('settings-notice').textContent = error.message; remove.disabled = false; }
      };
      actions.append(edit, toggle, remove); card.append(actions); $('recipient-rules').append(card);
    }
  }
  async function records() {
    const all = (await api('/notification-records')).records;
    const values = all.filter(record => ($('record-scope').value !== 'selected' || record.alertId === selected) &&
      (!$('record-status').value || record.status === $('record-status').value));
    $('record-count').textContent = '匹配 ' + values.length + ' 条，展示最近 50 条';
    $('notification-records').replaceChildren();
    if (!values.length) $('notification-records').append(el('p', all.length ? '没有符合当前筛选条件的记录。' : '暂无模拟发送记录。选择告警后可预览并手动补发。'));
    for (const record of values.slice(0, 50)) {
      const card = el('article', null, 'send-record');
      card.append(el('strong', ({ automatic: '自动 · ', auto_retry: '自动重试 · ', retry: '手动重试 · ', manual: '手动补发 · ', cancelled: '调度停止 · ' }[record.trigger] || '手动 · ') + ({ simulated: '模拟成功', failed: '模拟失败', skipped: '已跳过' }[record.status]) + ' · ' + record.subject),
        el('p', time(record.time) + ' / ' + accountLabel(record.account) + ' / ' + severityLabel(record.severity)),
        el('p', '收件人：' + (record.recipients.join('；') || '无')), el('p', record.reason));
      const snapshot = el('details'); snapshot.append(el('summary', '查看当次报告快照'), el('pre', record.body)); card.append(snapshot);
      card.append(el('small', (record.cancelled ? '调度停止事件' : '尝试 #' + (record.attempt || 1)) + ' · 记录 ' + record.id + (record.parentId ? ' · 来源 ' + record.parentId : '') + (record.duplicateOf ? ' · 复用成功记录 ' + record.duplicateOf : '')));
      if (record.status === 'failed') {
        const actions = el('div', null, 'actions');
        const retry = el('button', '重试此失败记录');
        let key;
        retry.onclick = async () => {
          key ||= crypto.randomUUID(); retry.disabled = true;
          try {
            const response = await api('/' + record.alertId + '/notification-records/' + record.id + '/retry', 'POST', { key });
            $('notice').textContent = response.record.reason; await refresh();
          } catch (error) { $('notice').textContent = error.message; retry.disabled = false; }
        };
        const resend = el('button', '预览后手动补发'); resend.onclick = () => preview(record.alertId);
        actions.append(retry, resend); card.append(actions);
      }
      $('notification-records').append(card);
    }
  }
  async function preview(id) {
    pending = undefined; $('simulate-send').disabled = true; $('send-notice').textContent = '正在匹配规则…';
    $('preview-content').replaceChildren(); $('notification-preview').showModal();
    try {
      const value = await api('/' + encodeURIComponent(id) + '/notification-preview');
      pending = { id, key: crypto.randomUUID(), previewHash: value.previewHash };
      $('preview-content').append(el('p', '命中规则：' + value.matchedRuleIds.length + ' 条'),
        el('p', '收件人：' + (value.recipients.join('；') || '无匹配收件人')), el('h3', value.subject));
      const snapshot = el('details'); snapshot.open = true;
      snapshot.append(el('summary', '报告正文（模拟邮件）'), el('pre', value.body)); $('preview-content').append(snapshot);
      $('simulate-send').textContent = value.readiness === 'ready' ? '模拟发送' : '记录跳过结果';
      $('send-notice').textContent = value.readiness === 'ready' ? '只写入模拟发送记录，不连接邮件服务器。' : value.readiness === 'no_recipients' ? '请先配置匹配的收件规则；当前发送会跳过。' : '尚无 RCA 报告，当前发送会跳过。';
      $('simulate-send').disabled = false;
    } catch (error) { $('send-notice').textContent = error.message; }
  }
  $('simulate-send').onclick = async () => {
    if (!pending) return; $('simulate-send').disabled = true;
    try {
      const response = await api('/' + encodeURIComponent(pending.id) + '/notifications', 'POST', { key: pending.key, previewHash: pending.previewHash });
      $('send-notice').textContent = response.record.reason + (response.duplicate ? '（重复请求已去重）' : ''); await refresh();
    } catch (error) { $('send-notice').textContent = error.message; $('simulate-send').disabled = false; }
  };
  $('notification-settings-open').onclick = async () => {
    reset(); $('notification-settings').showModal();
    try {
      await loadRules(); $('delivery-simulation').value = (await api('/notification-simulation')).mode;
      const policy = await api('/notification-retry-policy');
      $('auto-retry-enabled').checked = policy.enabled; $('retry-interval').value = policy.intervalSeconds; $('retry-max').value = policy.maxRetries;
    } catch (error) { $('settings-notice').textContent = error.message; }
  };
  $('settings-close').onclick = () => $('notification-settings').close();
  $('preview-close').onclick = () => $('notification-preview').close();
  $('reset-rule').onclick = reset;
  for (const id of ['record-scope', 'record-status']) $(id).onchange = () => records().catch(error => { $('notice').textContent = error.message; });
  $('save-retry-policy').onclick = async () => {
    if (!$('retry-interval').reportValidity() || !$('retry-max').reportValidity()) return;
    $('save-retry-policy').disabled = true;
    try {
      await api('/notification-retry-policy', 'PUT', { enabled: $('auto-retry-enabled').checked, intervalSeconds: Number($('retry-interval').value), maxRetries: Number($('retry-max').value) });
      $('settings-notice').textContent = '自动重试策略已保存，等待中的任务使用新策略。'; await refresh();
    } catch (error) { $('settings-notice').textContent = error.message; }
    finally { $('save-retry-policy').disabled = false; }
  };
  $('save-simulation').onclick = async () => {
    $('save-simulation').disabled = true;
    try { await api('/notification-simulation', 'PUT', { mode: $('delivery-simulation').value }); $('settings-notice').textContent = '模拟投递设置已保存，仅影响当前用户后续尝试。'; }
    catch (error) { $('settings-notice').textContent = error.message; }
    finally { $('save-simulation').disabled = false; }
  };
  form.onsubmit = async event => {
    event.preventDefault(); $('save-rule').disabled = true;
    const input = { name: field('name').value.trim(), account: field('account').value, severity: field('severity').value,
      recipients: field('recipients').value.split(/[,，;；\n]+/).map(s => s.trim()).filter(Boolean), enabled: field('enabled').checked };
    try {
      await api('/notification-rules' + (field('id').value ? '/' + field('id').value : ''), field('id').value ? 'PUT' : 'POST', input);
      reset(); await loadRules(); $('settings-notice').textContent = '收件规则已保存。';
    } catch (error) { $('settings-notice').textContent = '保存失败，请检查邮箱格式及必填项。' + error.message; }
    finally { $('save-rule').disabled = false; }
  };
  $('demo-rules').onclick = async () => {
    $('demo-rules').disabled = true;
    try {
      await loadRules();
      for (const input of [
        { name: '示例 · 生产严重告警', account: 'wallpaper-prd', severity: 'critical', recipients: ['prd-oncall@example.com', 'sre@example.com'], enabled: true },
        { name: '示例 · 测试警告', account: 'wallpaper-stg', severity: 'warning', recipients: ['stg-ops@example.com'], enabled: true },
      ]) if (!rules.some(rule => rule.name === input.name)) await api('/notification-rules', 'POST', input);
      await loadRules(); $('settings-notice').textContent = '示例规则已添加，邮箱均为假数据。';
    } catch (error) { $('settings-notice').textContent = error.message; }
    finally { $('demo-rules').disabled = false; }
  };
  records().catch(error => { $('notification-records').textContent = error.message; });
  return { preview, refreshRecords: records };
})();
