import { getEnvironmentVariable } from "@langchain/core/utils/env";

export const DEFAULT_BASE_URL = "https://api.spicrawl.com";
export const DEFAULT_TIMEOUT_MS = 120_000;
export const DEFAULT_MAX_RETRIES = 2;
/** Never wait longer than this for a `Retry-After`; a longer wait is thrown instead. */
const MAX_RETRY_WAIT_S = 30;

/** Extra `POST /v1/scrape` fields, e.g. `{ js_render: true, wait_for: ".plans" }`. */
export type ScrapeOptions = Record<string, unknown>;

/** Search fields for `POST /v1/jobs/search`, e.g. `{ title: "designer", workplace: ["remote"] }`. */
export type JobSearchParams = Record<string, unknown>;

/** One job posting as the API returns it (`people` and `contact_lookup_source` included). */
export type JobPosting = Record<string, unknown>;

export interface JobSearchResult {
  jobs: JobPosting[];
  next_cursor?: string;
  credits_used: number;
  matches_without_date_filters?: boolean;
  [key: string]: unknown;
}

/** The `POST /v1/brand` response: `url`, `final_url`, `warnings`, `hints` and the sections asked for. */
export type BrandResult = Record<string, unknown>;

/** The `POST /v1/map` response. */
export interface MapResult {
  url: string;
  links: { url: string; lastmod?: string; source?: string }[];
  total: number;
  truncated: boolean;
  complete: boolean;
  credits_charged: number;
}

/** Extra `POST /v1/map` fields, e.g. `{ limit: 500, include_paths: ["/docs/*"] }`. */
export type MapParams = Record<string, unknown>;

/** `POST /v1/crawl` fields besides `url`. `limit` (most pages) is required by the API. */
export type CrawlParams = Record<string, unknown> & { limit: number };

export interface CrawlStart {
  id: string;
  status: string;
  url: string;
  estimate_credits: number;
}

export interface CrawlStatus {
  id: string;
  /** `timed_out` is set by `crawlWait`, not by the API. */
  status: "running" | "completed" | "cancelled" | "failed" | "timed_out";
  url: string;
  counts: Record<string, number>;
  truncated: boolean;
  credits_used: number;
  error: string | null;
  [key: string]: unknown;
}

export interface CrawlPage {
  url: string;
  depth: number;
  status: string;
  reason: string | null;
  target_status: number | null;
  credits: number;
  /** Set on `done` pages, until it is deleted 72 hours after the crawl. */
  content?: string;
  metadata?: Record<string, unknown>;
  links?: string[];
  [key: string]: unknown;
}

export interface CrawlPages {
  data: CrawlPage[];
  next_cursor: string | null;
}

export interface SpicrawlClientParams {
  /** Spicrawl API key. Defaults to the `SPICRAWL_API_KEY` environment variable. */
  apiKey?: string;
  /** API base URL. Defaults to `SPICRAWL_BASE_URL` or `https://api.spicrawl.com`. */
  baseUrl?: string;
  /** Milliseconds to wait for each response. Defaults to 120000. */
  timeout?: number;
  /** Retries of errors the API marks retryable (rate limits, timeouts). Defaults to 2. */
  maxRetries?: number;
}

export interface ScrapeResult {
  url: string;
  content: string;
  finalUrl?: string;
  targetStatus?: number;
  creditsCharged?: number;
  engine?: string;
  cacheState?: string;
  requestId?: string;
  /** The whole JSON answer, when the API sent its envelope. */
  envelope?: Record<string, unknown>;
}

/**
 * A failed API call. `code` is the API's stable error code (`ERR::FAMILY::NAME`) or one of
 * `TARGET_STATUS` (the site answered 4xx/5xx), `CONNECTION` (no response), `CRAWL_FAILED`,
 * `CRAWL_CANCELLED` and `CRAWL_TIMED_OUT`.
 */
export class SpicrawlError extends Error {
  override name = "SpicrawlError";
  readonly code?: string;
  readonly status?: number;
  readonly retryable: boolean;
  readonly retryAfter?: number;
  readonly requestId?: string;

  constructor(
    message: string,
    init: {
      code?: string;
      status?: number;
      retryable?: boolean;
      retryAfter?: number;
      requestId?: string;
      cause?: unknown;
    } = {},
  ) {
    super(
      message,
      init.cause === undefined ? undefined : { cause: init.cause },
    );
    this.code = init.code;
    this.status = init.status;
    this.retryable = init.retryable ?? false;
    this.retryAfter = init.retryAfter;
    this.requestId = init.requestId;
  }
}

function toInt(value: string | null | undefined): number | undefined {
  const n = value ? Number.parseInt(value, 10) : NaN;
  return Number.isNaN(n) ? undefined : n;
}

function problem(
  status: number,
  headers: Headers,
  text: string,
): SpicrawlError {
  const requestId = headers.get("x-request-id") ?? undefined;
  let body: Record<string, unknown> | undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object" && "code" in parsed) {
      body = parsed as Record<string, unknown>;
    }
  } catch {
    // not JSON: fall through to the generic error
  }
  if (!body) {
    return new SpicrawlError(`Spicrawl API returned HTTP ${status}.`, {
      status,
      requestId,
    });
  }
  const hint = (body.diagnostics as { hint?: string } | undefined)?.hint;
  const detail = (body.detail ?? body.title ?? "request failed") as string;
  const retryAfter =
    typeof body.retry_after_seconds === "number"
      ? body.retry_after_seconds
      : toInt(headers.get("retry-after"));
  return new SpicrawlError(
    `${body.code as string}: ${detail}${hint ? ` Hint: ${hint}` : ""}`,
    {
      code: body.code as string,
      status,
      retryable: body.retryable === true,
      retryAfter,
      requestId: (body.request_id as string | undefined) ?? requestId,
    },
  );
}

/** With one of these the API answers with its JSON envelope, whatever the format. */
const ENVELOPE_KEYS = [
  "extract",
  "autoparse",
  "links",
  "screenshot",
  "network_capture",
];

function parse(
  url: string,
  status: number,
  headers: Headers,
  text: string,
  sent: ScrapeOptions,
) {
  const targetHeader = toInt(headers.get("x-target-status"));
  // with `original_status` a successful scrape carries the site's own status
  const relayed =
    sent.original_status === true &&
    headers.get("x-engine") !== null &&
    !(headers.get("content-type") ?? "").includes("problem+json");
  if ((status < 200 || status >= 300) && !relayed) {
    throw problem(status, headers, text);
  }
  let content = text;
  let targetStatus = targetHeader;
  let envelope: Record<string, unknown> | undefined;
  const type = (headers.get("content-type") ?? "").split(";")[0].trim();
  // a request body usually calls a JSON API: its raw answer is the content, not an envelope
  const raw =
    sent.body !== undefined &&
    sent.response_format !== "json" &&
    !ENVELOPE_KEYS.some((key) => sent[key]);
  if (type.endsWith("json") && !raw) {
    // extract / links / autoparse / ... force the JSON envelope; the page is `content`.
    envelope = JSON.parse(text) as Record<string, unknown>;
    content = (envelope.content as string | undefined) ?? "";
    targetStatus ??= envelope.status as number | undefined;
  }
  const requestId = headers.get("x-request-id") ?? undefined;
  const allowed = sent.allowed_status_codes as number[] | undefined;
  if (
    targetStatus !== undefined &&
    targetStatus >= 400 &&
    !allowed?.includes(targetStatus)
  ) {
    // HTTP 200 + X-Target-Status 403/500 is a block or error page, billed 0: not content.
    throw new SpicrawlError(
      `${url} answered HTTP ${targetStatus}; no usable content was returned.`,
      { code: "TARGET_STATUS", status, requestId },
    );
  }
  const result: ScrapeResult = {
    url,
    content,
    finalUrl: headers.get("x-final-url") ?? undefined,
    targetStatus,
    creditsCharged: toInt(headers.get("x-credits-charged")),
    engine: headers.get("x-engine") ?? undefined,
    cacheState: headers.get("cache-state") ?? undefined,
    requestId,
    envelope,
  };
  return result;
}

/** The error for a crawl that did not complete, or `undefined`. */
export function crawlProblem(crawl: CrawlStatus): SpicrawlError | undefined {
  if (crawl.status === "completed") return undefined;
  const reason = crawl.error ? `: ${crawl.error}` : "";
  return new SpicrawlError(
    `Crawl ${crawl.id} ${crawl.status.replace("_", " ")}${reason}`,
    { code: `CRAWL_${crawl.status.toUpperCase()}` },
  );
}

/** A read bills nothing, so a dropped connection or a bare gateway error can be asked again. */
function failedRead(err: SpicrawlError): boolean {
  return (
    (err.code === undefined || err.code === "CONNECTION") &&
    (err.status ?? 500) >= 500
  );
}

/** Seconds to wait before retrying, or `undefined` to throw. */
function waitSeconds(
  err: SpicrawlError,
  attempt: number,
  maxRetries: number,
  retryable = err.retryable,
): number | undefined {
  // Only errors the server marks retryable are retried. They are refusals, billed 0, so a
  // retry cannot bill twice. A dropped connection is never retried: the scrape may have run.
  if (attempt >= maxRetries || !retryable) return undefined;
  if (err.retryAfter === undefined) {
    return Math.min(0.5 * 2 ** attempt, 8) * (0.5 + Math.random() / 2);
  }
  return err.retryAfter <= MAX_RETRY_WAIT_S ? err.retryAfter : undefined;
}

/** Internal client for the Spicrawl API. Use the loaders, tools and toolkit. */
export class SpicrawlClient {
  // true private field: the key never shows up in console.log, JSON.stringify or traces
  readonly #apiKey: string;
  readonly baseUrl: string;
  readonly timeout: number;
  readonly maxRetries: number;

  constructor(params: SpicrawlClientParams = {}) {
    const key = params.apiKey ?? getEnvironmentVariable("SPICRAWL_API_KEY");
    if (!key) {
      throw new Error(
        "No API key: pass apiKey or set the SPICRAWL_API_KEY environment variable.",
      );
    }
    this.#apiKey = key;
    this.baseUrl = (
      params.baseUrl ||
      getEnvironmentVariable("SPICRAWL_BASE_URL") ||
      DEFAULT_BASE_URL
    ).replace(/\/+$/, "");
    this.timeout = params.timeout ?? DEFAULT_TIMEOUT_MS;
    this.maxRetries = Math.max(0, params.maxRetries ?? DEFAULT_MAX_RETRIES);
  }

  /** Scrape `url`, as markdown unless `format` says otherwise. Throws {@link SpicrawlError}. */
  async scrape(
    url: string,
    options: ScrapeOptions = {},
    format = "markdown",
  ): Promise<ScrapeResult> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.#post(url, { ...options, response_format: format });
      } catch (err) {
        const wait =
          err instanceof SpicrawlError
            ? waitSeconds(err, attempt, this.maxRetries)
            : undefined;
        if (wait === undefined) throw err;
        await new Promise((resolve) => setTimeout(resolve, wait * 1000));
      }
    }
  }

  /** One page of job postings. Unset, empty-string and empty-array fields are dropped. */
  async jobsSearch(params: JobSearchParams): Promise<JobSearchResult> {
    return (await this.#json("/v1/jobs/search", params)) as JobSearchResult;
  }

  /** A site's brand assets. `include` limits the sections. */
  async brand(url: string, include?: string[]): Promise<BrandResult> {
    return this.#json("/v1/brand", { url, include });
  }

  /** The URLs of a site, from its sitemaps and the start page's links. */
  async map(url: string, params: MapParams = {}): Promise<MapResult> {
    const result = await this.#json("/v1/map", { ...params, url });
    return result as unknown as MapResult;
  }

  /** Start a crawl. It runs in the background: see {@link SpicrawlClient.crawlWait}. */
  async crawlStart(url: string, params: CrawlParams): Promise<CrawlStart> {
    const result = await this.#json("/v1/crawl", { ...params, url });
    return result as unknown as CrawlStart;
  }

  async crawlStatus(id: string): Promise<CrawlStatus> {
    const result = await this.#json(`/v1/crawl/${encodeURIComponent(id)}`);
    return result as unknown as CrawlStatus;
  }

  /** One page of a crawl's pages. Follow `next_cursor` until it is null. */
  async crawlPages(
    id: string,
    query: { status?: string; limit?: number; cursor?: string } = {},
  ): Promise<CrawlPages> {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) search.set(key, String(value));
    }
    const result = await this.#json(
      `/v1/crawl/${encodeURIComponent(id)}/pages?${search}`,
    );
    return result as unknown as CrawlPages;
  }

  /** Stop a running crawl. The API answers 409 when it already finished. */
  async crawlCancel(id: string): Promise<CrawlStatus> {
    const path = `/v1/crawl/${encodeURIComponent(id)}/cancel`;
    return (await this.#json(path, {})) as unknown as CrawlStatus;
  }

  /**
   * Poll until the crawl ends. A crawl still running after `timeoutMs` is cancelled, so it stops
   * spending credits, and returned with the status `timed_out`. If polling itself fails, the crawl
   * is cancelled too (best effort) and the error is thrown.
   */
  async crawlWait(
    id: string,
    timeoutMs: number,
    pollMs: number,
  ): Promise<CrawlStatus> {
    const deadline = Date.now() + timeoutMs;
    let crawl: CrawlStatus;
    try {
      for (;;) {
        crawl = await this.crawlStatus(id);
        if (crawl.status !== "running") return crawl;
        if (Date.now() >= deadline) break;
        await new Promise((resolve) => setTimeout(resolve, pollMs));
      }
    } catch (err) {
      await this.crawlCancel(id).catch(() => undefined);
      throw err;
    }
    try {
      await this.crawlCancel(id);
    } catch (err) {
      if (!(err instanceof SpicrawlError) || err.status !== 409) throw err;
      return this.crawlStatus(id); // it ended between the last poll and the cancel
    }
    return { ...crawl, status: "timed_out" };
  }

  /** Every `done` page of a crawl, following `next_cursor`. */
  async *crawlDonePages(id: string): AsyncGenerator<CrawlPage> {
    let cursor: string | undefined;
    do {
      const result = await this.crawlPages(id, {
        status: "done",
        limit: 50,
        cursor,
      });
      yield* result.data;
      cursor = result.next_cursor ?? undefined;
    } while (cursor);
  }

  /** POST `fields` as JSON, or GET when there are none. Unset and empty fields are dropped. */
  async #json(
    path: string,
    fields?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const body =
      fields &&
      Object.fromEntries(
        Object.entries(fields).filter(
          ([, v]) =>
            v !== undefined &&
            v !== null &&
            v !== "" &&
            !(Array.isArray(v) && v.length === 0),
        ),
      );
    const method = body ? "POST" : "GET";
    const { text, headers, status } = await this.request(method, path, body);
    try {
      return JSON.parse(text) as Record<string, unknown>;
    } catch (cause) {
      throw new SpicrawlError(
        "Spicrawl API returned a body that is not JSON.",
        {
          status,
          requestId: headers.get("x-request-id") ?? undefined,
          cause,
        },
      );
    }
  }

  /** Any other API call, as is. Retries what the API marks retryable, and failed reads. */
  async request(
    method: string,
    path: string,
    body?: Record<string, unknown>,
  ): Promise<{ text: string; headers: Headers; status: number }> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.#send(method, path, body);
      } catch (err) {
        const wait =
          err instanceof SpicrawlError
            ? waitSeconds(
                err,
                attempt,
                this.maxRetries,
                err.retryable || (method === "GET" && failedRead(err)),
              )
            : undefined;
        if (wait === undefined) throw err;
        await new Promise((resolve) => setTimeout(resolve, wait * 1000));
      }
    }
  }

  async #send(method: string, path: string, body?: Record<string, unknown>) {
    let resp: Response;
    let text: string;
    try {
      resp = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.#apiKey}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeout),
      });
      text = await resp.text();
    } catch (cause) {
      throw new SpicrawlError(
        `Could not reach Spicrawl: ${cause instanceof Error ? cause.message : String(cause)}`,
        { code: "CONNECTION", cause },
      );
    }
    if (!resp.ok) throw problem(resp.status, resp.headers, text);
    return { text, headers: resp.headers, status: resp.status };
  }

  async #post(url: string, options: ScrapeOptions): Promise<ScrapeResult> {
    let resp: Response;
    try {
      resp = await fetch(`${this.baseUrl}/v1/scrape`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.#apiKey}`,
          "Content-Type": "application/json",
          Accept: "text/markdown, application/json",
        },
        // `options.response_format` was set by `scrape`, over any the caller put there
        body: JSON.stringify({ ...options, url }),
        signal: AbortSignal.timeout(this.timeout),
      });
    } catch (cause) {
      throw new SpicrawlError(
        `Could not reach Spicrawl: ${cause instanceof Error ? cause.message : String(cause)}`,
        { code: "CONNECTION", cause },
      );
    }
    const type = resp.headers.get("content-type") ?? "";
    // a PDF is bytes: read as text it would be corrupted
    const text =
      resp.ok && type.startsWith("application/pdf")
        ? Buffer.from(await resp.arrayBuffer()).toString("base64")
        : await resp.text();
    return parse(url, resp.status, resp.headers, text, options);
  }
}
