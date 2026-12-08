import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SpicrawlCrawlLoader,
  SpicrawlCrawlTool,
  SpicrawlMapTool,
} from "../index.js";
import { mockFetch, problem, sentBody } from "./helpers.js";

const API = "https://api.spicrawl.com/v1";

function ok(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

const START = ok({ id: "c1", status: "running", estimate_credits: 10 });

function status(state: string, error: string | null = null): Response {
  return ok({ id: "c1", status: state, credits_used: 3, error });
}

function pages(urls: string[], next: string | null = null): Response {
  return ok({
    data: urls.map((url) => ({
      url,
      depth: 0,
      status: "done",
      target_status: 200,
      credits: 1,
      content: `content of ${url}`,
      metadata: { title: "Title" },
    })),
    next_cursor: next,
  });
}

beforeEach(() => {
  vi.stubEnv("SPICRAWL_API_KEY", "spicrawl_test_unit");
  vi.stubEnv("SPICRAWL_BASE_URL", "");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("SpicrawlMapTool", () => {
  it("sends render as js_render and lists the URLs", async () => {
    const spy = mockFetch(
      ok({
        links: [{ url: "https://example.com/" }],
        total: 7,
        truncated: true,
        credits_charged: 2,
      }),
    );
    const tool = new SpicrawlMapTool();
    expect(tool.name).toBe("spicrawl_map");
    const out = await tool.invoke({
      url: "https://example.com",
      render: true,
    });
    expect(sentBody(spy)).toEqual({
      url: "https://example.com",
      js_render: true,
    });
    expect(spy.mock.calls[0][0]).toBe(`${API}/map`);
    expect(out).toContain("showing 1 of 7 URLs");
    expect(out).toContain("credits used: 2");
  });

  it("rejects a limit above 10000 before any request", async () => {
    const spy = mockFetch(ok({}));
    await expect(
      new SpicrawlMapTool().invoke({ url: "https://a.com", limit: 10_001 }),
    ).rejects.toThrow();
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("SpicrawlCrawlLoader", () => {
  const load = (crawlTimeout?: number) =>
    new SpicrawlCrawlLoader("https://example.com", {
      pollInterval: 0,
      crawlTimeout,
    }).load();

  it("starts, polls and follows next_cursor", async () => {
    const spy = mockFetch(
      START,
      status("running"),
      status("completed"),
      pages(["https://example.com/a"], "NQ"),
      pages(["https://example.com/b"]),
    );
    const docs = await load();
    expect(docs.map((d) => d.metadata.source)).toEqual([
      "https://example.com/a",
      "https://example.com/b",
    ]);
    expect(docs[0].metadata).toMatchObject({ title: "Title", crawl_id: "c1" });
    expect(sentBody(spy, 0)).toEqual({
      url: "https://example.com",
      limit: 10,
    });
    expect(spy.mock.calls[1][1]?.method).toBe("GET");
    expect(spy.mock.calls[4][0]).toBe(
      `${API}/crawl/c1/pages?status=done&limit=50&cursor=NQ`,
    );
  });

  it.each([
    ["failed", "CRAWL_FAILED"],
    ["cancelled", "CRAWL_CANCELLED"],
  ])("throws for a %s crawl", async (state, code) => {
    mockFetch(START, status(state));
    await expect(load()).rejects.toMatchObject({ code });
  });

  it("cancels a crawl that times out", async () => {
    const spy = mockFetch(START, status("running"), status("cancelled"));
    await expect(load(0)).rejects.toMatchObject({ code: "CRAWL_TIMED_OUT" });
    expect(spy.mock.calls[2][0]).toBe(`${API}/crawl/c1/cancel`);
  });

  it("retries a dropped connection and a bare 502 on reads", async () => {
    const spy = mockFetch(
      START,
      new TypeError("fetch failed"),
      new Response("bad gateway", { status: 502 }),
      status("completed"),
      pages(["https://example.com/a"]),
    );
    expect(await load()).toHaveLength(1);
    expect(spy).toHaveBeenCalledTimes(5);
  });

  it("loads the finished pages with continueOnFailure", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    mockFetch(START, status("cancelled"), pages(["https://example.com/a"]));
    const loader = new SpicrawlCrawlLoader("https://example.com", {
      continueOnFailure: true,
    });
    expect(await loader.load()).toHaveLength(1);
  });

  it("cancels the crawl when polling fails", async () => {
    const spy = mockFetch(
      START,
      problem("ERR::AUTH::INVALID_KEY", 401),
      status("cancelled"),
    );
    await expect(load()).rejects.toThrow("INVALID_KEY");
    expect(spy.mock.calls[2][0]).toBe(`${API}/crawl/c1/cancel`);
  });
});

describe("SpicrawlCrawlTool", () => {
  it("returns bounded page content", async () => {
    const spy = mockFetch(
      START,
      status("completed"),
      pages(["https://example.com/a", "https://example.com/b"]),
    );
    const tool = new SpicrawlCrawlTool({ maxChars: 20 });
    expect(tool.name).toBe("spicrawl_crawl");
    const out = await tool.invoke({ url: "https://example.com" });
    expect(sentBody(spy, 0)).toEqual({
      url: "https://example.com",
      limit: 10,
      max_credits: 100,
      scrape_options: {},
    });
    expect(out).toContain("## https://example.com/b");
    expect(out).toContain("content of\n[truncated]");
    expect(out).toContain("credits used: 3");
  });

  it("returns partial pages after a timeout", async () => {
    mockFetch(
      START,
      status("running"),
      status("cancelled"),
      pages(["https://example.com/a"]),
    );
    const out = await new SpicrawlCrawlTool({ crawlTimeout: 0 }).invoke({
      url: "https://example.com",
    });
    expect(out).toContain("Partial result. Crawl c1 timed out");
  });

  it("throws for a failed crawl with no pages", async () => {
    mockFetch(START, status("failed", "robots.txt unreachable"), pages([]));
    await expect(
      new SpicrawlCrawlTool().invoke({ url: "https://example.com" }),
    ).rejects.toThrow("robots.txt unreachable");
  });
});
