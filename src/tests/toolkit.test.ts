import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SpicrawlToolkit } from "../index.js";
import { mockFetch, sentBody } from "./helpers.js";

const API = "https://api.spicrawl.com/v1";
const GUARDED = [
  "spicrawl_batch_cancel",
  "spicrawl_monitor_delete",
  "spicrawl_webhook_create",
  "spicrawl_webhook_delete",
  "spicrawl_webhook_rotate_secret",
  "spicrawl_session_context",
  "spicrawl_session_release",
  "spicrawl_session_delete",
];

function ok(body: string, headers: Record<string, string> = {}): Response {
  return new Response(body, {
    status: 200,
    headers: { "content-type": "application/json", ...headers },
  });
}

function run(name: string, args: Record<string, unknown>) {
  const tools = new SpicrawlToolkit({ includeDestructive: true }).getTools();
  return tools.find((t) => t.name === name)!.invoke(args);
}

beforeEach(() => {
  vi.stubEnv("SPICRAWL_API_KEY", "spicrawl_test_unit");
  vi.stubEnv("SPICRAWL_BASE_URL", "");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("SpicrawlToolkit", () => {
  it("leaves guarded tools out unless asked", () => {
    const names = (includeDestructive: boolean) =>
      new SpicrawlToolkit({ includeDestructive }).getTools().map((t) => t.name);
    const all = names(true);
    expect(all).toHaveLength(46);
    expect(new Set(all).size).toBe(46);
    expect(names(false)).toEqual(all.filter((n) => !GUARDED.includes(n)));
  });

  it("reads batch results as JSON Lines with the header cursor", async () => {
    const spy = mockFetch(
      ok('{"seq":0}\n{"seq":1}\n', {
        "content-type": "application/x-ndjson",
        "x-next-cursor": "31",
      }),
    );
    const out = await run("spicrawl_batch_results", { job_id: "j" });
    expect(JSON.parse(out)).toEqual({
      next_cursor: "31",
      results: [{ seq: 0 }, { seq: 1 }],
    });
    expect(spy.mock.calls[0][0]).toBe(`${API}/batch/j/results?limit=20`);
  });

  it("submits a batch with the API field names", async () => {
    const spy = mockFetch(ok('{"id":"j"}'));
    await run("spicrawl_batch_submit", {
      urls: ["https://example.com"],
      render: true,
    });
    expect(sentBody(spy)).toEqual({
      urls: ["https://example.com"],
      js_render: true,
      response_format: "markdown",
    });
  });

  it("keeps null in a PATCH", async () => {
    const spy = mockFetch(ok("{}"));
    await run("spicrawl_monitor_update", { monitor_id: "m", selector: null });
    expect(spy.mock.calls[0][1]?.method).toBe("PATCH");
    expect(sentBody(spy)).toEqual({ selector: null });
  });

  it("builds a browser WebSocket URL", async () => {
    mockFetch(ok('{"path":"/v1/browser?token=t","session_id":"bs1"}'));
    const out = await run("spicrawl_browser_connect_url", {});
    expect(JSON.parse(out).url).toBe(
      "wss://api.spicrawl.com/v1/browser?token=t",
    );
  });
});
