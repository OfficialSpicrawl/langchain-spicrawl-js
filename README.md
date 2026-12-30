# @spicrawl/langchain

[![npm version](https://img.shields.io/npm/v/@spicrawl/langchain.svg)](https://www.npmjs.com/package/@spicrawl/langchain)
[![npm downloads](https://img.shields.io/npm/dm/@spicrawl/langchain.svg)](https://www.npmjs.com/package/@spicrawl/langchain)

[LangChain.js](https://docs.langchain.com/oss/javascript/langchain/overview) integration for
[Spicrawl](https://docs.spicrawl.com), a web scraping API that returns any URL as clean markdown,
rendering JavaScript when the page needs it. It is the TypeScript twin of the Python package
[`langchain-spicrawl`](https://pypi.org/project/langchain-spicrawl/).

| Component | Class | Use it to |
|---|---|---|
| Document loader | `SpicrawlLoader` | Turn URLs into `Document`s (markdown content plus metadata) for RAG and indexing |
| Tool | `SpicrawlScrapeTool` | Let an agent open a URL and read it |
| Tool | `SpicrawlJobSearchTool` | Let an agent search job postings (remote, region, skills, salary, ...) |
| Tool | `SpicrawlBrandTool` | Let an agent get a site's logos, colors, fonts and social links |
| Document loader | `SpicrawlJobsLoader` | Turn job-search results into `Document`s, one per posting |
| Tool | `SpicrawlMapTool` | Let an agent list the URLs of a site |
| Tool | `SpicrawlCrawlTool` | Let an agent read several pages of a site |
| Document loader | `SpicrawlCrawlLoader` | Crawl a site into `Document`s, one per page |
| Toolkit | `SpicrawlToolkit` | Give an agent every tool: also batch, monitors, webhooks, sessions, cloud browser, usage and request log |

## Installation

```bash
npm install @spicrawl/langchain @langchain/core
```

Requires Node.js 20 or later. Create an API key in the
[Spicrawl dashboard](https://app.spicrawl.com/dashboard/keys) and export it. Keys start with
`spicrawl_live_` (spends credits) or `spicrawl_test_`.

```bash
export SPICRAWL_API_KEY="spicrawl_live_..."
```

## Document loader

```typescript
import { SpicrawlLoader } from "@spicrawl/langchain";

const loader = new SpicrawlLoader(["https://example.com", "https://example.org"]);
const docs = await loader.load();

console.log(docs[0].pageContent);
// 'Example Domain\n\nThis domain is for use in documentation examples without needing permission. ...'
console.log(docs[0].metadata);
// {
//   source: 'https://example.com', final_url: 'https://example.com/', target_status: 200,
//   credits_charged: 1, engine: 'fetch', cache_state: 'hit', request_id: '01M4QYNXGPFF9VRGS64F0JE092'
// }
```

`lazyLoad()` yields documents one by one. With no engine options the loader runs `mode=auto`: a plain fetch, then JavaScript rendering,
then a full browser, only when the step before was blocked or empty. A page that loads part of its
content with scripts stays on the fetch, so set `js_render: true` for it. Any other
`POST /v1/scrape` option goes in `scrapeOptions`. Browser-only options such as `wait_for`,
`actions` or `screenshot` are refused with 400 unless you also set `js_render: true`:

```typescript
const loader = new SpicrawlLoader("https://example.com/pricing", {
  scrapeOptions: { js_render: true, wait_for: ".plans", exclude_tags: ["nav", "footer"] },
  continueOnFailure: true, // log and skip a URL that fails instead of throwing
});

for await (const doc of loader.lazyLoad()) {
  console.log(doc.metadata.source, doc.pageContent.length);
}
```

### Index pages for RAG

```typescript
import { MemoryVectorStore } from "@langchain/classic/vectorstores/memory";
import { OpenAIEmbeddings } from "@langchain/openai";
import { RecursiveCharacterTextSplitter } from "@langchain/textsplitters";
import { SpicrawlLoader } from "@spicrawl/langchain";

const docs = await new SpicrawlLoader([
  "https://example.com/docs/intro",
  "https://example.com/docs/api",
]).load();
const chunks = await new RecursiveCharacterTextSplitter({
  chunkSize: 1000,
  chunkOverlap: 100,
}).splitDocuments(docs);
const store = await MemoryVectorStore.fromDocuments(chunks, new OpenAIEmbeddings());
console.log(await store.similaritySearch("How do I authenticate?", 3));
```

### Loader parameters

`new SpicrawlLoader(urls, params?)`: `urls` is one URL or an array, scraped one after the other in order.

| Parameter | Default | Meaning |
|---|---|---|
| `apiKey` | `$SPICRAWL_API_KEY` | Spicrawl API key. |
| `baseUrl` | `$SPICRAWL_BASE_URL` or `https://api.spicrawl.com` | API base URL. |
| `scrapeOptions` | `{}` | Extra [`POST /v1/scrape`](https://docs.spicrawl.com/api-reference/scrape/scrape-post) fields sent with every URL. `response_format` is always `markdown`. |
| `continueOnFailure` | `false` | Skip failed URLs (logged with `console.warn`) instead of throwing. |
| `timeout` | `120000` | Milliseconds to wait for each response. |
| `maxRetries` | `2` | Retries of errors the API marks `retryable` (rate limits, timeouts). |

### Metadata

The keys match the Python package, so documents from either are interchangeable in one index.

| Key | Value |
|---|---|
| `source` | The URL you passed |
| `title` | First `#` heading in the markdown (omitted when the page has none) |
| `final_url` | URL after redirects |
| `target_status` | The site's HTTP status |
| `credits_charged` | Credits this page cost |
| `engine` | Rendering tier that served the page: `fetch`, `js` or `browser` |
| `cache_state` | `hit`, `miss` or `bypass` |
| `request_id` | Quote it to Spicrawl support, or look it up with `GET /v1/requests/{id}` |

## Agent tool

```typescript
import { createAgent } from "langchain";
import { SpicrawlScrapeTool } from "@spicrawl/langchain";

const agent = createAgent({
  model: "openai:gpt-4.1", // needs @langchain/openai and OPENAI_API_KEY
  tools: [new SpicrawlScrapeTool({ maxChars: 20_000 })],
});

const result = await agent.invoke({
  messages: [{ role: "user", content: "Read https://example.com and summarize it." }],
});
console.log(result.messages.at(-1)?.content);
```

Call it directly:

```typescript
const tool = new SpicrawlScrapeTool();
await tool.invoke({ url: "https://example.com" });
// 'Example Domain\n\nThis domain is for use in documentation examples without needing permission. ...'
```

The model's arguments are those of the Spicrawl MCP server's scrape tool: `url`, `render`, `format`,
`extract`, `links`, `screenshot`, `actions`, `session_id`, `method`, `body` and the rest of
`POST /v1/scrape`. Without `render` it runs `mode=auto`: a plain fetch, then JavaScript rendering, then a full browser,
climbing only when the step before was blocked or empty, and billing the step that returned the page.
`render: false` forces a plain fetch; `render: true` forces JavaScript rendering, which a page that loads part of its content with scripts needs. The tool sets it itself when `wait_for`, `actions`, `block_resources`, `network_capture` or `scroll_pages` is given and `render` is not. Screenshots and PDFs come back as the
`ToolMessage`'s `artifact`. You fix the rest at construction:

| Parameter | Default | Meaning |
|---|---|---|
| `apiKey` | `$SPICRAWL_API_KEY` | Spicrawl API key. Never serialized or printed. |
| `baseUrl` | `$SPICRAWL_BASE_URL` or `https://api.spicrawl.com` | API base URL. |
| `scrapeOptions` | `{}` | Extra `POST /v1/scrape` fields for every call. |
| `maxChars` | `30000` | The page is cut to this length, with a notice, before it reaches the model. |
| `timeout` | `120000` | Milliseconds to wait for each response. |
| `maxRetries` | `2` | Retries of errors the API marks `retryable`. |

A failure (a blocked page, an exhausted credit allowance, a bad key) throws a `SpicrawlError`.
`createAgent` passes that message back to the model as the tool result, so the agent can react
instead of crashing the run.

## Job search

`SpicrawlJobSearchTool` searches Spicrawl's index of open job postings. Tell the model to use it, not
the scrape tool, to find jobs. It returns one line per posting (`title — company — location —
workplace — apply_url`), then `next_cursor: ...` when there are more, and the credits used.

```typescript
import { SpicrawlJobSearchTool } from "@spicrawl/langchain";

const tool = new SpicrawlJobSearchTool();
console.log(await tool.invoke({ title: "ui ux designer", workplace: ["remote"], limit: 10 }));
// UI/UX Designer — Acme — Remote (EU) — remote — https://jobs.acme.com/apply/123
// ...
// next_cursor: eyJ...
// credits used: 2
```

Arguments: `title`, `region`, `country`, `workplace` (`remote`, `hybrid`, `onsite`), `posted_within`
(`1h`..`72h`, `1d`..`30d`), `skills`, `seniority`, `employment_type`, `visa_sponsorship`,
`salary_min`, `salary_currency`, `limit` (1 to 50) and `cursor`. Remote or work-from-home is
`workplace: ["remote"]`. A search costs 2 credits.

`SpicrawlJobsLoader` takes the same filters (camelCase: `postedWithin`, `employmentType`,
`visaSponsorship`, `salaryMin`, `salaryCurrency`) and makes them `Document`s: `pageContent` is the
title, company and location (plus the description with `includeDescription: true`), `metadata` is
the posting's fields (`apply_url`, `platform`, `workplace`, `skills`, `salary`, `posted_at`, ...).
It follows `next_cursor` for up to `maxPages` requests (default 1).

```typescript
import { SpicrawlJobsLoader } from "@spicrawl/langchain";

const docs = await new SpicrawlJobsLoader({
  title: "data engineer",
  workplace: ["remote"],
  postedWithin: "7d",
  limit: 50,
  maxPages: 3,
  includeDescription: true,
}).load();
console.log(docs[0].metadata.apply_url);
```

## Brand

`SpicrawlBrandTool` returns a site's identity, logos, icons, colors, fonts, images, videos and social
links as a JSON string. Links only, nothing is downloaded. `include` limits the sections.

```typescript
import { SpicrawlBrandTool } from "@spicrawl/langchain";

await new SpicrawlBrandTool().invoke({ url: "https://example.com", include: ["logos", "colors"] });
// '{"url":"https://example.com","final_url":"https://example.com/","logos":[...],"colors":[...],...}'
```

A brand call renders the page in a full browser and costs 8 credits.

## Map and crawl

`SpicrawlMapTool` lists a site's URLs without reading the pages. Arguments: `url`, `limit` (1 to 10000,
default 1000), `include_paths`, `exclude_paths`, `sitemap`, `allow_subdomains` and `render`. Each fetch it makes (the start page, each sitemap
file) is billed as a scrape.

`SpicrawlCrawlTool` follows a site's links and returns the pages as markdown. Arguments: `url`,
`limit` (1 to 50, default 10), `include_paths` and `exclude_paths`. The content is cut to `maxChars`
(30000), shared between the pages. You set `scrapeOptions`, `maxCredits` (default 100), `crawlTimeout`
(default 300000 ms) and `pollInterval` at construction. A crawl that does not complete returns the
pages it finished, and throws only when it finished none.

```typescript
import { SpicrawlCrawlTool, SpicrawlMapTool } from "@spicrawl/langchain";

await new SpicrawlMapTool().invoke({ url: "https://example.com", include_paths: ["/docs/*"] });
await new SpicrawlCrawlTool({ maxCredits: 50 }).invoke({ url: "https://example.com/docs", limit: 5 });
```

`SpicrawlCrawlLoader` is for indexing: it starts a crawl, waits for it and yields every fetched page.

```typescript
import { SpicrawlCrawlLoader } from "@spicrawl/langchain";

const docs = await new SpicrawlCrawlLoader("https://example.com/docs", {
  limit: 100, // default 10
  includePaths: ["/docs/*"],
  maxCredits: 150,
}).load();
console.log(docs[0].metadata.source, docs[0].metadata.title);
```

It also takes `maxDepth`, `excludePaths`, `allowSubdomains`, `sitemap`, `ignoreQueryParams`,
`scrapeOptions`, `crawlTimeout` (default 600000 ms) and `pollInterval`. A crawl that fails, is
cancelled or times out throws a `SpicrawlError` (`CRAWL_FAILED`, `CRAWL_CANCELLED`,
`CRAWL_TIMED_OUT`); a timed-out crawl is cancelled first. With `continueOnFailure: true` it logs that
and loads the finished pages. A page costs 1 credit (3 with `js_render`), `robots.txt` and
each sitemap file 1 each. You can have 2 crawls running at once. See
[Map and crawl](https://docs.spicrawl.com/guides/crawl).

## Toolkit

```typescript
import { createAgent } from "langchain";
import { SpicrawlToolkit } from "@spicrawl/langchain";

const agent = createAgent({
  model: "openai:gpt-4.1",
  tools: new SpicrawlToolkit().getTools(),
});
```

The tool names and arguments follow the Spicrawl MCP server (`spicrawl_*`).

| Area | Tools |
|---|---|
| Web | `spicrawl_scrape`, `spicrawl_map`, `spicrawl_brand`, `spicrawl_jobs_search` |
| Crawl | `spicrawl_crawl_` + `start`, `status`, `pages`, `cancel`*, `spicrawl_crawls_list` |
| Batch | `spicrawl_batch_` + `submit`, `list`, `status`, `results`, `task_content`, `cancel`*, `retry`, `add_items`, `close` |
| Monitors | `spicrawl_monitors_list`, `spicrawl_monitors_latest_changes`, `spicrawl_monitor_` + `get`, `create`, `update`, `delete`*, `check`, `changes`, `pages`, `review` |
| Webhooks | `spicrawl_webhooks_list`, `spicrawl_webhook_` + `get`, `create`*, `update`, `delete`*, `test`, `rotate_secret`*, `deliveries` |
| Sessions | `spicrawl_session_` + `create`, `list`, `get`, `context`*, `release`*, `delete`* |
| Cloud browser | `spicrawl_browser_` + `connect_url`, `live_view`, `control` |
| Usage and log | `spicrawl_usage`, `spicrawl_usage_summary`, `spicrawl_usage_reconciliation`, `spicrawl_requests_list`, `spicrawl_request_get` |

Tools marked * are left out by default. `includeDestructive: true` adds the ones that delete, cancel,
release or rotate; `includeSecrets: true` adds the ones that return a secret (`webhook_create`,
`session_context`); `webhook_rotate_secret` needs both. The one-call `SpicrawlCrawlTool` is not in
the toolkit. The API key needs the scope of each feature; filter the list to give an agent less.

## Cost, retries and errors

- With no engine options a scrape runs `mode=auto`: a fetch costs 1 credit, JavaScript rendering 1
  and a full browser 2, and only the step that returned the page is billed. `js_render: true` forces
  JavaScript rendering and costs 1; `js_render: false` forces a plain fetch. Failures cost 0. A cached result is billed at
  the price of the fetch that stored it. See [Credits](https://docs.spicrawl.com/credits).
- Errors the API marks `retryable` are retried, after `Retry-After`. A dropped connection on a request
  that can bill is never retried, because it may already have run. Crawl status and page reads are
  free, so they are also retried after a dropped connection or a bare 5xx.
- A site that answers 4xx or 5xx (an access-denied page, a 404) throws a `SpicrawlError` with
  `code === "TARGET_STATUS"`; it is not returned as content.
- Every `SpicrawlError` carries `code` (for example `ERR::LIMIT::RATE_LIMITED`), `status`, `retryable`
  and `requestId`. All codes are listed in the [error reference](https://docs.spicrawl.com/errors).

```typescript
import { SpicrawlError, SpicrawlLoader } from "@spicrawl/langchain";

try {
  await new SpicrawlLoader("https://example.com").load();
} catch (err) {
  if (err instanceof SpicrawlError) console.error(err.code, err.status, err.requestId);
  else throw err;
}
```

## Development

```bash
npm install
npm run typecheck   # tsc --noEmit
npm run lint        # eslint + prettier --check
npm test            # unit tests, fetch mocked
npm run build       # ESM + CJS + types into dist/
npm run test:int    # live; needs SPICRAWL_API_KEY, spends credits
```

## License

MIT
