import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const escape = (value: string) => value.replace(/[&<>"']/g, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[character]!));

export function moduleShell(title: string, route: string, content: string, originalUrl: string) {
  const home = readFileSync(resolve("public/navigation/index.html"), "utf8");
  const start = home.indexOf('<aside class="platform-sidebar"');
  let sidebar = home.slice(start, home.indexOf("</aside>", start) + 8);
  sidebar = sidebar.replace(/<span class="module-item current-module" aria-current="page">([\s\S]*?)<\/span><\/li>/,
    '<a class="module-item" href="/navigation">$1</a></li>');
  sidebar = sidebar.replace(`<a class="module-item" href="${route}">`, `<a class="module-item current-module" aria-current="page" href="${route}">`);
  const query = originalUrl.includes("?") ? originalUrl.slice(originalUrl.indexOf("?")) : "";
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escape(title)} · SRCG AI Ops</title><link rel="stylesheet" href="/navigation/assets/style.css">
<style>html,body{height:100%}.layout{height:100vh;overflow:hidden}.platform-content{display:flex;flex-direction:column;min-height:0}iframe{width:100%;flex:1;min-height:0;border:0;background:#f5f7fa}@media(max-width:700px){.layout{display:flex;flex-direction:column}.platform-sidebar{height:auto;flex:none}.platform-content{flex:1}}</style></head>
<body><div class="layout">${sidebar}<div class="platform-content"><header class="top"><div class="breadcrumb"><a href="/navigation">首页</a><span>›</span><strong>${escape(title)}</strong></div><span>本地演示</span></header>
<iframe title="${escape(title)}模块" src="${escape(content + query)}"></iframe></div></div></body></html>`;
}

export function moduleContent(path: string, keepSidebar = false) {
  const html = readFileSync(resolve(path), "utf8");
  const embedded = keepSidebar ? "" : '<style>body{display:block!important}body>aside{display:none!important}body>main{width:100%;min-width:0}</style>';
  return html.replace("<body>", '<base target="_top">' + embedded + "<body>");
}
