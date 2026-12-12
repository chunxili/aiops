import { evaluateSuite } from "../agent/evaluation.js";
const result = await evaluateSuite({ userId: "offline-evaluation", username: "offline-evaluation", roles: [], groups: [], modulePermissions: ["AIOps","Alert","EKS","Log","Resource"] });
console.log(JSON.stringify(result,null,2));
if (!result.total || result.passed !== result.total) process.exitCode = 1;
