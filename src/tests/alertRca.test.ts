import { expect, it, vi } from "vitest";
import { createApp } from "../app/createApp.js";

it("routes alert RCA through the shared agent without creating a change or calling Holmes", async () => {
  vi.stubEnv("MODEL_PROVIDER", "mock");
  vi.stubEnv("HOLMESGPT_BASE_URL", "http://holmes.test");
  const originalFetch = globalThis.fetch;
  const holmes = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    if (String(url).startsWith("http://holmes.test")) {
      expect(JSON.parse(String(init?.body)).ask).toContain("扩容");
      return new Response(JSON.stringify({ analysis: "Capacity evidence requires validation." }));
    }
    return originalFetch(url, init);
  });
  const server = createApp().listen(0);
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No test port");
    const response = await originalFetch(`http://127.0.0.1:${address.port}/api/alerts/rca`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "集群异常，需要扩容吗" }),
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.delivery_change_id).toBeUndefined();
    expect(body.rca_report.status).toBe("insufficient_evidence");
    expect(body.answer).toContain("缺失证据");
    expect(holmes.mock.calls.some(([url]) => String(url).startsWith("http://holmes.test"))).toBe(false);
  } finally {
    server.close();
    holmes.mockRestore();
    vi.unstubAllEnvs();
  }
});
