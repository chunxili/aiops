import { expect, it } from "vitest";
import { createApp } from "../app/createApp.js";

it("keeps the home navigation and all module menus on every module page", async () => {
  const server = createApp().listen(0);
  try {
    const address = server.address(); if (!address || typeof address === "string") throw new Error("No port");
    const base = "http://127.0.0.1:" + address.port;
    const home = await fetch(base + "/", { headers: { Accept: "text/html" } }).then(r => r.text());
    expect(home).not.toContain('href="/operations"'); expect(home).toContain("SRCG AI Ops"); expect(home).toContain("运维导航");
    for (const [path, src] of [["/alert-center", "/alert-center/content"], ["/operations?run=task-1", "/agent-chat/demo/content?view=governance&run=task-1"], ["/agent-chat/demo/?alert=alert-1", "/agent-chat/demo/content?alert=alert-1"]]) {
      const html = await fetch(base + path).then(r => r.text());
      for (const label of ["运维服务", "运维导航", "Agent Chat", "SSL 证书管理", "WAF 管理器", "监控告警", "集群状态", "AWS Health", "告警中心", "成本分析", "成本概览", "成本浏览器", "RI/SP 情况", "单位成本", "管理后台"]) expect(html).toContain(label);
      expect(html).toContain(`src="${src.replaceAll("&", "&amp;")}"`);
      expect(html).toContain('<a class="module-item" href="/navigation">');
      expect(html.match(/aria-current="page"/g)).toHaveLength(1);
    }
    const alert = await fetch(base + "/alert-center/content").then(r => r.text());
    expect(alert).toContain('<base target="_top">'); expect(alert).toContain("body>aside{display:none!important}");
    expect(alert).toContain("RCA 报告发送配置");
    const chat = await fetch(base + "/agent-chat/demo/content").then(r => r.text());
    expect(chat).toContain("最近对话"); expect(chat).toContain("项目");
    expect(chat).not.toContain("body>aside{display:none!important}");
    expect((await fetch(base + "/health").then(r => r.json())).entrypoint).toBe("/api/agent/chat");
  } finally { server.close(); }
});
