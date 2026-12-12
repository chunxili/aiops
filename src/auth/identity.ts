import type express from "express";

export type UserIdentity = {
  userId: string;
  username: string;
  roles: string[];
  groups: string[];
  modulePermissions: string[];
};

export function extractIdentity(req: express.Request, requirePermissions = false): UserIdentity {
  return {
    userId: header(req, "x-user-id") ?? demoUser(req, requirePermissions) ?? "local-user",
    username: header(req, "x-user-name") ?? header(req, "x-user-id") ?? demoUser(req, requirePermissions) ?? "local-user",
    roles: splitHeader(req, "x-user-roles"),
    groups: splitHeader(req, "x-user-groups"),
    modulePermissions: splitHeader(req, "x-module-permissions", requirePermissions ? [] : [
      "Alert",
      "FinOps",
      "EKS",
      "Resource",
      "Log",
      "AIOps",
      "ServiceCatalog",
      "Delivery",
    ]),
  };
}

function demoUser(req: express.Request, trusted: boolean) {
  if (trusted || process.env.NAVIGATION_DEMO !== "true" || process.env.NODE_ENV === "production" || process.env.AIOPS_TRUST_KEYCLOAK_PROXY === "true") return undefined;
  const user = req.header("cookie")?.split(";").map(item => item.trim()).find(item => item.startsWith("aiops_demo_user="))?.slice("aiops_demo_user=".length);
  return user && ["local-user", "demo-alice", "demo-bob"].includes(user) ? user : undefined;
}

function header(req: express.Request, name: string): string | undefined {
  const value = req.header(name);
  return value && value.trim().length > 0 ? value.trim() : undefined;
}

function splitHeader(req: express.Request, name: string, fallback: string[] = []): string[] {
  const value = header(req, name);
  if (!value) {
    return fallback;
  }
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}
