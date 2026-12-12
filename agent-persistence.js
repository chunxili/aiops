// Only metadata is paged into the sidebar. Messages are fetched for the opened conversation.
(() => {
  const baseSend = send, baseRender = render;
  let user, loaded = false, poll, listAbort, listVersion = 0, openVersion = 0, listLoading = false, opening = false, olderLoading = false;
  let page = { total: 0, hasMore: false }, query = '', projectFilter = '', searchTimer;
  async function request(path = '', method = 'GET', body, signal) {
    const response = await fetch('/api/agent/workspace' + path, { method, cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal });
    if (!response.ok) { const error = await response.json().catch(() => ({})); throw new Error(error.detail || '个人工作空间请求失败（' + response.status + '）'); }
    return response.status === 204 ? null : response.json();
  }
  function failure(error) { if (error.name === 'AbortError') return; const node = document.createElement('p'); node.textContent = error.message; node.className = 'trace'; $('feed').append(node); }
  function listParams(cursor) {
    const params = new URLSearchParams({ limit: '20', q: query });
    if (projectFilter === '__personal__') params.set('unassigned', 'true');
    else if (projectFilter) params.set('project_id', projectFilter);
    if (cursor) params.set('cursor', cursor);
    return '?' + params;
  }
  function filters() {
    let select = $('history-project');
    if (!select) { select = document.createElement('select'); select.id = 'history-project'; select.setAttribute('aria-label', '历史项目筛选'); $('search').after(select); }
    select.replaceChildren();
    for (const project of [{ id: '', title: '全部项目' }, { id: '__personal__', title: '未分组会话' }, ...(db.projectRecords || [])]) {
      const option = document.createElement('option'); option.value = project.id; option.textContent = project.title; option.selected = project.id === projectFilter; select.append(option);
    }
    select.onchange = () => { projectFilter = select.value; loadList().catch(failure); };
  }
  async function loadList(append = false) {
    if (append && (listLoading || !page.hasMore)) return;
    listAbort?.abort(); listAbort = new AbortController();
    const version = ++listVersion; listLoading = true; sidebar();
    try {
      const data = await request(listParams(append ? page.nextCursor : undefined), 'GET', undefined, listAbort.signal);
      if (version !== listVersion) return;
      if (user && user.id !== data.user.id) { location.reload(); return; }
      user = data.user;
      const chats = append ? [...new Map([...db.chats, ...data.chats].map(chat => [chat.id, chat])).values()] : data.chats;
      db = { chats, projects: data.projects.map(project => project.title), projectRecords: data.projects };
      page = data.page; loaded = true; window.AgentWorkspace.loaded = true; filters(); profile(data);
      return data;
    } finally { if (version === listVersion) { listLoading = false; sidebar(); } }
  }
  function mergeMessages(old, latest) {
    const unique = new Map([...old, ...latest].filter(message => message.id).map(message => [message.id, message]));
    return [...unique.values()].sort((a,b) => BigInt(a.position) < BigInt(b.position) ? -1 : BigInt(a.position) > BigInt(b.position) ? 1 : a.role === b.role ? 0 : a.role === 'user' ? -1 : 1);
  }
  async function open(id, select = false) {
    const version = ++openVersion; opening = true; render();
    try {
      if (select) await request('/selection', 'POST', { id });
      const chat = await request('/conversations/' + encodeURIComponent(id) + '?limit=20');
      if (version !== openVersion) return;
      if (current?.id === id) {
        const old = current.messages.filter(message => message.id && BigInt(message.position) < BigInt(chat.messages[0]?.position || '0'));
        if (old.length) { chat.messages = mergeMessages(old, chat.messages); chat.messagesPage = current.messagesPage; }
      }
      current = chat;
    } finally { if (version === openVersion) { opening = false; render(); } }
  }
  async function refresh(id = current?.id) {
    clearTimeout(poll);
    const data = await loadList(); if (!data) return;
    const selected = id || data.selectedId;
    if (selected) await open(selected); else { current = null; render(); }
    if (current?.running) poll = setTimeout(() => { if (!busy) refresh().catch(failure); }, 1200);
  }
  async function older() {
    if (busy || opening || olderLoading || !current?.messagesPage?.hasMore) return;
    const id = current.id, version = openVersion, before = current.messagesPage.before;
    olderLoading = true; render();
    let anchor;
    try {
      const chat = await request('/conversations/' + encodeURIComponent(id) + '?limit=20&before=' + encodeURIComponent(before));
      if (current?.id !== id || version !== openVersion) return;
      anchor = { top: $('feed').scrollTop, height: $('feed').scrollHeight };
      current.messages = mergeMessages(chat.messages, current.messages); current.messagesPage = chat.messagesPage;
    } finally { olderLoading = false; render(); if (anchor) $('feed').scrollTop = anchor.top + $('feed').scrollHeight - anchor.height; }
  }
  async function ensureChat(chat) {
    if (!loaded) throw new Error('个人工作空间还未加载');
    if (!chat.id) {
      const id = chat.platformId || crypto.randomUUID();
      const project = db.projectRecords.find(project => project.id === chat.projectId || project.title === chat.project);
      await request('/conversations', 'POST', { id, title: chat.title || '新对话', ...(project ? { projectId: project.id } : {}), ...(chat.alertId ? { alertId: chat.alertId } : {}) });
      chat.id = id; chat.platformId = id;
    }
    await request('/selection', 'POST', { id: chat.id });
  }
  async function create(project) {
    if (busy || opening || !loaded) return;
    const chat = { title: '新对话', messages: [], projectId: project?.id, project: project?.title };
    await ensureChat(chat); await refresh(chat.id); selectedScope = [];
  }
  function profile(data) {
    const host = document.querySelector('.profile'); host.replaceChildren();
    const label = document.createElement('div'); label.textContent = data.user.name + ' · 个人历史 / PostgreSQL 保存'; host.append(label);
    if (data.demo) {
      const select = document.createElement('select'); select.setAttribute('aria-label', '演示用户');
      for (const id of ['local-user', 'demo-alice', 'demo-bob']) { const option = document.createElement('option'); option.value = id; option.textContent = id + '（模拟身份）'; option.selected = id === data.user.id; select.append(option); }
      select.disabled = busy || opening;
      select.onchange = async () => { if (busy || opening) return; try { await request('/demo-user', 'POST', { user: select.value }); location.reload(); } catch (error) { failure(error); } };
      host.append(select);
    }
  }
  sidebar = function () {
    $('projects').replaceChildren();
    for (const project of db.projectRecords || []) {
      const row = document.createElement('div');
      row.append(button('▱ ' + project.title, () => { projectFilter = project.id; filters(); loadList().catch(failure); }));
      row.append(button('项目内新对话', () => create(project).catch(failure)));
      row.append(button('重命名', async () => { if (busy) return; const title = prompt('项目名称', project.title)?.trim(); if (!title) return; try { await request('/projects/' + encodeURIComponent(project.id), 'PATCH', { title }); await refresh(); } catch (error) { failure(error); } }));
      row.append(button('移除项目', async () => { if (busy || !confirm('移除项目分组？对话将保留在个人历史中。')) return; try { await request('/projects/' + encodeURIComponent(project.id), 'DELETE'); if (projectFilter === project.id) projectFilter = ''; await refresh(); } catch (error) { failure(error); } }));
      $('projects').append(row);
    }
    $('history').replaceChildren(...db.chats.map(chat => {
      const node = button((chat.project ? '[' + chat.project + '] ' : '') + chat.title, async () => { if (busy) return; try { await open(chat.id, true); selectedScope = []; } catch (error) { failure(error); } });
      if (chat.matchedQuestion) { const preview = document.createElement('small'); preview.textContent = '匹配提问：' + chat.matchedQuestion; node.append(preview); }
      if (chat.id === current?.id) node.classList.add('active'); return node;
    }));
    const status = document.createElement('small'); status.id = 'history-count'; status.textContent = listLoading ? '正在查询历史…' : '已加载 ' + db.chats.length + ' / ' + page.total + ' 个会话' + (!db.chats.length ? ' · 暂无匹配结果' : ''); $('history').append(status);
    if (page.hasMore) { const more = button('加载更多会话', () => loadList(true).catch(failure)); more.id = 'history-more'; more.disabled = listLoading; $('history').append(more); }
  };
  render = function () {
    baseRender();
    const userSelector = document.querySelector('.profile select'); if (userSelector) userSelector.disabled = busy || opening;
    $('input').disabled = !loaded || opening || Boolean(current?.running && !busy);
    if (current?.id && !current.alertId && current.messagesPage?.hasMore) { const more = button(olderLoading ? '正在加载更早消息…' : '加载更早消息', () => older().catch(failure)); more.id = 'messages-more'; more.disabled = busy || opening || olderLoading; $('feed').prepend(more); }
    let actions = $('workspace-actions');
    if (!actions) { actions = document.createElement('div'); actions.id = 'workspace-actions'; document.querySelector('main header').append(actions); }
    actions.replaceChildren(); if (!current?.id) return;
    actions.append(button('重命名对话', async () => { if (busy) return; const title = prompt('对话名称', current.title)?.trim(); if (!title) return; try { await request('/conversations/' + encodeURIComponent(current.id), 'PATCH', { title }); await refresh(); } catch (error) { failure(error); } }));
    const move = document.createElement('select'); move.setAttribute('aria-label', '所属项目'); move.disabled = busy || opening;
    for (const project of [{ id: '', title: '个人对话' }, ...(db.projectRecords || [])]) { const option = document.createElement('option'); option.value = project.id; option.textContent = project.title; option.selected = project.id === (current.projectId || ''); move.append(option); }
    move.onchange = async () => { try { await request('/conversations/' + encodeURIComponent(current.id), 'PATCH', { projectId: move.value || null }); await refresh(); } catch (error) { failure(error); } }; actions.append(move);
  };
  send = async function () { if (!loaded || opening) return; const stopping = busy; await baseSend(); if (!stopping) try { await refresh(current?.id); } catch (error) { failure(error); } };
  $('send').onclick = () => send(); $('new').onclick = () => create().catch(failure);
  $('add').onclick = async () => { if (busy || !loaded) return; const title = prompt('项目名称')?.trim(); if (!title) return; try { await request('/projects', 'POST', { title }); await refresh(); } catch (error) { failure(error); } };
  $('search').placeholder = '搜索会话标题或提问'; $('search').maxLength = 100;
  $('search').oninput = () => { clearTimeout(searchTimer); searchTimer = setTimeout(() => { query = $('search').value.trim(); loadList().catch(failure); }, 250); };
  window.AgentWorkspace = { loaded: false, ensureChat, refresh };
  $('input').disabled = true;
  loadList().then(async data => {
    if (!data) return;
    const alertId = new URLSearchParams(location.search).get('alert');
    if (alertId) {
      const matches = await request('?limit=1&alert_id=' + encodeURIComponent(alertId));
      let chat = matches.chats[0];
      if (!chat) { const project = await request('/projects', 'POST', { title: '告警调查' }); chat = { title: '告警 RCA · ' + alertId.slice(0, 8), alertId, projectId: project.id, messages: [] }; await ensureChat(chat); await loadList(); }
      await open(chat.id);
    } else if (data.selectedId) await open(data.selectedId);
    else render();
    if (current?.running) poll = setTimeout(() => { if (!busy) refresh().catch(failure); }, 1200);
  }).catch(failure).finally(() => { $('input').disabled = !loaded || opening || Boolean(current?.running); });
})();
