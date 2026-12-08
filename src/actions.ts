import { z } from "zod";

// Browser steps for spicrawl_scrape, the same shape as the Spicrawl MCP server: each step is
// {type, ...fields}, mapped onto the API's keyed shape {kind: {fields}, timeout_ms?, ...}.

const until = z
  .enum(["load", "domcontentloaded", "networkidle"])
  .describe("Load state the new document must reach. Default load.");
const selector = z.string().min(1);

/** Keys every step accepts; they sit beside the kind key in the API shape. */
const meta = {
  timeout_ms: z.number().int().min(1).optional(),
  on_error: z.enum(["fail", "skip"]).optional(),
  label: z.string().optional(),
};

const step = <K extends string, T extends z.ZodRawShape>(type: K, fields: T) =>
  z.object({ type: z.literal(type), ...fields, ...meta }).strict();

const action = z.discriminatedUnion("type", [
  step("click", {
    selector,
    wait_for_navigation: z.boolean().optional(),
    until: until.optional(),
  }),
  step("fill", {
    selector,
    value: z.string(),
    secret: z.boolean().optional().describe("A credential: redacted in logs."),
  }),
  step("wait_for", {
    selector: selector.optional(),
    ms: z.number().int().min(1).optional(),
  }),
  step("wait_for_navigation", { until: until.optional() }),
  step("scroll", {
    y: z.number().int().optional(),
    to_bottom: z.boolean().optional(),
    selector: selector.optional(),
  }),
  step("select", {
    selector,
    value: z.string().optional(),
    values: z.array(z.string()).optional(),
  }),
  step("evaluate", {
    expression: z.string().min(1),
    return_value: z.boolean().optional(),
    await_promise: z.boolean().optional(),
  }),
  step("screenshot", {
    full_page: z.boolean().optional(),
    selector: selector.optional(),
    format: z.enum(["png", "jpeg", "webp"]).optional(),
    quality: z.number().int().min(1).max(100).optional(),
  }),
]);

export const actionsSchema = z
  .array(action)
  .describe(
    'Browser steps run in order before capture. Each step is {type, ...fields}; types: click, fill, wait_for, wait_for_navigation, scroll, select, evaluate, screenshot. Example: [{"type":"click","selector":"#load-more"},{"type":"wait_for","selector":".item"}]. Steps that click, fill or run scripts can change state on the target site: use them only when the user asks.',
  );

export function toApiActions(
  steps: Record<string, unknown>[],
): Record<string, unknown>[] {
  return steps.map(({ type, ...rest }) => {
    const fields: Record<string, unknown> = {};
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(rest)) {
      if (key in meta) out[key] = value;
      else fields[key] = value;
    }
    return { [type as string]: fields, ...out };
  });
}
