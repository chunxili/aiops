import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { z } from "zod";

const packSchema = z.object({
  version: z.string().regex(/^v\d+$/),
  domains: z.array(z.object({
    id: z.enum(["incident", "database", "change_review", "noise"]),
    title: z.string().min(1), permission: z.enum(["AIOps", "Resource", "Alert"]),
    initial: z.array(z.string().regex(/^query_[a-z_]+$/)).min(1),
    supplements: z.array(z.string().regex(/^query_[a-z_]+$/)),
    instructions: z.array(z.string().min(1)).min(1),
  }).strict()).min(1),
}).strict();
export function knowledgePack(version = process.env.AIOPS_KNOWLEDGE_VERSION ?? "v1") {
  if (!/^v\d+$/.test(version)) throw new Error("知识包版本无效");
  const source = readFileSync(resolve("knowledge", version, "pack.json"), "utf8");
  const pack = packSchema.parse(JSON.parse(source));
  if (pack.version !== version || new Set(pack.domains.map(d => d.id)).size !== 4) throw new Error("知识包版本或领域不完整");
  const cases = readFileSync(resolve("knowledge", version, "cases.json"), "utf8");
  z.array(z.record(z.unknown())).min(1).max(30).parse(JSON.parse(cases));
  return { ...pack, sha256: createHash("sha256").update(source).update(cases).digest("hex") };
}
export type InvestigationKind = ReturnType<typeof knowledgePack>["domains"][number]["id"];
