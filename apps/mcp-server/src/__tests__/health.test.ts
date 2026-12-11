import { describe, it, expect } from "vitest";
import app from "../index.js";

describe("Health endpoint", () => {
  it("returns 200 with status ok", async () => {
    const response = await app.fetch(
      new Request("http://localhost/health")
    );
    expect(response.status).toBe(200);

    const body = await response.json();
    expect(body).toEqual({
      status: "ok",
      service: "engram-mcp-server",
      version: "0.2.0",
    });
  });

  it("returns 404 for unknown routes", async () => {
    const response = await app.fetch(
      new Request("http://localhost/nonexistent")
    );
    expect(response.status).toBe(404);
  });
});

describe("Public favicon", () => {
  it.each(["GET", "HEAD"])("redirects unauthenticated %s requests to the approved favicon", async (method) => {
    const response = await app.fetch(new Request("https://mcp.getengram.app/favicon.ico", { method }));

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("https://getengram.app/favicon.ico");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(response.headers.get("Strict-Transport-Security")).toContain("max-age=");
    expect(await response.text()).toBe("");
  });
});
