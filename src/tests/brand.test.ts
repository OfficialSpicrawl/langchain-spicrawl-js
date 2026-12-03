import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToolMessage } from "@langchain/core/messages";
import { SpicrawlBrandTool, SpicrawlError } from "../index.js";
import { SpicrawlClient } from "../client.js";
import { mockFetch, problem, sentBody } from "./helpers.js";

const API = "https://api.spicrawl.com/v1/brand";
const BRAND = {
  url: "https://example.com",
  final_url: "https://example.com/",
  logos: [{ url: "https://example.com/logo.svg", type: "svg" }],
  colors: [{ hex: "#0055ff", role: "primary" }],
  warnings: [],
};

function ok(body: unknown = BRAND): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

const ERRORS: Array<[string, number]> = [
  ["ERR::REQUEST::INVALID_PARAMETER", 400],
  ["ERR::AUTH::INVALID_KEY", 401],
  ["ERR::LIMIT::QUOTA_EXCEEDED", 402],
  ["ERR::LIMIT::RATE_LIMITED", 429],
  ["ERR::UPSTREAM::CHALLENGE", 502],
];

beforeEach(() => {
  vi.stubEnv("SPICRAWL_API_KEY", "spicrawl_test_unit");
  vi.stubEnv("SPICRAWL_BASE_URL", "");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("SpicrawlClient.brand", () => {
  it("posts the url and include", async () => {
    const spy = mockFetch(ok());
    const result = await new SpicrawlClient().brand("https://example.com", [
      "logos",
      "colors",
    ]);
    expect(result).toEqual(BRAND);
    expect(sentBody(spy)).toEqual({
      url: "https://example.com",
      include: ["logos", "colors"],
    });
    const [url, init] = spy.mock.calls[0];
    expect(url).toBe(API);
    const headers = init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer spicrawl_test_unit");
    expect(headers.Accept).toBe("application/json");
  });

  it.each([{ include: undefined }, { include: [] }])(
    "drops include when it is $include",
    async ({ include }) => {
      const spy = mockFetch(ok());
      await new SpicrawlClient().brand("https://example.com", include);
      expect(sentBody(spy)).toEqual({ url: "https://example.com" });
    },
  );

  it.each(ERRORS)(
    "throws a SpicrawlError for %s (HTTP %i) and does not retry it",
    async (code, status) => {
      const spy = mockFetch(problem(code, status));
      const err = await new SpicrawlClient()
        .brand("https://example.com")
        .catch((e) => e);
      expect(err).toBeInstanceOf(SpicrawlError);
      expect(err.code).toBe(code);
      expect(err.status).toBe(status);
      expect(spy).toHaveBeenCalledTimes(1);
    },
  );

  it("retries a retryable error, then succeeds", async () => {
    const spy = mockFetch(
      problem("ERR::LIMIT::CONCURRENCY_EXCEEDED", 429, {
        retryable: true,
        retry_after_seconds: 0,
      }),
      ok(),
    );
    expect(await new SpicrawlClient().brand("https://example.com")).toEqual(
      BRAND,
    );
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("stops at maxRetries", async () => {
    const spy = mockFetch(
      problem("ERR::UPSTREAM::TIMEOUT", 504, {
        retryable: true,
        retry_after_seconds: 0,
      }),
    );
    await expect(
      new SpicrawlClient({ maxRetries: 1 }).brand("https://example.com"),
    ).rejects.toThrow("TIMEOUT");
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("never retries a dropped connection", async () => {
    const spy = mockFetch(new TypeError("fetch failed"));
    const err = await new SpicrawlClient()
      .brand("https://example.com")
      .catch((e) => e);
    expect(err.code).toBe("CONNECTION");
    expect(spy).toHaveBeenCalledTimes(1);
  });
});

describe("SpicrawlBrandTool", () => {
  it("has a name, a description and a schema with url and include", () => {
    const tool = new SpicrawlBrandTool();
    expect(tool.name).toBe("spicrawl_brand");
    expect(tool.description).toContain("brand");
    expect(Object.keys(tool.schema.shape)).toEqual(["url", "include"]);
  });

  it("returns the brand as a JSON string and sends include", async () => {
    const spy = mockFetch(ok());
    const out = await new SpicrawlBrandTool().invoke({
      url: "https://example.com",
      include: ["logos", "colors"],
    });
    expect(typeof out).toBe("string");
    expect(JSON.parse(out)).toEqual(BRAND);
    expect(sentBody(spy)).toEqual({
      url: "https://example.com",
      include: ["logos", "colors"],
    });
  });

  it("asks for every section when include is unset", async () => {
    const spy = mockFetch(ok());
    await new SpicrawlBrandTool().invoke({ url: "https://example.com" });
    expect(sentBody(spy)).toEqual({ url: "https://example.com" });
  });

  it.each([
    { url: "https://example.com", include: ["logo"] },
    { url: "https://example.com", include: ["screenshot"] },
    { include: ["logos"] },
  ])("rejects %o before any request", async (args) => {
    const spy = mockFetch(ok());
    await expect(
      new SpicrawlBrandTool().invoke(
        args as Parameters<SpicrawlBrandTool["invoke"]>[0],
      ),
    ).rejects.toThrow();
    expect(spy).not.toHaveBeenCalled();
  });

  it("answers a tool call with a ToolMessage", async () => {
    mockFetch(ok());
    const tool = new SpicrawlBrandTool();
    const msg = await tool.invoke({
      type: "tool_call",
      id: "1",
      name: tool.name,
      args: { url: "https://example.com" },
    });
    expect(msg).toBeInstanceOf(ToolMessage);
    expect(JSON.parse(String(msg.content))).toEqual(BRAND);
  });

  it.each(ERRORS)(
    "throws a SpicrawlError the agent can read for %s",
    async (code, status) => {
      mockFetch(problem(code, status));
      const err = await new SpicrawlBrandTool()
        .invoke({ url: "https://example.com" })
        .catch((e) => e);
      expect(err).toBeInstanceOf(SpicrawlError);
      expect(err.message).toBe(`${code}: It broke.`);
    },
  );

  it("requires an API key", () => {
    vi.stubEnv("SPICRAWL_API_KEY", "");
    expect(() => new SpicrawlBrandTool()).toThrow("SPICRAWL_API_KEY");
  });

  it("keeps the key out of serialization and printing", () => {
    const tool = new SpicrawlBrandTool({ apiKey: "spicrawl_test_secret" });
    expect(JSON.stringify(tool)).not.toContain("spicrawl_test_secret");
    expect(tool.lc_secrets).toEqual({ apiKey: "SPICRAWL_API_KEY" });
  });
});
