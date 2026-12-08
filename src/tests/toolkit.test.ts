import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SpicrawlToolkit } from "../index.js";
import { mockFetch, sentBody } from "./helpers.js";

const API = "https://api.spicrawl.com/v1";
const DESTRUCTIVE = [
  "spicrawl_crawl_cancel",
  "spicrawl_batch_cancel",
  "spicrawl_monitor_delete",
  "spicrawl_webhook_delete",
  "spicrawl_webhook_rotate_secret",
  "spicrawl_session_release",
  "spicrawl_session_delete",
];
const SECRETS = [
  "spicrawl_session_context",
  "spicrawl_webhook_create",
  "spicrawl_webhook_rotate_secret",
];

function ok(body: string, headers: Record<string, string> = {}): Response {
  return new Response(body, {
    status: 200,
    headers: { "content-type": "application/json", ...headers },
  });
}

function run(name: string, args: Record<string, unknown>) {
  const tools = new SpicrawlToolkit({
    includeDestructive: true,
    includeSecrets: true,
  }).getTools();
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
  it("splits destructive and secret-returning tools", () => {
    const names = (includeDestructive: boolean, includeSecrets: boolean) =>
      new SpicrawlToolkit({ includeDestructive, includeSecrets })
        .getTools()
        .map((t) => t.name);
    const all = names(true, true);
    expect(all).toHaveLength(50);
    expect(new Set(all).size).toBe(50);
    expect(all).not.toContain("spicrawl_crawl");
    const without = (list: string[]) => all.filter((n) => !list.includes(n));
    expect(names(false, false)).toEqual(without([...DESTRUCTIVE, ...SECRETS]));
    expect(names(false, false)).toContain("spicrawl_browser_connect_url");
    expect(names(true, false)).toEqual(without(SECRETS));
    expect(names(false, true)).toEqual(without(DESTRUCTIVE));
  });

  it("puts page settings of a crawl in scrape_options", async () => {
    const spy = mockFetch(ok('{"id":"c"}'));
    await run("spicrawl_crawl_start", {
      url: "https://example.com",
      limit: 5,
      render: true,
    });
    expect(sentBody(spy)).toEqual({
      url: "https://example.com",
      limit: 5,
      scrape_options: { js_render: true },
    });
  });

  it("cuts long crawl pages", async () => {
    mockFetch(ok(JSON.stringify({ data: [{ content: "x".repeat(20_001) }] })));
    const out = await run("spicrawl_crawl_pages", { crawl_id: "c" });
    expect(JSON.parse(out).data[0].content_truncated).toBe(true);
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
    expect(spy.mock.calls[0][0]).toBe(`${API}/batch/j/results`);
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
