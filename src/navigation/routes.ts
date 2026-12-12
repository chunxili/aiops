import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import express from "express";
import { z } from "zod";
import { extractIdentity } from "../auth/identity.js";
import { moduleContent, moduleShell } from "./shell.js";

const bookmarkSchema = z.object({
  title: z.string().trim().min(1).max(200),
  url: z.string().trim().max(4096).url().refine((value) => {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password;
  }, "只支持不含登录凭据的 HTTP 或 HTTPS 链接").transform((value) => new URL(value).href),
  project: z.string().trim().min(1).max(100),
  environment: z.enum(["dev", "stg", "prd"]),
  service: z.string().trim().min(1).max(100),
  visibility: z.enum(["private", "public"]),
  tags: z.array(z.string().trim().min(1).max(40)).max(12).default([]),
});
type Input = z.infer<typeof bookmarkSchema>;
type Bookmark = Input & { id: string; owner: string; createdAt: string };
type Preferences = { favorites: string[]; recent: string[]; order: string[] };
type Data = { bookmarks: Bookmark[]; preferences: Record<string, Preferences> };
const demoUser = "navigation-demo";

export function registerNavigation(app: express.Express) {
  const directory = resolve(process.cwd(), "public/navigation");
  const path = resolve(process.env.NAVIGATION_DATA_FILE ?? ".navigation-data.json");
  const gateway = process.env.NAVIGATION_TRUST_KEYCLOAK_PROXY === "true";
  const demo = process.env.NAVIGATION_DEMO === "true" && !gateway && process.env.NODE_ENV !== "production";
  let data: Data = existsSync(path)
    ? JSON.parse(readFileSync(path, "utf8"))
    : { bookmarks: [], preferences: {} };
  if (demo && !data.preferences["user:" + demoUser] && !data.bookmarks.some((item) => item.owner === demoUser)) {
    const sample: { bookmarks: Input[]; favorites: number[]; recent: number[]; order: string[] } =
      JSON.parse(readFileSync(resolve(directory, "demo-bookmarks.json"), "utf8"));
    const bookmarks = sample.bookmarks.map((item, index) => ({
      ...bookmarkSchema.parse(item),
      id: "demo-" + index,
      owner: demoUser,
      createdAt: new Date().toISOString(),
    }));
    data.bookmarks.push(...bookmarks);
    data.preferences["user:" + demoUser] = {
      favorites: sample.favorites.map((index) => bookmarks[index].id),
      recent: sample.recent.map((index) => bookmarks[index].id),
      order: sample.order,
    };
  }

  function update(change: (draft: Data) => unknown) {
    const draft = structuredClone(data);
    const result = change(draft);
    const temporary = path + ".tmp";
    writeFileSync(temporary, JSON.stringify(draft), { mode: 0o600 });
    renameSync(temporary, path);
    data = draft;
    return result;
  }

  app.get("/navigation", (_req, res) => res.sendFile(resolve(directory, "index.html")));
  app.get("/agent-chat/demo", (req, res) => {
    if (!req.path.endsWith("/")) return res.redirect("/agent-chat/demo/");
    return res.send(moduleShell("Agent Chat", "/agent-chat/demo/", "/agent-chat/demo/content", req.originalUrl));
  });
  app.get("/agent-chat/demo/content", (_req, res) => res.send(moduleContent("Agent-Chat-Workspace.html", true)));
  app.get("/agent-chat/demo/:asset", (req, res) => {
    if (!["agent-workspace.css", "agent-workspace.js", "agent-query-flow.js", "agent-stream.js", "agent-module-chat.js", "agent-alert-context.js", "agent-persistence.js", "agent-governance.js"].includes(req.params.asset)) {
      return res.sendStatus(404);
    }
    return res.sendFile(resolve(req.params.asset));
  });
  app.use("/navigation/assets", express.static(directory, { index: false, dotfiles: "deny" }));

  const api = express.Router();
  api.use(express.json({ limit: "2mb" }));
  api.use((req, res, next) => {
    res.set("Cache-Control", "no-store");
    const sameOrigin = req.header("sec-fetch-site");
    if (req.method !== "GET" && sameOrigin && !["same-origin", "none"].includes(sameOrigin)) {
      res.status(403).json({ detail: "请从运维导航页面操作。" });
      return;
    }
    if (gateway && req.header("x-user-id")?.trim()) {
      res.locals.identity = extractIdentity(req);
      next();
    } else if (demo) {
      res.locals.identity = { userId: demoUser, username: "本地演示" };
      next();
    } else {
      res.status(401).json({ detail: "请通过已接入 Keycloak 的 AIOps 网关登录。" });
    }
  });

  const visible = (item: Bookmark, user: string) =>
    (demo || !item.id.startsWith("demo-")) && (item.visibility === "public" || item.owner === user);
  const preferences = (state: Data, user: string): Preferences =>
    state.preferences["user:" + user] ??= { favorites: [], recent: [], order: [] };

  api.get("/", (_req, res) => {
    const { userId, username } = res.locals.identity;
    const bookmarks = data.bookmarks.filter((item) => visible(item, userId));
    const ids = new Set(bookmarks.map((item) => item.id));
    const personal = preferences(data, userId);
    res.json({
      username,
      bookmarks: bookmarks.map(({ owner, ...item }) => ({ ...item, owned: owner === userId })),
      preferences: {
        ...personal,
        favorites: personal.favorites.filter((id) => ids.has(id)),
        recent: personal.recent.filter((id) => ids.has(id)),
      },
    });
  });

  function add(draft: Data, input: Input, user: string) {
    const duplicate = draft.bookmarks.some((item) =>
      item.owner === user && item.project.toLowerCase() === input.project.toLowerCase() &&
      item.environment === input.environment && item.url === input.url);
    if (duplicate) return false;
    draft.bookmarks.push({ ...input, id: randomUUID(), owner: user, createdAt: new Date().toISOString() });
    return true;
  }

  api.post("/bookmarks", (req, res) => {
    const input = bookmarkSchema.parse(req.body);
    const added = update((draft) => add(draft, input, res.locals.identity.userId));
    res.status(added ? 201 : 409).json(added ? { added } : { detail: "该项目和环境已收藏此链接。" });
  });

  api.post("/import", (req, res) => {
    const inputs = z.array(bookmarkSchema).min(1).max(2000).parse(req.body);
    let added = 0;
    update((draft) => {
      for (const input of inputs) {
        if (add(draft, input, res.locals.identity.userId)) added++;
      }
    });
    res.json({ added, skipped: inputs.length - added });
  });

  api.put("/bookmarks/:id", (req, res) => {
    const user = res.locals.identity.userId;
    const id = req.params.id;
    const item = data.bookmarks.find((entry) => entry.id === id && entry.owner === user);
    if (!item) return res.status(404).json({ detail: "书签不存在或无权编辑。" });
    const input = bookmarkSchema.parse(req.body);
    if (data.bookmarks.some((entry) => entry.id !== id && entry.owner === user &&
      entry.project.toLowerCase() === input.project.toLowerCase() &&
      entry.environment === input.environment && entry.url === input.url)) {
      return res.status(409).json({ detail: "该项目和环境已收藏此链接。" });
    }
    update((draft) => {
      const index = draft.bookmarks.findIndex((entry) => entry.id === id);
      draft.bookmarks[index] = { ...item, ...input };
    });
    res.json({ ok: true });
  });

  api.delete("/bookmarks/:id", (req, res) => {
    const { id } = req.params;
    if (!data.bookmarks.some((entry) => entry.id === id && entry.owner === res.locals.identity.userId)) {
      return res.status(404).json({ detail: "书签不存在或无权删除。" });
    }
    update((draft) => {
      draft.bookmarks = draft.bookmarks.filter((entry) => entry.id !== id);
      for (const personal of Object.values(draft.preferences)) {
        personal.favorites = personal.favorites.filter((entry) => entry !== id);
        personal.recent = personal.recent.filter((entry) => entry !== id);
      }
    });
    res.json({ ok: true });
  });

  api.put("/preferences/order", (req, res) => {
    const order = z.array(z.string().trim().min(1).max(100)).max(2000).parse(req.body);
    update((draft) => { preferences(draft, res.locals.identity.userId).order = [...new Set(order)]; });
    res.json({ ok: true });
  });

  api.put("/preferences/:action/:id", (req, res) => {
    const user = res.locals.identity.userId;
    const { action, id } = req.params;
    if (!["favorite", "visit"].includes(action) ||
      !data.bookmarks.some((item) => item.id === id && visible(item, user))) {
      return res.status(404).json({ detail: "书签不存在或不可访问。" });
    }
    const favorite = action === "favorite" ? z.object({ enabled: z.boolean() }).parse(req.body).enabled : false;
    update((draft) => {
      const personal = preferences(draft, user);
      if (action === "visit") personal.recent = [id, ...personal.recent.filter((entry) => entry !== id)].slice(0, 50);
      else personal.favorites = favorite
        ? [id, ...personal.favorites.filter((entry) => entry !== id)]
        : personal.favorites.filter((entry) => entry !== id);
    });
    res.json({ ok: true });
  });

  app.use("/api/navigation", api);
}
