// Deterministic minimization before sending context to the internal model.
// This is not a complete PII classifier or a substitute for network/IAM isolation.
export function modelText(value: unknown): string {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,"[REDACTED_AWS_KEY]")
    .replace(/Bearer\s+[A-Za-z0-9._~+\/-]+/gi,"Bearer [REDACTED]")
    .replace(/((?:password|secret|api[_-]?key|access[_-]?token)["']?\s*[:=]\s*["']?)[^\s,"'}]+/gi,"$1[REDACTED]")
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi,"[EMAIL]");
}
