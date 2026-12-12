export const modules = {
  eks: { title: "集群状态", path: "/eks", permission: "EKS" },
  health: { title: "AWS Health", path: "/aws-health", permission: "Resource" },
  "cost-overview": { title: "成本概览", path: "/cost/overview", permission: "FinOps" },
  "cost-explorer": { title: "成本浏览器", path: "/cost/explorer", permission: "FinOps" },
  commitments: { title: "RI/SP 情况", path: "/cost/commitments", permission: "FinOps" },
  "unit-cost": { title: "单位成本", path: "/cost/unit", permission: "FinOps" },
  certificates: { title: "SSL 证书管理", path: "/certificates", permission: "Resource" },
  waf: { title: "WAF 管理器", path: "/waf", permission: "Resource" },
} as const;
export type ModuleName = keyof typeof modules;
export const accounts = ["wallpaper-prd", "wallpaper-stg"] as const;
