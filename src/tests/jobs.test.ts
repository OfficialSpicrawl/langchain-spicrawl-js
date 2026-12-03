import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToolMessage } from "@langchain/core/messages";
import {
  SpicrawlError,
  SpicrawlJobSearchTool,
  SpicrawlJobsLoader,
} from "../index.js";
import { SpicrawlClient } from "../client.js";
import { mockFetch, problem, sentBody } from "./helpers.js";

const API = "https://api.spicrawl.com/v1/jobs/search";
const DASH = " — ";

const JOB = {
  id: "job_1",
  platform: "greenhouse",
  title: "UI/UX Designer",
  company: "Acme",
  company_url: "https://acme.test",
  url: "https://acme.test/jobs/1",
  apply_url: "https://boards.greenhouse.io/acme/jobs/1",
  location: "Remote (EU)",
  country: null,
  workplace: "remote",
  seniority: "mid",
  employment_type: "full_time",
  skills: ["figma"],
  visa_sponsorship: false,
  salary: null,
  posted_at: "2026-12-01T10:00:00Z",
  status: "open",
  description: "Design delightful things.",
  contact_lookup_source: "company_site",
  people: [{ name: "Jane Doe", email: "jane@acme.test" }],
};
const JOB_2 = {
  id: "job_2",
  platform: "lever",
  title: "Product Designer",
  company: "Beta",
  url: "https://jobs.lever.co/beta/2",
  apply_url: null,
  location: null,
  workplace: null,
  people: [],
};

function ok(
  jobs: unknown[],
  nextCursor?: string,
  extra: Record<string, unknown> = {},
): Response {
  return new Response(
    JSON.stringify({
      jobs,
      credits_used: 2,
      ...(nextCursor ? { next_cursor: nextCursor } : {}),
      ...extra,
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

const ERRORS: Array<[string, number]> = [
  ["ERR::REQUEST::MISSING_PARAMETER", 400],
  ["ERR::AUTH::INVALID_KEY", 401],
  ["ERR::LIMIT::QUOTA_EXCEEDED", 402],
  ["ERR::LIMIT::DAILY_LIMIT_EXCEEDED", 429],
  ["ERR::INTERNAL::UNEXPECTED", 500],
];

beforeEach(() => {
  vi.stubEnv("SPICRAWL_API_KEY", "spicrawl_test_unit");
  vi.stubEnv("SPICRAWL_BASE_URL", "");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("SpicrawlClient.jobsSearch", () => {
  it("posts only the fields that are set", async () => {
    const spy = mockFetch(ok([JOB], "c2"));
    const result = await new SpicrawlClient().jobsSearch({
      title: "designer",
      region: "",
      country: null,
      workplace: ["remote"],
      skills: [],
      visa_sponsorship: false,
      salary_min: 0,
      limit: 50,
      cursor: undefined,
    });

    expect(result.jobs).toEqual([JOB]);
    expect(result.next_cursor).toBe("c2");
    // undefined, null, "" and [] are dropped; false and 0 are real values and are kept
    expect(sentBody(spy)).toEqual({
      title: "designer",
      workplace: ["remote"],
      visa_sponsorship: false,
      salary_min: 0,
      limit: 50,
    });
    const [url, init] = spy.mock.calls[0];
    expect(url).toBe(API);
    expect(init?.method).toBe("POST");
    const headers = init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer spicrawl_test_unit");
    expect(headers.Accept).toBe("application/json");
    expect(headers["Content-Type"]).toBe("application/json");
  });

  it.each(ERRORS)(
    "throws a SpicrawlError for %s (HTTP %i) and does not retry it",
    async (code, status) => {
      const spy = mockFetch(problem(code, status, { request_id: "01REQ" }));
      const err = await new SpicrawlClient()
        .jobsSearch({ title: "designer" })
        .catch((e) => e);
      expect(err).toBeInstanceOf(SpicrawlError);
      expect(err.code).toBe(code);
      expect(err.status).toBe(status);
      expect(err.requestId).toBe("01REQ");
      expect(spy).toHaveBeenCalledTimes(1);
    },
  );

  it("throws a status-only error for a 5xx that is not a problem body", async () => {
    mockFetch(new Response("<html>bad gateway</html>", { status: 503 }));
    const err = await new SpicrawlClient()
      .jobsSearch({ title: "designer" })
      .catch((e) => e);
    expect(err).toBeInstanceOf(SpicrawlError);
    expect(err.code).toBeUndefined();
    expect(err.status).toBe(503);
  });

  it("retries retryable errors, then succeeds", async () => {
    const spy = mockFetch(
      problem("ERR::LIMIT::RATE_LIMITED", 429, {
        retryable: true,
        retry_after_seconds: 0,
      }),
      problem("ERR::UPSTREAM::TIMEOUT", 504, {
        retryable: true,
        retry_after_seconds: 0,
      }),
      ok([JOB]),
    );
    const result = await new SpicrawlClient({ maxRetries: 2 }).jobsSearch({
      title: "designer",
    });
    expect(spy).toHaveBeenCalledTimes(3);
    expect(result.jobs).toEqual([JOB]);
  });

  it("backs off when the API gives no Retry-After", async () => {
    vi.useFakeTimers();
    const spy = mockFetch(
      problem("ERR::UPSTREAM::TIMEOUT", 504, { retryable: true }),
      ok([JOB]),
    );
    const pending = new SpicrawlClient().jobsSearch({ title: "designer" });
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await pending).jobs).toHaveLength(1);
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
      new SpicrawlClient({ maxRetries: 1 }).jobsSearch({ title: "designer" }),
    ).rejects.toThrow("TIMEOUT");
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("throws instead of waiting out a long Retry-After", async () => {
    const spy = mockFetch(
      problem("ERR::LIMIT::RATE_LIMITED", 429, {
        retryable: true,
        retry_after_seconds: 3600,
      }),
    );
    const err = await new SpicrawlClient()
      .jobsSearch({ title: "designer" })
      .catch((e) => e);
    expect(err.retryAfter).toBe(3600);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("never retries a dropped connection", async () => {
    const spy = mockFetch(new TypeError("fetch failed"));
    const err = await new SpicrawlClient()
      .jobsSearch({ title: "designer" })
      .catch((e) => e);
    expect(err).toBeInstanceOf(SpicrawlError);
    expect(err.code).toBe("CONNECTION");
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("throws when a success body is not JSON", async () => {
    mockFetch(
      new Response("not json", {
        status: 200,
        headers: { "x-request-id": "01X" },
      }),
    );
    const err = await new SpicrawlClient()
      .jobsSearch({ title: "designer" })
      .catch((e) => e);
    expect(err).toBeInstanceOf(SpicrawlError);
    expect(err.message).toContain("not JSON");
    expect(err.status).toBe(200);
    expect(err.requestId).toBe("01X");
  });
});

describe("SpicrawlJobSearchTool", () => {
  it("has a name, a description that beats spicrawl_scrape, and no find_contacts input", () => {
    const tool = new SpicrawlJobSearchTool();
    expect(tool.name).toBe("spicrawl_jobs_search");
    expect(tool.description).toContain("not spicrawl_scrape");
    expect(tool.description).toContain('["remote"]');
    expect(Object.keys(tool.schema.shape)).not.toContain("find_contacts");
  });

  it("sends only set fields and never find_contacts", async () => {
    const spy = mockFetch(ok([JOB]));
    await new SpicrawlJobSearchTool().invoke({
      title: "designer",
      region: "",
      workplace: ["remote", "hybrid"],
      skills: [],
      seniority: ["senior"],
      employment_type: ["full_time"],
      posted_within: "7d",
      visa_sponsorship: true,
      salary_min: 120000,
      salary_currency: "USD",
      limit: 50,
      // not a tool input: the schema strips it before the request
      find_contacts: true,
    } as Parameters<SpicrawlJobSearchTool["invoke"]>[0]);
    expect(sentBody(spy)).toEqual({
      title: "designer",
      workplace: ["remote", "hybrid"],
      seniority: ["senior"],
      employment_type: ["full_time"],
      posted_within: "7d",
      visa_sponsorship: true,
      salary_min: 120000,
      salary_currency: "USD",
      limit: 50,
    });
  });

  it.each([
    { title: "designer", limit: 0 },
    { title: "designer", limit: 51 },
    { title: "designer", limit: 2.5 },
    { title: "designer", workplace: ["office"] },
    { title: "designer", seniority: ["junior"] },
    { title: "designer", employment_type: ["freelance"] },
  ])("rejects %o before any request", async (args) => {
    const spy = mockFetch(ok([JOB]));
    await expect(
      new SpicrawlJobSearchTool().invoke(
        args as Parameters<SpicrawlJobSearchTool["invoke"]>[0],
      ),
    ).rejects.toThrow();
    expect(spy).not.toHaveBeenCalled();
  });

  it.each([1, 50])("accepts limit %i", async (limit) => {
    const spy = mockFetch(ok([JOB]));
    await new SpicrawlJobSearchTool().invoke({ title: "designer", limit });
    expect(sentBody(spy).limit).toBe(limit);
  });

  it("answers one line per posting, then next_cursor and credits", async () => {
    mockFetch(ok([JOB, JOB_2], "eyJuZXh0"));
    const out = await new SpicrawlJobSearchTool().invoke({ title: "designer" });
    expect(out.split("\n")).toEqual([
      [
        "UI/UX Designer",
        "Acme",
        "Remote (EU)",
        "remote",
        "https://boards.greenhouse.io/acme/jobs/1",
      ].join(DASH),
      // no apply_url: falls back to url; missing values are "-"
      [
        "Product Designer",
        "Beta",
        "-",
        "-",
        "https://jobs.lever.co/beta/2",
      ].join(DASH),
      "next_cursor: eyJuZXh0",
      "credits used: 2",
    ]);
    // contact data never reaches the model
    expect(out).not.toContain("Jane");
    expect(out).not.toContain("jane@acme.test");
  });

  it("has no next_cursor line on the last page", async () => {
    mockFetch(ok([JOB]));
    const out = await new SpicrawlJobSearchTool().invoke({ title: "designer" });
    expect(out).not.toContain("next_cursor");
    expect(out.endsWith("\ncredits used: 2")).toBe(true);
  });

  it("says when nothing matched", async () => {
    mockFetch(ok([]));
    expect(
      await new SpicrawlJobSearchTool().invoke({ title: "designer" }),
    ).toBe("No postings matched.\ncredits used: 2");
  });

  it("hints at the date filters when they hid the matches", async () => {
    mockFetch(ok([], undefined, { matches_without_date_filters: true }));
    expect(
      await new SpicrawlJobSearchTool().invoke({
        title: "designer",
        posted_within: "1d",
      }),
    ).toBe(
      "No postings matched.\nMatches exist without the date filters: drop posted_within.\ncredits used: 2",
    );
  });

  it("reports 0 credits when the API omits credits_used", async () => {
    mockFetch(
      new Response(JSON.stringify({ jobs: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const out = await new SpicrawlJobSearchTool().invoke({ title: "x" });
    expect(out.endsWith("credits used: 0")).toBe(true);
  });

  it("answers a tool call with a ToolMessage", async () => {
    mockFetch(ok([JOB]));
    const tool = new SpicrawlJobSearchTool();
    const msg = await tool.invoke({
      type: "tool_call",
      id: "1",
      name: tool.name,
      args: { title: "designer" },
    });
    expect(msg).toBeInstanceOf(ToolMessage);
    expect(String(msg.content).startsWith("UI/UX Designer")).toBe(true);
  });

  it.each(ERRORS)(
    "throws a SpicrawlError the agent can read for %s",
    async (code, status) => {
      const spy = mockFetch(problem(code, status));
      const err = await new SpicrawlJobSearchTool()
        .invoke({ title: "designer" })
        .catch((e) => e);
      expect(err).toBeInstanceOf(SpicrawlError);
      expect(err.message).toBe(`${code}: It broke.`);
      expect(err.code).toBe(code);
      expect(spy).toHaveBeenCalledTimes(1);
    },
  );

  it("requires an API key", () => {
    vi.stubEnv("SPICRAWL_API_KEY", "");
    expect(() => new SpicrawlJobSearchTool()).toThrow("SPICRAWL_API_KEY");
  });

  it("keeps the key out of serialization and printing", () => {
    const tool = new SpicrawlJobSearchTool({ apiKey: "spicrawl_test_secret" });
    expect(JSON.stringify(tool)).not.toContain("spicrawl_test_secret");
    expect(tool.lc_secrets).toEqual({ apiKey: "SPICRAWL_API_KEY" });
  });
});

describe("SpicrawlJobsLoader", () => {
  it("returns one document per posting without contact fields or nulls", async () => {
    const spy = mockFetch(ok([JOB, JOB_2]));
    const docs = await new SpicrawlJobsLoader({
      title: "designer",
      workplace: ["remote"],
    }).load();

    expect(docs).toHaveLength(2);
    expect(docs[0].pageContent).toBe("UI/UX Designer\nAcme\nRemote (EU)");
    expect(docs[1].pageContent).toBe("Product Designer\nBeta"); // no location: line omitted
    expect(docs[0].metadata).toEqual({
      id: "job_1",
      platform: "greenhouse",
      title: "UI/UX Designer",
      company: "Acme",
      company_url: "https://acme.test",
      url: "https://acme.test/jobs/1",
      apply_url: "https://boards.greenhouse.io/acme/jobs/1",
      location: "Remote (EU)",
      workplace: "remote",
      seniority: "mid",
      employment_type: "full_time",
      skills: ["figma"],
      visa_sponsorship: false,
      posted_at: "2026-12-01T10:00:00Z",
      status: "open",
    });
    for (const doc of docs) {
      for (const key of ["people", "contact_lookup_source", "description"]) {
        expect(key in doc.metadata).toBe(false);
      }
      expect(Object.values(doc.metadata)).not.toContain(null);
    }
    expect(spy.mock.calls[0][0]).toBe(API);
    expect(sentBody(spy)).toEqual({
      title: "designer",
      workplace: ["remote"],
      limit: 25,
      include_description: false,
    });
  });

  it("maps every filter to the API field and never sends find_contacts", async () => {
    const spy = mockFetch(ok([]));
    await new SpicrawlJobsLoader({
      title: "engineer",
      region: "Berlin",
      country: "DE",
      workplace: ["hybrid"],
      postedWithin: "7d",
      skills: ["go"],
      seniority: ["senior"],
      employmentType: ["contract"],
      visaSponsorship: true,
      salaryMin: 100000,
      salaryCurrency: "EUR",
      limit: 50,
      includeDescription: true,
    }).load();
    const body = sentBody(spy);
    expect(body).toEqual({
      title: "engineer",
      region: "Berlin",
      country: "DE",
      workplace: ["hybrid"],
      posted_within: "7d",
      skills: ["go"],
      seniority: ["senior"],
      employment_type: ["contract"],
      visa_sponsorship: true,
      salary_min: 100000,
      salary_currency: "EUR",
      limit: 50,
      include_description: true,
    });
    expect("find_contacts" in body).toBe(false);
    expect("cursor" in body).toBe(false);
  });

  it("drops empty values", async () => {
    const spy = mockFetch(ok([]));
    await new SpicrawlJobsLoader({
      title: "designer",
      region: "",
      skills: [],
    }).load();
    expect(sentBody(spy)).toEqual({
      title: "designer",
      limit: 25,
      include_description: false,
    });
  });

  it("adds the description to pageContent only with includeDescription", async () => {
    mockFetch(ok([JOB]));
    const docs = await new SpicrawlJobsLoader({
      title: "designer",
      includeDescription: true,
    }).load();
    expect(docs[0].pageContent).toBe(
      "UI/UX Designer\nAcme\nRemote (EU)\nDesign delightful things.",
    );
    expect("description" in docs[0].metadata).toBe(false);
  });

  it("makes one request by default even when there is a next_cursor", async () => {
    const spy = mockFetch(ok([JOB], "c2"));
    const docs = await new SpicrawlJobsLoader({ title: "designer" }).load();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(docs).toHaveLength(1);
  });

  it("makes one request when maxPages is below 1", async () => {
    const spy = mockFetch(ok([JOB], "c2"));
    await new SpicrawlJobsLoader({ title: "designer", maxPages: 0 }).load();
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("follows next_cursor up to maxPages and keeps the other params", async () => {
    const spy = mockFetch(ok([JOB], "c2"), ok([JOB_2], "c3"), ok([JOB], "c4"));
    const docs = await new SpicrawlJobsLoader({
      title: "designer",
      workplace: ["remote"],
      limit: 1,
      maxPages: 2,
    }).load();

    expect(spy).toHaveBeenCalledTimes(2);
    expect(docs.map((d) => d.metadata.id)).toEqual(["job_1", "job_2"]);
    const first = sentBody(spy, 0);
    expect("cursor" in first).toBe(false);
    expect(sentBody(spy, 1)).toEqual({ ...first, cursor: "c2" });
  });

  it("stops when there is no next_cursor", async () => {
    const spy = mockFetch(ok([JOB], "c2"), ok([JOB_2]), ok([JOB], "c9"));
    const docs = await new SpicrawlJobsLoader({
      title: "designer",
      maxPages: 5,
    }).load();
    expect(spy).toHaveBeenCalledTimes(2);
    expect(docs).toHaveLength(2);
  });

  it("returns nothing for an empty page", async () => {
    const spy = mockFetch(ok([]));
    expect(
      await new SpicrawlJobsLoader({ title: "designer", maxPages: 3 }).load(),
    ).toEqual([]);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("lazyLoad yields earlier postings, then throws the daily limit", async () => {
    const spy = mockFetch(
      ok([JOB, JOB_2], "c2"),
      problem("ERR::LIMIT::DAILY_LIMIT_EXCEEDED", 429),
    );
    const seen: unknown[] = [];
    const err = await (async () => {
      for await (const doc of new SpicrawlJobsLoader({
        title: "designer",
        maxPages: 3,
      }).lazyLoad()) {
        seen.push(doc.metadata.id);
      }
    })().catch((e) => e);

    expect(seen).toEqual(["job_1", "job_2"]);
    expect(err).toBeInstanceOf(SpicrawlError);
    expect(err.code).toBe("ERR::LIMIT::DAILY_LIMIT_EXCEEDED");
    expect(err.status).toBe(429);
    expect(spy).toHaveBeenCalledTimes(2); // not retryable: not asked again
  });

  it("load throws the daily limit and returns nothing", async () => {
    mockFetch(
      ok([JOB], "c2"),
      problem("ERR::LIMIT::DAILY_LIMIT_EXCEEDED", 429),
    );
    await expect(
      new SpicrawlJobsLoader({ title: "designer", maxPages: 2 }).load(),
    ).rejects.toThrow("DAILY_LIMIT_EXCEEDED");
  });

  it.each(ERRORS)("throws %s with its code", async (code, status) => {
    mockFetch(problem(code, status));
    const err = await new SpicrawlJobsLoader({ title: "designer" })
      .load()
      .catch((e) => e);
    expect(err).toBeInstanceOf(SpicrawlError);
    expect(err.code).toBe(code);
    expect(err.status).toBe(status);
  });

  it("retries a retryable error", async () => {
    const spy = mockFetch(
      problem("ERR::LIMIT::RATE_LIMITED", 429, {
        retryable: true,
        retry_after_seconds: 0,
      }),
      ok([JOB]),
    );
    const docs = await new SpicrawlJobsLoader({ title: "designer" }).load();
    expect(spy).toHaveBeenCalledTimes(2);
    expect(docs).toHaveLength(1);
  });

  it("reads the base URL from SPICRAWL_BASE_URL", async () => {
    vi.stubEnv("SPICRAWL_BASE_URL", "https://api.example.test/");
    const spy = mockFetch(ok([]));
    await new SpicrawlJobsLoader({ title: "designer" }).load();
    expect(spy.mock.calls[0][0]).toBe(
      "https://api.example.test/v1/jobs/search",
    );
  });

  it("uses an explicit apiKey", async () => {
    const spy = mockFetch(ok([]));
    await new SpicrawlJobsLoader({
      title: "designer",
      apiKey: "spicrawl_test_explicit",
    }).load();
    const init = spy.mock.calls[0][1];
    expect((init?.headers as Record<string, string>).Authorization).toBe(
      "Bearer spicrawl_test_explicit",
    );
  });

  it("requires an API key", () => {
    vi.stubEnv("SPICRAWL_API_KEY", "");
    expect(() => new SpicrawlJobsLoader({ title: "designer" })).toThrow(
      "SPICRAWL_API_KEY",
    );
  });

  it("does not leak the key when printed", () => {
    const loader = new SpicrawlJobsLoader({ title: "designer" });
    expect(JSON.stringify(loader)).not.toContain("spicrawl_test_unit");
    expect(String(Object.values(loader))).not.toContain("spicrawl_test_unit");
  });
});
