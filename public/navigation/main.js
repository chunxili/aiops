const byId = (id) => document.getElementById(id);
const status = byId("status");
const form = byId("bookmark-form");
const importer = byId("import-form");
const reorder = byId("reorder");
const filters = ["search", "environment", "service", "visibility"].map(byId);
const compactViewport = matchMedia("(max-width: 700px)");
const platformNav = document.querySelector(".mobile-nav");
const fitPlatformNav = () => { platformNav.open = !compactViewport.matches; };
fitPlatformNav();
compactViewport.addEventListener("change", fitPlatformNav);
const knownServices = ["Grafana", "Prometheus", "Argo CD", "Alertmanager", "CloudWatch", "Kibana", "Jenkins", "其他"];
let state;
let project = "";
let editing = "";
let order = [];

function make(tag, label = "", className = "") {
  const element = document.createElement(tag);
  element.textContent = label;
  element.className = className;
  return element;
}
function button(label, action, className = "") {
  const element = make("button", label, className);
  element.type = "button";
  element.addEventListener("click", action);
  return element;
}
async function api(path = "", method = "GET", body) {
  const response = await fetch("/api/navigation" + path, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) {
    let message = result.detail;
    try { message = JSON.parse(message)[0].message; } catch { /* plain API message */ }
    throw new Error(message || "请求失败");
  }
  return result;
}
async function refresh(message = "") {
  state = await api();
  byId("account").textContent = state.username;
  if (project && !state.bookmarks.some((item) => item.project === project)) project = "";
  render(message);
}
async function modify(path, method, body, message) {
  try {
    await api(path, method, body);
    await refresh(message);
  } catch (error) {
    status.textContent = error.message;
  }
}
function projects() {
  const names = new Set(state.bookmarks.map((item) => item.project));
  return [...state.preferences.order.filter((name) => names.delete(name)), ...[...names].sort((a, b) => a.localeCompare(b))];
}
function populate(id, values) {
  byId(id).replaceChildren(...values.map((value) => new Option(value, value)));
}
function render(message = "") {
  if (!state) return;
  const names = projects();
  const { bookmarks, preferences } = state;
  const services = [...new Set(bookmarks.map((item) => item.service))].sort();
  const [search, environment, service, visibility] = filters.map((filter) => filter.value);
  populate("project-options", names);
  populate("service-options", [...new Set([...knownServices, ...services])]);
  byId("service").replaceChildren(new Option("全部服务", ""), ...services.map((name) => new Option(name)));
  byId("service").value = services.includes(service) ? service : "";
  order = [...order.filter((name) => names.includes(name)), ...names.filter((name) => !order.includes(name))];
  renderOrder();
  const projectFilter = byId("projects");
  projectFilter.replaceChildren(new Option("全部项目", ""), ...names.map((name) => new Option(name, name)));
  projectFilter.value = project;

  const terms = search.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const visible = bookmarks.filter((item) => {
    const text = [item.title, item.url, item.project, item.service, ...item.tags].join(" ").toLowerCase();
    return (!project || item.project === project) &&
      (!byId("owned").checked || item.owned) &&
      (!environment || item.environment === environment) &&
      (!byId("service").value || item.service === service) &&
      (!visibility || item.visibility === visibility) &&
      terms.every((term) => text.includes(term));
  });
  status.textContent = message || (visible.length ? visible.length + " 个书签" : "");
  const visibleById = new Map(visible.map((item) => [item.id, item]));
  for (const [id, items, empty] of [
    ["favorites", preferences.favorites, "暂无符合条件的收藏"],
    ["recent", preferences.recent, "暂无符合条件的浏览记录"],
  ]) {
    const entries = items.map((item) => visibleById.get(item)).filter(Boolean);
    byId(id).replaceChildren(entries.length ? cards(entries, true) : make("p", empty, "panel-empty"));
  }
  const results = byId("results");
  results.replaceChildren();
  if (!visible.length) {
    results.append(make("div", bookmarks.length ? "没有符合条件的书签。" : "还没有书签。可添加一个链接，或导入浏览器书签。", "empty"));
  } else if (project) {
    results.append(cards(visible));
  } else {
    for (const name of names) {
      const entries = visible.filter((item) => item.project === name);
      if (!entries.length) continue;
      const group = make("section", "", "group");
      const heading = make("h3", name);
      heading.append(make("span", String(entries.length), "project-count"));
      group.append(heading, cards(entries));
      results.append(group);
    }
  }
}
function cards(entries, compact = false) {
  const grid = make("div", "", "cards");
  for (const item of entries) {
    const selected = state.preferences.favorites.includes(item.id);
    const entry = make("article", "", "card");
    const top = make("div", "", "card-top");
    const title = make("div", "", "card-title");
    const link = make("a", item.title);
    link.href = item.url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    const recordVisit = () => modify("/preferences/visit/" + item.id, "PUT");
    link.addEventListener("click", recordVisit);
    link.addEventListener("auxclick", (event) => { if (event.button === 1) recordVisit(); });
    if (compact) {
      const icon = make("span", item.service.slice(0, 2).toUpperCase(), "service-icon");
      icon.setAttribute("aria-hidden", "true");
      link.className = "quick-link";
      link.title = item.project + " · " + item.title + " · " + new URL(item.url).host;
      link.replaceChildren(icon, make("span", item.title, "quick-label"));
      grid.append(link);
      continue;
    }
    title.append(link, make("span", new URL(item.url).host, "domain"));
    const star = button(selected ? "★" : "☆", () =>
      modify("/preferences/favorite/" + item.id, "PUT", { enabled: !selected }), "favorite");
    star.setAttribute("aria-label", selected ? "取消收藏 " + item.title : "收藏 " + item.title);
    star.setAttribute("aria-pressed", String(selected));
    top.append(make("span", item.service.slice(0, 2).toUpperCase(), "service-icon"), title, star);

    const meta = make("div", "", "meta");
    meta.append(make("span", item.environment.toUpperCase(), "pill " + item.environment),
      make("span", item.service, "pill"), make("span", item.visibility === "public" ? "公开" : "私有", "pill"));
    for (const tag of item.tags) meta.append(make("span", "#" + tag, "pill"));

    const actions = make("div", "", "card-actions");
    actions.append(button("复制链接", async () => {
      try { await navigator.clipboard.writeText(item.url); status.textContent = "已复制链接。"; }
      catch { status.textContent = "无法访问剪贴板，可从书签标题复制链接地址。"; }
    }));
    if (item.owned) {
      actions.append(button("编辑", () => edit(item)), button("删除", () => {
        if (window.confirm("删除「" + item.title + "」？")) modify("/bookmarks/" + item.id, "DELETE", undefined, "已删除书签。");
      }));
    }
    const menu = make("details", "", "entry-menu");
    const trigger = make("summary", "⋯");
    trigger.setAttribute("aria-label", item.title + "的更多操作");
    menu.append(trigger, actions);
    entry.append(top, meta, menu);
    grid.append(entry);
  }
  return grid;
}
function edit(item = {}, focus = true) {
  editing = item.id || "";
  form.reset();
  byId("editor-title").textContent = editing ? "编辑书签" : "添加书签";
  form.querySelector(".error").textContent = "";
  const values = { title: "", url: "", project, environment: "dev", service: "", visibility: "private", ...item, tags: (item.tags || []).join(", ") };
  for (const field of form.querySelectorAll("[name]")) field.value = values[field.name];
  if (focus) showTool("editor", form.elements.title);
}
async function submit(control, action) {
  const errorBox = control.querySelector(".error");
  const submitButton = control.querySelector('button[type="submit"]');
  errorBox.textContent = "";
  submitButton.disabled = true;
  try { await action(Object.fromEntries(new FormData(control))); }
  catch (error) { errorBox.textContent = error.message; }
  finally { submitButton.disabled = false; }
}
form.addEventListener("submit", (event) => {
  event.preventDefault();
  submit(form, async (values) => {
    values.tags = [...new Set(values.tags.split(/[,，]/).map((tag) => tag.trim()).filter(Boolean))];
    await api(editing ? "/bookmarks/" + editing : "/bookmarks", editing ? "PUT" : "POST", values);
    edit({}, false);
    await refresh("已保存书签。").catch((error) => { status.textContent = error.message; });
  });
});

function usableUrl(value) {
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && url.href.length <= 4096 ? url : null;
  } catch { return null; }
}
function inferredService(url, title) {
  const text = url.hostname + " " + title;
  return knownServices.find((name) => name !== "其他" &&
    text.toLowerCase().replaceAll(/[^a-z0-9]/g, "").includes(name.toLowerCase().replaceAll(" ", "")));
}
importer.addEventListener("submit", (event) => {
  event.preventDefault();
  submit(importer, async ({ file, project: fallbackProject, environment, service }) => {
    if (file.size > 5_000_000) throw new Error("请选择小于 5 MB 的书签文件。");
    const template = document.createElement("template");
    template.innerHTML = await file.text();
    const links = [...template.content.querySelectorAll("a[href]")];
    const entries = links.flatMap((link) => {
      const url = usableUrl(link.getAttribute("href"));
      if (!url) return [];
      const title = (link.textContent.trim() || url.host).slice(0, 200);
      const list = link.closest("dl");
      const heading = list?.previousElementSibling;
      const folder = (heading?.matches("h3") ? heading : heading?.querySelector("h3"))?.textContent.trim();
      const savedEnvironment = link.dataset.environment;
      return [{
        title, url: url.href,
        project: (link.dataset.project || folder || fallbackProject).slice(0, 100),
        environment: ["dev", "stg", "prd"].includes(savedEnvironment) ? savedEnvironment : environment,
        service: (link.dataset.service || inferredService(url, title) || service).slice(0, 100),
        visibility: "private",
        tags: (link.dataset.tags || "").split(",").map((tag) => tag.trim().slice(0, 40)).filter(Boolean).slice(0, 12),
      }];
    });
    if (!entries.length) throw new Error("文件中没有可导入的 HTTP 或 HTTPS 链接。");
    if (entries.length > 2000) throw new Error("每次最多导入 2000 个书签。");
    const { added, skipped } = await api("/import", "POST", entries);
    importer.elements.file.value = "";
    await refresh("已导入 " + added + " 个书签，跳过 " + (skipped + links.length - entries.length) + " 个重复或无效链接。")
      .catch((error) => { status.textContent = error.message; });
  });
});

byId("export").addEventListener("click", () => {
  const owned = state.bookmarks.filter((item) => item.owned);
  if (!owned.length) {
    importer.querySelector(".error").textContent = "没有自己添加的书签可导出。";
    return;
  }
  const lines = ["<DL><p>"];
  for (const name of projects()) {
    const entries = owned.filter((item) => item.project === name);
    if (!entries.length) continue;
    lines.push("<DT>" + make("h3", name).outerHTML, "<DL><p>");
    for (const item of entries) {
      const link = make("a", item.title);
      link.href = item.url;
      Object.assign(link.dataset, { project: item.project, environment: item.environment, service: item.service, tags: item.tags.join(",") });
      lines.push("<DT>" + link.outerHTML);
    }
    lines.push("</DL><p>");
  }
  lines.push("</DL><p>");
  const content = '<!DOCTYPE NETSCAPE-Bookmark-file-1>\n<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">\n<TITLE>AIOps Bookmarks</TITLE>\n<H1>AIOps Bookmarks</H1>\n' + lines.join("\n");
  const address = URL.createObjectURL(new Blob([content], { type: "text/html;charset=utf-8" }));
  const download = make("a");
  download.href = address;
  download.download = "aiops-bookmarks.html";
  download.click();
  setTimeout(() => URL.revokeObjectURL(address), 1000);
});

function renderOrder(focusIndex, description) {
  const list = byId("order-list");
  byId("save-order").disabled = order.length < 2;
  list.replaceChildren(...order.map((name, index) => {
    const row = make("div", "", "order-row");
    row.append(make("span", name));
    for (const [offset, label] of [[-1, "上移"], [1, "下移"]]) {
      const move = button(label, () => {
        const next = index + offset;
        [order[index], order[next]] = [order[next], order[index]];
        renderOrder(next, label);
      });
      move.disabled = !order[index + offset];
      move.setAttribute("aria-label", label + " " + name);
      row.append(move);
    }
    return row;
  }));
  if (!order.length) list.append(make("p", "添加书签后可调整项目顺序。", "panel-empty"));
  if (focusIndex !== undefined) {
    const controls = [...list.children[focusIndex].querySelectorAll("button")];
    (controls.find((control) => !control.disabled && control.textContent === description) ||
      controls.find((control) => !control.disabled))?.focus();
  }
}
byId("save-order").addEventListener("click", async (event) => {
  const control = event.currentTarget;
  control.disabled = true;
  try {
    await api("/preferences/order", "PUT", order);
    reorder.querySelector(".error").textContent = "";
    await refresh("已保存项目顺序。").catch((error) => { status.textContent = error.message; });
  } catch (error) { reorder.querySelector(".error").textContent = error.message; }
  finally { control.disabled = order.length < 2; }
});

byId("projects").addEventListener("change", (event) => {
  project = event.currentTarget.value;
  if (!editing) form.elements.project.value = project;
  importer.elements.project.value = project;
  render();
});
for (const filter of [...filters, byId("owned")]) filter.addEventListener("input", () => render());
document.addEventListener("keydown", (event) => {
  if (event.key === "/" && !event.target.matches("input, textarea, select, [contenteditable]")) {
    event.preventDefault();
    byId("search").focus();
  }
});
byId("reset-editor").addEventListener("click", () => edit());
const toolControls = [...document.querySelectorAll('button[aria-haspopup="dialog"]')];
function showTool(id, focusTarget) {
  const panel = byId(id);
  if (!panel.open) panel.showModal();
  (focusTarget ?? panel.querySelector(".close-panel")).focus();
}
for (const control of toolControls) {
  const id = control.getAttribute("aria-controls");
  const panel = byId(id);
  control.addEventListener("click", () => {
    if (id === "editor") edit();
    else showTool(id);
  });
  panel.querySelector(".close-panel").addEventListener("click", () => panel.close());
}

const destination = JSON.stringify(location.origin + "/navigation");
byId("bookmarklet").href = "javascript:(()=>{const target=" + destination +
  "+'#'+new URLSearchParams({url:location.href,title:document.title});window.open(target,'_blank','noopener,noreferrer')})()";
byId("bookmarklet").addEventListener("click", (event) => {
  event.preventDefault();
  importer.querySelector(".error").textContent = "请把链接拖到浏览器书签栏，再从要收藏的网页点击它。";
});

const writeControls = [form.querySelector('[type="submit"]'), importer.querySelector('[type="submit"]'), byId("export"), byId("save-order")];
for (const control of writeControls) control.disabled = true;
refresh().then(() => {
  for (const control of writeControls.slice(0, -1)) control.disabled = false;
  const capture = new URLSearchParams(location.hash.slice(1));
  const url = usableUrl(capture.get("url"));
  if (location.hash) history.replaceState(null, "", location.pathname + location.search);
  if (url) {
    const title = (capture.get("title")?.trim() || url.hostname).slice(0, 200);
    edit({ title, url: url.href, service: inferredService(url, title) || "" });
  } else if (capture.has("url")) status.textContent = "只支持收藏 HTTP 或 HTTPS 网页。";
}).catch((error) => {
  status.textContent = error.message;
});
