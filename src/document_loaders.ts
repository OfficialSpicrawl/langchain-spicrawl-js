import { Document } from "@langchain/core/documents";
import { BaseDocumentLoader } from "@langchain/core/document_loaders/base";
import {
  SpicrawlClient,
  SpicrawlError,
  crawlProblem,
  type CrawlPage,
  type CrawlParams,
  type JobPosting,
  type JobSearchParams,
  type ScrapeOptions,
  type ScrapeResult,
  type SpicrawlClientParams,
} from "./client.js";

export interface SpicrawlLoaderParams extends SpicrawlClientParams {
  /**
   * Extra `POST /v1/scrape` fields sent with every URL, for example `js_render`, `wait_for`,
   * `proxy`, `include_tags`, `exclude_tags` or `main_content_only`.
   * `response_format` is always `markdown`.
   */
  scrapeOptions?: ScrapeOptions;
  /** Log and skip a URL that fails instead of throwing. */
  continueOnFailure?: boolean;
}

const TITLE = /^#[ \t]+(.+?)[ \t]*$/m;

function toDocument(result: ScrapeResult): Document {
  const metadata: Record<string, unknown> = {
    source: result.url,
    title: TITLE.exec(result.content)?.[1],
    final_url: result.finalUrl,
    target_status: result.targetStatus,
    credits_charged: result.creditsCharged,
    engine: result.engine,
    cache_state: result.cacheState,
    request_id: result.requestId,
  };
  for (const key of Object.keys(metadata)) {
    if (metadata[key] === undefined) delete metadata[key];
  }
  return new Document({ pageContent: result.content, metadata });
}

/**
 * Load web pages as markdown `Document`s with the Spicrawl API.
 *
 * Setup: `npm install @spicrawl/langchain @langchain/core` and set `SPICRAWL_API_KEY`.
 *
 * ```typescript
 * import { SpicrawlLoader } from "@spicrawl/langchain";
 *
 * const loader = new SpicrawlLoader(["https://example.com", "https://example.org"], {
 *   scrapeOptions: { js_render: true, wait_for: ".content" },
 * });
 * const docs = await loader.load();
 * console.log(docs[0].pageContent, docs[0].metadata);
 * ```
 *
 * With no engine options a page runs `mode=auto`: a plain fetch, then JavaScript rendering, then a
 * full browser, only when the step before was blocked or empty. It costs 1 credit for a fetch, 1 for
 * JavaScript and 2 for a full browser; failures cost 0. `js_render: false` forces a plain fetch and
 * `js_render: true` forces JavaScript rendering (1 credit), for a page that loads part of its
 * content with scripts. Pages are fetched one after the other; for
 * thousands of URLs use the Spicrawl batch API.
 *
 * Metadata keys (the same as in the Python package): `source` (the URL you passed), `title`
 * (first `#` heading), `final_url`, `target_status` (the site's HTTP status), `credits_charged`,
 * `engine` (rendering tier), `cache_state` and `request_id`.
 */
export class SpicrawlLoader extends BaseDocumentLoader {
  readonly urls: string[];
  readonly scrapeOptions: ScrapeOptions;
  readonly continueOnFailure: boolean;
  readonly #client: SpicrawlClient;

  constructor(urls: string | string[], params: SpicrawlLoaderParams = {}) {
    super();
    this.urls = typeof urls === "string" ? [urls] : [...urls];
    this.scrapeOptions = { ...params.scrapeOptions };
    this.continueOnFailure = params.continueOnFailure ?? false;
    this.#client = new SpicrawlClient(params);
  }

  /** Scrape each URL in order and yield one `Document` per page. */
  async *lazyLoad(): AsyncGenerator<Document> {
    for (const url of this.urls) {
      let doc: Document;
      try {
        doc = toDocument(await this.#client.scrape(url, this.scrapeOptions));
      } catch (err) {
        if (!this.continueOnFailure || !(err instanceof SpicrawlError))
          throw err;
        console.warn(`Skipping ${url}: ${err.message}`);
        continue;
      }
      yield doc;
    }
  }

  async load(): Promise<Document[]> {
    const docs: Document[] = [];
    for await (const doc of this.lazyLoad()) docs.push(doc);
    return docs;
  }
}

/** Search fields for {@link SpicrawlJobsLoader}: the same as the job search tool. */
export interface SpicrawlJobsLoaderParams extends SpicrawlClientParams {
  /** Job title keywords (words ANDed, `"quoted phrase"`, `-exclude`). */
  title?: string;
  /** Country name or code, or a city. */
  region?: string;
  /** ISO 3166-1 alpha-2 country code. */
  country?: string;
  /** `remote`, `hybrid` and/or `onsite`. */
  workplace?: ("remote" | "hybrid" | "onsite")[];
  /** `1h` to `72h` or `1d` to `30d`. */
  postedWithin?: string;
  /** Skills that must all match. */
  skills?: string[];
  /** `intern`, `entry`, `mid`, `senior`, `lead`, `executive`. */
  seniority?: string[];
  /** `full_time`, `part_time`, `contract`, `internship`, `temporary`. */
  employmentType?: string[];
  /** `true` keeps only postings that sponsor visas. */
  visaSponsorship?: boolean;
  /** Minimum yearly salary. */
  salaryMin?: number;
  /** ISO 4217 currency of `salaryMin`. */
  salaryCurrency?: string;
  /** Postings per request, 1 to 50. Defaults to 25. */
  limit?: number;
  /** Requests to make, following `next_cursor`. Defaults to 1. */
  maxPages?: number;
  /** Ask the API for the posting text and add it to `pageContent`. */
  includeDescription?: boolean;
}

function toJobDocument(job: JobPosting, includeDescription: boolean): Document {
  const head = [job.title, job.company, job.location];
  if (includeDescription) head.push(job.description);
  const metadata: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(job)) {
    // The description goes in pageContent, so it is not repeated in metadata.
    if (
      key === "people" ||
      key === "contact_lookup_source" ||
      key === "description"
    )
      continue;
    if (value !== undefined && value !== null) metadata[key] = value;
  }
  return new Document({
    pageContent: head.filter(Boolean).join("\n"),
    metadata,
  });
}

/**
 * Load job postings from Spicrawl's job index as `Document`s, one per posting.
 *
 * ```typescript
 * import { SpicrawlJobsLoader } from "@spicrawl/langchain";
 *
 * const loader = new SpicrawlJobsLoader({
 *   title: "data engineer",
 *   workplace: ["remote"],
 *   postedWithin: "7d",
 *   limit: 50,
 *   maxPages: 3,
 *   includeDescription: true,
 * });
 * const docs = await loader.load();
 * ```
 *
 * Each search request costs 2 credits; `maxPages` bounds how many are made. The loader follows
 * `next_cursor` and stops early when the index has no more. The API needs `title` or at least
 * one filter.
 *
 * `pageContent` is the title, company and location, one per line, plus the description when
 * `includeDescription` is set. `metadata` holds the posting's fields (`id`, `platform`,
 * `company`, `apply_url`, `workplace`, `skills`, `salary`, `posted_at`, ...) and never the
 * contact fields.
 */
export class SpicrawlJobsLoader extends BaseDocumentLoader {
  readonly search: JobSearchParams;
  readonly maxPages: number;
  readonly includeDescription: boolean;
  readonly #client: SpicrawlClient;

  constructor(params: SpicrawlJobsLoaderParams = {}) {
    super();
    this.includeDescription = params.includeDescription ?? false;
    this.maxPages = Math.max(1, params.maxPages ?? 1);
    this.search = {
      title: params.title,
      region: params.region,
      country: params.country,
      workplace: params.workplace,
      posted_within: params.postedWithin,
      skills: params.skills,
      seniority: params.seniority,
      employment_type: params.employmentType,
      visa_sponsorship: params.visaSponsorship,
      salary_min: params.salaryMin,
      salary_currency: params.salaryCurrency,
      limit: params.limit ?? 25,
      include_description: this.includeDescription,
    };
    this.#client = new SpicrawlClient(params);
  }

  /** Yield one `Document` per posting, following `next_cursor` up to `maxPages`. */
  async *lazyLoad(): AsyncGenerator<Document> {
    let cursor: string | undefined;
    for (let page = 0; page < this.maxPages; page += 1) {
      const result = await this.#client.jobsSearch({ ...this.search, cursor });
      for (const job of result.jobs ?? []) {
        yield toJobDocument(job, this.includeDescription);
      }
      cursor = result.next_cursor;
      if (!cursor) return;
    }
  }

  async load(): Promise<Document[]> {
    const docs: Document[] = [];
    for await (const doc of this.lazyLoad()) docs.push(doc);
    return docs;
  }
}

export interface SpicrawlCrawlLoaderParams extends SpicrawlClientParams {
  /** Most pages to crawl. Defaults to 10; the maximum depends on your plan. */
  limit?: number;
  /** Link hops from the start URL, 0 to 10. API default: 3. */
  maxDepth?: number;
  /** Crawl only paths that match; `*` matches anything. */
  includePaths?: string[];
  /** Skip paths that match. */
  excludePaths?: string[];
  /** Also crawl subdomains of the start host. */
  allowSubdomains?: boolean;
  /** `include` (API default), `skip` or `only`. */
  sitemap?: "include" | "skip" | "only";
  /** Treat URLs that differ only in the query string as one page. */
  ignoreQueryParams?: boolean;
  /** Hard cap on the credits the crawl may spend. */
  maxCredits?: number;
  /**
   * How each page is fetched: `response_format`, `main_content_only`, `js_render`, `mode`,
   * `wait_for`, `timeout` and `links`.
   */
  scrapeOptions?: ScrapeOptions;
  /** When the crawl does not complete, log it and load its finished pages instead of throwing. */
  continueOnFailure?: boolean;
  /** Milliseconds to wait for the crawl before cancelling it. Defaults to 600000. */
  crawlTimeout?: number;
  /** Milliseconds between status checks. Defaults to 2000. */
  pollInterval?: number;
}

function toCrawlDocument(page: CrawlPage, crawlId: string): Document {
  const metadata: Record<string, unknown> = {
    ...page.metadata,
    source: page.url,
    depth: page.depth,
    target_status: page.target_status,
    credits_charged: page.credits,
    links: page.links,
    crawl_id: crawlId,
  };
  for (const key of Object.keys(metadata)) {
    if (metadata[key] === undefined || metadata[key] === null)
      delete metadata[key];
  }
  return new Document({ pageContent: page.content ?? "", metadata });
}

/**
 * Crawl a site and load one `Document` per fetched page.
 *
 * ```typescript
 * import { SpicrawlCrawlLoader } from "@spicrawl/langchain";
 *
 * const loader = new SpicrawlCrawlLoader("https://example.com/docs", {
 *   limit: 100,
 *   includePaths: ["/docs/*"],
 *   maxCredits: 150,
 * });
 * const docs = await loader.load();
 * ```
 *
 * The loader starts the crawl, waits for it to finish, then reads the `done` pages. It throws a
 * {@link SpicrawlError} with code `CRAWL_FAILED`, `CRAWL_CANCELLED` or `CRAWL_TIMED_OUT` (the
 * crawl is cancelled first), unless `continueOnFailure` is set. The message holds the crawl id.
 *
 * Metadata: `source`, `depth`, `target_status`, `credits_charged`, `crawl_id`, `links` (with
 * `scrapeOptions.links`) and what the page declares: `title`, `description`, `lang`, `canonical`.
 */
export class SpicrawlCrawlLoader extends BaseDocumentLoader {
  readonly url: string;
  readonly crawl: CrawlParams;
  readonly continueOnFailure: boolean;
  readonly crawlTimeout: number;
  readonly pollInterval: number;
  readonly #client: SpicrawlClient;

  constructor(url: string, params: SpicrawlCrawlLoaderParams = {}) {
    super();
    this.url = url;
    this.crawl = {
      limit: params.limit ?? 10,
      max_depth: params.maxDepth,
      include_paths: params.includePaths,
      exclude_paths: params.excludePaths,
      allow_subdomains: params.allowSubdomains,
      sitemap: params.sitemap,
      ignore_query_params: params.ignoreQueryParams,
      max_credits: params.maxCredits,
      scrape_options: params.scrapeOptions,
    };
    this.continueOnFailure = params.continueOnFailure ?? false;
    this.crawlTimeout = params.crawlTimeout ?? 600_000;
    this.pollInterval = params.pollInterval ?? 2_000;
    this.#client = new SpicrawlClient(params);
  }

  async *lazyLoad(): AsyncGenerator<Document> {
    const { id } = await this.#client.crawlStart(this.url, this.crawl);
    const crawl = await this.#client.crawlWait(
      id,
      this.crawlTimeout,
      this.pollInterval,
    );
    const problem = crawlProblem(crawl);
    if (problem) {
      if (!this.continueOnFailure) throw problem;
      console.warn(`Loading the finished pages only. ${problem.message}`);
    }
    for await (const page of this.#client.crawlDonePages(id)) {
      yield toCrawlDocument(page, id);
    }
  }

  async load(): Promise<Document[]> {
    const docs: Document[] = [];
    for await (const doc of this.lazyLoad()) docs.push(doc);
    return docs;
  }
}
