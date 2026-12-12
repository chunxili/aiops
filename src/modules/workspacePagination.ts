import { createHash } from "node:crypto";
import { z } from "zod";
import { ModuleError } from "./store.js";
export const historyQuery = z.object({ limit:z.coerce.number().int().min(1).max(50).default(20),q:z.string().trim().max(100).default(""),project_id:z.string().min(1).max(100).optional(),unassigned:z.enum(["true","false"]).optional(),cursor:z.string().min(1).max(1500).optional(),alert_id:z.string().min(1).max(100).optional() }).strict().refine(value=>!(value.project_id && value.unassigned==="true"),"不能同时筛选项目和未分组会话");
export type HistoryQuery = z.infer<typeof historyQuery>;
export const messageQuery = z.object({limit:z.coerce.number().int().min(1).max(50).default(20),before:z.string().regex(/^[1-9]\d{0,18}$/).refine(value=>/^[1-9]\d{0,18}$/.test(value)&&BigInt(value)<=9223372036854775807n).optional()}).strict();
export function cursorScope(owner:string,query:HistoryQuery) { return createHash("sha256").update(JSON.stringify([owner,query.q,query.project_id??null,query.unassigned==="true",query.alert_id??null])).digest("hex"); }
export function decodeCursor(cursor:string|undefined,scope:string) {
  if(!cursor) return undefined;
  try { const value=z.object({time:z.string().datetime().refine(value=>Number(value.slice(0,4))>=1),id:z.string().min(1).max(100),scope:z.literal(scope)}).strict().parse(JSON.parse(Buffer.from(cursor,"base64url").toString("utf8"))); return value; }
  catch { throw new ModuleError("分页游标无效或搜索条件已变化，请从第一页重新加载",422); }
}
export function encodeCursor(time:string,id:string,scope:string) { return Buffer.from(JSON.stringify({time,id,scope})).toString("base64url"); }
