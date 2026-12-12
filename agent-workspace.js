const $ = id => document.getElementById(id);
const esc = value => String(value).replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
let db = { projects: [], chats: [] }, current = null, busy = false, stop = false;
let save = () => {}; // Backend owns messages and analysis results; never import shared browser history.
const prompts = ['prd render-worker 状态','两个账号本月费用','查询 prd AWS Health','查询 stg WAF 黑名单'];
function button(text, action) { const node = document.createElement('button'); node.className = 'nav'; node.textContent = text; node.onclick = action; return node; }
function bind() { $('feed').querySelectorAll('[data-q]').forEach(node => node.onclick = () => { $('input').value = node.dataset.q; $('input').focus(); }); }
function sidebar() {
  $('projects').replaceChildren(...db.projects.map(project => button('▱ ' + project, () => { if (busy) return; current = { title: '新对话', project, messages: [] }; render(); })));
  $('history').replaceChildren(...db.chats.filter(chat => chat.title.includes($('search').value)).map(chat => button(chat.title, () => { if (busy) return; current = chat; render(); })));
}
function render() {
  sidebar(); $('projectTitle').textContent = current?.project || '个人对话'; $('feed').replaceChildren();
  if (!current?.messages.length) {
    $('feed').innerHTML = '<div class="welcome"><div class="agent-label">◈ AIOps Agent</div><h1>从一个问题，了解你的云资源。</h1><p>个人历史与项目由后端按用户保存。</p><div class="cards">' + prompts.map(question => '<button data-q="' + esc(question) + '">' + esc(question) + '</button>').join('') + '</div></div>'; bind(); return;
  }
  for (const message of current.messages) { const node = document.createElement('div'); node.className = message.role === 'user' ? 'user' : 'answer'; node.textContent = message.text || ''; $('feed').append(node); }
}
async function send() {}
$('input').onkeydown = event => { if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); if (!busy) send(); } };
$('send').onclick = () => send();
$('new').onclick = () => { if (busy) return; current = null; render(); };
$('search').oninput = sidebar;
render();
