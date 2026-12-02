const accounts = ['wallpaper-stg', 'wallpaper-prd'];
for (const chat of db.chats) {
  if (chat.scope) continue;
  const example = chat.messages.find(message => message.role === 'assistant');
  if (example?.kind === 'compare') chat.scope = accounts;
  if (example?.kind === 'inventory') chat.scope = [accounts[0]];
}
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
let selectedScope = [];

function resolveScope(question) {
  const explicit = accounts.filter((_, index) => (index ? /\bprd\b|\bprod\b|生产/i : /\bstg\b|\bstaging\b|测试/i).test(question));
  if (/两个账号|全部账号|多账号/.test(question)) return accounts;
  if (explicit.length) return explicit;
  return selectedScope.length ? selectedScope : current?.scope ?? [];
}

function evidence(run, account) {
  const production = account.endsWith('prd');
  if (run.type === 'cost') return [['EC2', production ? '$2,194.80' : '$486.20'], ['EKS', production ? '$912.00' : '$228.00']];
  if (run.type === 'logs') return [['render-worker', production ? 'WARN · Insufficient cpu' : 'INFO · Worker ready']];
  return [['render-api', production ? '6/6 就绪' : '2/2 就绪'], ['render-worker', production ? '7/8 就绪 · 1 Pending' : '3/3 就绪'], ['render-cache', production ? '2/2 可用' : '1/1 可用']];
}

function paintRun(host, run) {
  host.innerHTML = '<div class="agent-label">◈ AIOps Agent</div><div class="trace"><strong>模拟执行 · ' +
    (run.type === 'cost' ? 'Cost Explorer' : run.type === 'logs' ? 'CloudWatch Logs' : 'EKS / ElastiCache') +
    '</strong><br>区域 ap-northeast-1 · 资源 Render</div>';
  for (const account of run.scope) {
    const status = run.status[account];
    const panel = document.createElement('details');
    panel.className = 'trace';
    panel.open = status === 'ok';
    panel.innerHTML = '<summary>' + esc(account) + ' · ' +
      ({ waiting: '查询中', ok: '查询成功', timeout: '查询超时', stopped: '已停止' }[status]) + '</summary>';
    if (status === 'ok') {
      panel.insertAdjacentHTML('beforeend', '<div class="table"><table><thead><tr><th>资源 / 服务</th><th>查询结果</th></tr></thead><tbody>' +
        evidence(run, account).map(row => '<tr>' + row.map(value => '<td>' + esc(value) + '</td>').join('') + '</tr>').join('') +
        '</tbody></table></div><small>模拟采集时间 · ' + esc(run.times[account]) + '</small>');
    }
    host.append(panel);
    if (status === 'timeout') host.append(button('重试 ' + account, () => executeRun(host, run, [account], true)));
  }
  const answer = document.createElement('div');
  answer.className = 'answer insight';
  answer.textContent = run.answer;
  host.append(answer);
  return answer;
}

function summarize(run) {
  const available = run.scope.filter(account => run.status[account] === 'ok');
  if (!available.length) return '当前没有可用证据。';
  const hasProduction = available.includes(accounts[1]);
  let conclusion;
  if (run.type === 'cost') conclusion = '本月 EC2 与 EKS 合计：' + available.map(account =>
    account + (account === accounts[1] ? ' $3,106.80' : ' $714.20')).join('；') + '。';
  else if (run.type === 'logs') conclusion = hasProduction
    ? 'PRD 的模拟调度事件显示 Insufficient cpu。建议核对节点可分配 CPU 和资源 requests。'
    : 'STG 的模拟日志显示 Worker Ready。';
  else conclusion = (hasProduction ? 'PRD render-worker 有 1 个 Pending Pod。' : '') +
    (available.includes(accounts[0]) ? 'STG 的 3 项资源均就绪。' : '') +
    (hasProduction ? '可以追问「只看生产，查这个 Pod 为什么 Pending」。' : '');
  return (available.length < run.scope.length ? '部分结果：其他账号缺少证据，暂不能完成跨账号比较。\n' : '') + conclusion;
}

async function executeRun(host, run, targets, retry = false) {
  if (busy) return;
  busy = true;
  stop = false;
  $('send').textContent = '■';
  $('send').title = '停止生成';
  run.answer = '';
  for (const account of targets) run.status[account] = 'waiting';
  paintRun(host, run);
  try {
    await Promise.all(targets.map(async account => {
      await pause(account === accounts[0] ? 500 : 1150);
      run.status[account] = stop ? 'stopped' : !retry && run.scope.length === 2 && account === accounts[1] ? 'timeout' : 'ok';
      run.times[account] = new Date().toLocaleString('zh-CN');
      paintRun(host, run);
    }));
    const node = paintRun(host, run);
    const text = '本地模型分析（模拟）\n' + summarize(run);
    for (let i = 0; i < text.length && !stop; i += 4) {
      run.answer = text.slice(0, i + 4);
      node.textContent = run.answer;
      await pause(16);
    }
    if (stop) node.textContent = run.answer += '\n已停止生成。';
    save();
  } finally {
    busy = false;
    $('send').textContent = '↑';
    $('send').title = '发送';
    sidebar();
  }
}

const renderWorkspace = render;
render = function () {
  renderWorkspace();
  const messages = current?.messages ?? [];
  messages.forEach((message, index) => {
    const host = $('feed').children[index];
    if (message.run) paintRun(host, message.run);
    if (message.clarification) paintClarification(host, message.clarification);
  });
};

function paintClarification(host, question) {
  host.className = 'trace';
  host.textContent = '你想查哪个 AWS 账号？';
  for (const [index, label] of ['wallpaper-stg', 'wallpaper-prd', '两个账号'].entries()) {
    host.append(button(label, () => {
      if (busy) return;
      current.pendingQuestion = question;
      $('input').value = index === 2 ? '两个账号' : accounts[index];
      send();
    }));
  }
}

send = async function () {
  if (busy) { stop = true; return; }
  const question = $('input').value.trim();
  if (!question) return;
  const pendingQuestion = current?.pendingQuestion;
  const combined = pendingQuestion ? pendingQuestion + ' ' + question : question;
  const scope = resolveScope(combined);
  if (!current) current = { title: question.slice(0, 28), messages: [] };
  if (!db.chats.includes(current)) {
    current.title = question.slice(0, 28);
    db.chats.unshift(current);
  }
  current.messages.push({ role: 'user', text: question });
  $('input').value = '';
  if (!scope.length) {
    current.pendingQuestion = combined;
    current.messages.push({ role: 'assistant', clarification: combined });
    render();
    save();
    return;
  }
  delete current.pendingQuestion;
  current.scope = scope;
  const type = /费用|成本|账单/.test(combined) ? 'cost' : /日志|原因|Pending/i.test(combined) ? 'logs' : 'resources';
  const run = { scope, type, status: {}, times: {}, answer: '' };
  current.messages.push({ role: 'assistant', run });
  render();
  await executeRun($('feed').lastElementChild, run, scope);
  $('feed').scrollTop = $('feed').scrollHeight;
};

$('send').onclick = send;
$('scope').onclick = () => {
  const picker = document.createElement('dialog');
  picker.innerHTML = '<strong>查询范围</strong>';
  for (const [label, scope] of [['自动识别账号', []], ...accounts.map(account => [account, [account]]), ['两个账号', accounts]]) {
    picker.append(button(label, () => {
      selectedScope = scope;
      $('scope').textContent = label + ' ⌄';
      picker.close();
    }));
  }
  picker.append(button('取消', () => picker.close()));
  picker.addEventListener('close', () => picker.remove(), { once: true });
  document.body.append(picker);
  picker.showModal();
};

render();
