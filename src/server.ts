/**
 * shruwd-mcp — the Shruwd API as MCP tools. `claude-docs/spec/api.md` §6.
 *
 * A transport, not a product: every tool calls one API operation through
 * `@shruwd/sdk` and returns what the API returned. Nothing is computed here,
 * so every property the API keeps — metrics never shown without their
 * interval or below the n = 10 floor, verified and unverified crawler hits
 * never summed, resolution decided only by the recheck — the tools keep too.
 *
 * What this file adds is the descriptions. An agent reads them instead of the
 * spec, so each one carries the rule the agent needs to use the tool well:
 * what `insufficient_data` means, why a short competitor name needs context
 * terms, that a measurement is asynchronous, that `fix_applied` starts a
 * wait it cannot shortcut (14 days, 30 for a listing on someone else's page).
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { ShruwdError, type Shruwd } from '@shruwd/sdk';
import { z } from 'zod';

export const SERVER_NAME = 'shruwd';
// Keep in step with the `version` in package.json and server.json: it is the
// version the MCP client sees, and the one the API meters the call under.
export const SERVER_VERSION = '0.1.15';

// ─── Shared input pieces ────────────────────────────────────────────────────

const brandId = z
  .string()
  .min(1)
  .describe(
    'Brand id or slug, from shruwd_get_workspace, shruwd_list_brands or shruwd_create_brand. ' +
      'The slug is the segment in the dashboard URL (/brands/{slug}).',
  );

const findingId = z
  .string()
  .min(1)
  .describe('Finding id, or its number — the one shown in the dashboard and in its URL.');

// The three reads that can take every engine at once (api.md §2.5, metrics.md
// §3.7): visibility, its series and prompts.
const engine = z
  .enum(['all', 'google_aio', 'google_ai_mode', 'chatgpt', 'gemini', 'perplexity'])
  .describe(
    'all = every engine the brand measures, in one call; google_aio = Google AI Overviews; ' +
      'google_ai_mode = Google AI Mode; chatgpt = ChatGPT; gemini = Gemini; perplexity = Perplexity, asked ' +
      'through its Sonar API. Defaults to google_aio.',
  );

// A factory, not a shared instance: a schema used twice in one tool is emitted
// as a $ref to the first, which directory review reads as a parameter with no
// type.
const day = () => z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD');

const windowDays = z
  .union([z.literal(7), z.literal(30), z.literal(90)])
  .describe('The rolling window in days that each point describes. Defaults to 30.');

const intent = z
  .enum(['informational', 'comparison', 'commercial', 'navigational', 'problem'])
  .describe(
    'Why someone asks the prompt. informational = learning about a topic; comparison = weighing named ' +
      'options; commercial = choosing what to buy; navigational = looking for a specific site; ' +
      'problem = fixing something. Decides which diagnostic rules apply.',
  );

// A factory for the same reason as `day`.
const promptPage = () =>
  z
    .string()
    .min(1)
    .max(2048)
    .describe(
      "The page on the brand's own site that should answer this question, as a full URL on one of its " +
        'own domains. Findings about the question name it. null clears it.',
    );

const aliasInput = z.object({
  alias: z.string().min(1).max(80).describe('An exact string, matched on word boundaries. Not a pattern.'),
  kind: z.enum(['name', 'product', 'abbreviation', 'misspelling']).optional(),
  caseSensitive: z.boolean().optional().describe('True for acronyms ("SAP", not "sap").'),
});

const entityConfig = {
  aliases: z
    .array(aliasInput)
    .optional()
    .describe(
      'Exact strings only. When adding, the name is always matched: list only its other spellings. When ' +
        'setting, the complete list wanted, the name included; omitted, it is the name alone.',
    ),
  domains: z
    .array(z.string())
    .optional()
    .describe('Hosts or URLs; reduced to registrable domains. A citation of one counts for this entity.'),
  channels: z
    .array(z.string().max(300))
    .max(5)
    .optional()
    .describe(
      'YouTube channels the company publishes on, as the channel URL YouTube shows ' +
        '(https://www.youtube.com/@name) or the @handle. A cited video on one counts for this entity. ' +
        'Optional; when setting, omit it to leave the channels as they are, [] to remove them.',
    ),
  exclusions: z
    .array(z.string().max(80))
    .optional()
    .describe('Literal phrases that contain an alias but are not the entity ("arc welding" for "Arc").'),
  contextTerms: z
    .array(z.string().max(80))
    .optional()
    .describe(
      'When given, a mention counts only if one of these words appears near it. REQUIRED for names of ' +
        'six characters or fewer and for common English words; the API refuses such names without them.',
    ),
};

// ─── Result shaping ─────────────────────────────────────────────────────────

function ok(value: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

function failed(error: unknown): CallToolResult {
  const body =
    error instanceof ShruwdError
      ? {
          error: {
            status: error.status,
            code: error.code,
            message: error.message,
            retryable: error.retryable,
            ...(error.details ? { details: error.details } : {}),
          },
        }
      : { error: { code: 'unexpected', message: error instanceof Error ? error.message : String(error) } };
  return { isError: true, content: [{ type: 'text', text: JSON.stringify(body, null, 2) }] };
}

async function call(fn: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    return ok(await fn());
  } catch (error) {
    return failed(error);
  }
}

// Every hint explicit: directory review (ChatGPT plugins) refuses a tool whose
// destructiveHint is left to the default. openWorldHint is false because a
// tool reads and writes the caller's own Shruwd workspace; the ones that reach
// outside it — reading a site, asking the AI engines, a finding's recheck —
// set it true. destructiveHint is true for any write that deletes or
// overwrites, even when it can be redone: OpenAI's plugin guidelines, re-read
// 2026-11-03 ("Being able to undo an action does not, by itself, justify
// setting destructiveHint to false"; providers/mcp-clients.md §9).
const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;
const REMOVE = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false } as const;

// ─── The server ─────────────────────────────────────────────────────────────

export function createShruwdMcpServer(shruwd: Shruwd): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      instructions:
        'Shruwd measures how a brand appears in AI-generated answers (Google AI Overviews, Google AI ' +
        'Mode, ChatGPT, Gemini and Perplexity), diagnoses why it is or is not cited, recommends a specific fix, and re-checks whether ' +
        'the fix moved anything. Start with shruwd_get_workspace. Measurement is asynchronous: creating a ' +
        'brand or running a measurement schedules work whose results arrive over the following hours. ' +
        'Every metric is either a point estimate with a 95% interval and n, or an explicit ' +
        '"insufficient_data" / "undefined" state. insufficient_data is not zero — never report it as a number. ' +
        'The API key, or the sign-in that connected this app, is bound to one workspace and reaches its ' +
        'holder\'s brands there: every brand for the workspace owner, a member\'s own brands otherwise. ' +
        'It acts with the holder\'s role on each brand: reads need viewer, writes editor, minting an ingest ' +
        'token admin; creating or archiving a brand needs the owner. A brand the holder cannot reach is a ' +
        '404. Refusals are 403 not_a_member and 403 insufficient_role.',
    },
  );

  // Every tool's title goes into annotations.title too: directory listings
  // read it from there, clients from the top-level title.
  const register: typeof server.registerTool = (name, config, cb) =>
    server.registerTool(name, { ...config, annotations: { ...config.annotations, title: config.title } }, cb);

  // ── Workspace and brands ──────────────────────────────────────────────

  register(
    'shruwd_get_workspace',
    {
      title: 'Get workspace',
      description:
        'The plan, the entitlements in force (brands, the workspace-wide prompt pool, members, engines, ' +
        'cadence, history window, rechecks per month, and maxVisibleFindings — how many findings the plan ' +
        'shows in full), usage against the period allowance including activePrompts against ' +
        'promptsAllowance, whether the caller is the workspace owner or a member, and the brands the ' +
        'caller can reach with their role on each. Call this first: the role on a brand decides which of ' +
        'these tools are allowed on it. Usage is the whole workspace\'s, since the pools are shared.',
      annotations: READ,
    },
    () => call(() => shruwd.workspace.get()),
  );

  register(
    'shruwd_list_brands',
    {
      title: 'List brands',
      description:
        'The active brands the caller can reach, with their prompt and competitor counts and the ' +
        'caller\'s role on each.',
      annotations: READ,
    },
    () => call(() => shruwd.brands.list()),
  );

  register(
    'shruwd_get_brand',
    {
      title: 'Get brand',
      description:
        'One brand with its pipeline health: last successful cycle, next scheduled cycle, run success ' +
        'rate, log-ingest continuity and connection states. Check this before treating a flat metric as ' +
        'a signal — "nothing ran" and "nothing was mentioned" look identical in a chart.',
      inputSchema: { brandId },
      annotations: READ,
    },
    ({ brandId }) => call(() => shruwd.brands.get(brandId)),
  );

  register(
    'shruwd_create_brand',
    {
      title: 'Create brand',
      description:
        'Creates a brand, its self entity (one alias = the name, one domain = the registrable domain) and ' +
        'the first measurement cycle. If the account has no workspace yet, one is created on the free ' +
        'tier. The response says which engines the plan measures and whether a first cycle was planted. ' +
        'On the free tier "snapshot" is "planned" or "already_taken": a domain gets one free measurement ' +
        'ever, across all accounts. Add competitors first (shruwd_add_competitor), then every prompt in ' +
        'one shruwd_add_prompts call: the first cycle starts within minutes of the first prompts and ' +
        'measures only the prompts and competitors that exist then. The name is the brand\'s own first ' +
        'alias, so a short (six characters or fewer) or common-word name is refused with ' +
        'context_terms_required until contextTerms are given, as for a competitor. Requires the ' +
        'workspace owner: a key held by a member is refused with 403 insufficient_role.',
      inputSchema: {
        name: z.string().min(1).max(120),
        domain: z.string().min(1).describe('Host or URL; reduced to the registrable domain (www.x.com/p → x.com).'),
        timezone: z.string().optional().describe('IANA zone for day boundaries. Defaults to UTC.'),
        contextTerms: entityConfig.contextTerms,
      },
      annotations: WRITE,
    },
    ({ name, domain, timezone, contextTerms }) =>
      call(() =>
        shruwd.brands.create({
          name,
          domain,
          ...(timezone !== undefined ? { timezone } : {}),
          ...(contextTerms !== undefined ? { contextTerms } : {}),
        }),
      ),
  );

  register(
    'shruwd_update_brand',
    {
      title: 'Update brand',
      description:
        'Renames a brand or changes its timezone. The name is for display; matching uses the self ' +
        "entity's aliases (shruwd_set_entity). The timezone moves the day boundary for cycles and " +
        'rollups from the next cycle on. The domain cannot change: it defines the self entity, so a new ' +
        'domain is a new brand.',
      inputSchema: {
        brandId,
        name: z.string().min(1).max(120).optional(),
        timezone: z.string().optional().describe('IANA zone.'),
      },
      annotations: { ...WRITE, idempotentHint: true },
    },
    ({ brandId, name, timezone }) =>
      call(() =>
        shruwd.brands.update(brandId, {
          ...(name !== undefined ? { name } : {}),
          ...(timezone !== undefined ? { timezone } : {}),
        }),
      ),
  );

  register(
    'shruwd_archive_brand',
    {
      title: 'Archive brand',
      description:
        'Archives a brand. Nothing is deleted; scheduling stops and history stays. Requires the ' +
        'workspace owner: a key held by a member is refused with 403 insufficient_role. Ask before using this.',
      inputSchema: { brandId },
      annotations: REMOVE,
    },
    ({ brandId }) => call(() => shruwd.brands.archive(brandId)),
  );

  // ── Prompts ───────────────────────────────────────────────────────────

  register(
    'shruwd_list_prompts',
    {
      title: 'List prompts',
      description:
        'The brand\'s prompts. With an engine, each prompt carries its coverage over the window: how ' +
        'often the brand was mentioned in answers to it. Per-prompt n is small (three repetitions per ' +
        'cycle), so coverage is often insufficient_data; that is correct, not missing data. engine "all" ' +
        'gives each prompt its coverage on every engine under "byEngine": where a question is lost on one ' +
        'engine and not the others.',
      inputSchema: {
        brandId,
        engine: engine.optional(),
        from: day().optional(),
        to: day().optional(),
        includeInactive: z.boolean().optional(),
      },
      annotations: READ,
    },
    ({ brandId, engine, from, to, includeInactive }) =>
      call(() =>
        shruwd.prompts.list(brandId, {
          ...(engine !== undefined ? { engine } : {}),
          ...(from !== undefined ? { from } : {}),
          ...(to !== undefined ? { to } : {}),
          ...(includeInactive ? { includeInactive: '1' } : {}),
        }),
      ),
  );

  register(
    'shruwd_add_prompts',
    {
      title: 'Add prompts',
      description:
        'Adds prompts — the questions asked of each engine every cycle. Write them the way a buyer would ' +
        'type them, without the brand name unless the intent is navigational. 1–500 characters each. ' +
        'The batch is atomic: if it would exceed the plan\'s prompt allowance — one pool shared across ' +
        'every brand in the workspace, not a per-brand limit — nothing is added and the error carries ' +
        'limit, current and submitted. On a new brand the first measurement starts within minutes of ' +
        'the first prompts and covers only what exists then, so add its competitors before this and ' +
        'every prompt in one call. Prompts from shruwd_suggest_setup carry a page: pass it with each ' +
        'one, or the findings about that question have no page of the brand\'s to name.',
      inputSchema: {
        brandId,
        prompts: z
          .array(
            z.object({
              text: z.string().min(1).max(500),
              intent,
              tags: z.array(z.string().max(40)).optional(),
              page: promptPage().optional(),
            }),
          )
          .min(1),
      },
      annotations: WRITE,
    },
    ({ brandId, prompts }) => call(() => shruwd.prompts.add(brandId, prompts)),
  );

  register(
    'shruwd_update_prompt',
    {
      title: 'Update prompt',
      description:
        'Edits a prompt by its promptGroupId. Changing text or intent creates a new version under the ' +
        'same group — history stays attached to the version that produced it. tags, active and page change ' +
        "in place. Reactivating counts against the plan limit. page is the page on the brand's own site " +
        'that should answer the question: when a finding on a prompt has recommendation.target null, or ' +
        "names the wrong page, set it here (the finding's subjectRef is the promptGroupId). Findings name " +
        'it from the next measurement, not at once.',
      inputSchema: {
        promptGroupId: z.string().min(1),
        text: z.string().min(1).max(500).optional(),
        intent: intent.optional(),
        tags: z.array(z.string().max(40)).optional(),
        active: z.boolean().optional(),
        page: promptPage().nullable().optional(),
      },
      annotations: WRITE,
    },
    ({ promptGroupId, text, intent, tags, active, page }) =>
      call(() =>
        shruwd.prompts.update(promptGroupId, {
          ...(text !== undefined ? { text } : {}),
          ...(intent !== undefined ? { intent } : {}),
          ...(tags !== undefined ? { tags } : {}),
          ...(active !== undefined ? { active } : {}),
          ...(page !== undefined ? { page } : {}),
        }),
      ),
  );

  register(
    'shruwd_remove_prompt',
    {
      title: 'Remove prompt',
      description: 'Deactivates a prompt. Nothing is deleted; its history stays readable.',
      inputSchema: { promptGroupId: z.string().min(1) },
      annotations: REMOVE,
    },
    ({ promptGroupId }) => call(() => shruwd.prompts.remove(promptGroupId)),
  );

  // ── Entities ──────────────────────────────────────────────────────────

  register(
    'shruwd_list_entities',
    {
      title: 'List entities',
      description:
        'The brand itself (isSelf) and every competitor, each with the exact aliases, domains, YouTube ' +
        'channels, exclusions and context terms that decide what counts as a mention or a citation.',
      inputSchema: { brandId },
      annotations: READ,
    },
    ({ brandId }) => call(() => shruwd.entities.list(brandId)),
  );

  register(
    'shruwd_add_competitor',
    {
      title: 'Add competitor',
      description:
        'Adds a competitor. Matching is exact, on word boundaries — no fuzzy matching, ever — because a ' +
        'false positive silently corrupts every metric. That is also why a short name or alias (six characters ' +
        'or fewer) or a common English word ("Arc", "Linear", "Notion") is refused without contextTerms: ' +
        'those names appear in sentences that are not about the company. Give one or two category words ' +
        'as context terms ("project management", "crm") and the mention counts only when one appears nearby. ' +
        'Include the competitor\'s domain so citations of it are attributed, and its YouTube channel if it ' +
        'has one so its cited videos are too. On a new brand, add ' +
        'competitors before any prompt: the first measurement starts as soon as prompts exist, and a ' +
        'competitor added after it is not in it.',
      inputSchema: { brandId, name: z.string().min(1).max(120), ...entityConfig },
      annotations: WRITE,
    },
    ({ brandId, name, aliases, domains, channels, exclusions, contextTerms }) =>
      call(() =>
        shruwd.entities.add(brandId, {
          name,
          ...(aliases !== undefined ? { aliases } : {}),
          ...(domains !== undefined ? { domains } : {}),
          ...(channels !== undefined ? { channels } : {}),
          ...(exclusions !== undefined ? { exclusions } : {}),
          ...(contextTerms !== undefined ? { contextTerms } : {}),
        }),
      ),
  );

  register(
    'shruwd_set_entity',
    {
      title: 'Set entity configuration',
      description:
        'Sets the DESIRED aliases, domains, exclusions and context terms of an entity (the brand\'s own ' +
        'self entity included). Send the full lists: what is missing is closed as of now, what is new is ' +
        'added, what is unchanged is untouched, and past measurements keep the aliases that were valid ' +
        'when they ran. YouTube channels are the exception: omitted, they stay as they are. Read ' +
        'shruwd_list_entities first.',
      inputSchema: { entityId: z.string().min(1), ...entityConfig },
      annotations: { ...WRITE, destructiveHint: true, idempotentHint: true },
    },
    ({ entityId, aliases, domains, channels, exclusions, contextTerms }) =>
      call(() =>
        shruwd.entities.set(entityId, {
          ...(aliases !== undefined ? { aliases } : {}),
          ...(domains !== undefined ? { domains } : {}),
          ...(channels !== undefined ? { channels } : {}),
          ...(exclusions !== undefined ? { exclusions } : {}),
          ...(contextTerms !== undefined ? { contextTerms } : {}),
        }),
      ),
  );

  register(
    'shruwd_remove_entity',
    {
      title: 'Remove competitor',
      description: 'Closes a competitor as of now. The brand\'s own entity cannot be removed.',
      inputSchema: { entityId: z.string().min(1) },
      annotations: REMOVE,
    },
    ({ entityId }) => call(() => shruwd.entities.remove(entityId)),
  );

  // ── Discovery ─────────────────────────────────────────────────────────

  register(
    'shruwd_list_suggestions',
    {
      title: 'List competitor suggestions',
      description:
        'Names the AI answers use that the brand does not track yet — the products a person would ' +
        'recognise as competitors but never added. Each comes with the share of answers that named ' +
        'it (e.g. 0.34 = in 34% of a prompt cluster\'s responses) and, when the answers linked it, ' +
        'its domain. Review them with the user: accept the real competitors (they then count in ' +
        'share of voice), dismiss the rest. Suggestions appear only after a measurement cycle has ' +
        'closed.',
      inputSchema: { brandId, state: z.enum(['open', 'accepted', 'dismissed', 'all']).optional() },
      annotations: READ,
    },
    ({ brandId, state }) => call(() => shruwd.suggestions.list(brandId, state ?? 'open')),
  );

  register(
    'shruwd_accept_suggestion',
    {
      title: 'Accept a suggestion as a competitor',
      description:
        'Turns a suggestion into a tracked competitor, with exactly the rules of shruwd_add_competitor: ' +
        'exact aliases only, and a short or common-word name or alias is refused until contextTerms are given. ' +
        'The name and the linked domain are prefilled from the suggestion; pass aliases, domains, ' +
        'exclusions or contextTerms to adjust. Confirm with the user before accepting.',
      inputSchema: {
        suggestionId: z.string().min(1),
        name: z.string().min(1).max(120).optional().describe('Override the suggested name.'),
        ...entityConfig,
      },
      annotations: WRITE,
    },
    ({ suggestionId, name, aliases, domains, channels, exclusions, contextTerms }) =>
      call(() =>
        shruwd.suggestions.accept(suggestionId, {
          ...(name !== undefined ? { name } : {}),
          ...(aliases !== undefined ? { aliases } : {}),
          ...(domains !== undefined ? { domains } : {}),
          ...(channels !== undefined ? { channels } : {}),
          ...(exclusions !== undefined ? { exclusions } : {}),
          ...(contextTerms !== undefined ? { contextTerms } : {}),
        }),
      ),
  );

  register(
    'shruwd_dismiss_suggestion',
    {
      title: 'Dismiss a suggestion',
      description: 'Not a competitor. Quiet for ninety days; suggested again only if the answers still name it.',
      inputSchema: { suggestionId: z.string().min(1) },
      annotations: WRITE,
    },
    ({ suggestionId }) => call(() => shruwd.suggestions.dismiss(suggestionId)),
  );

  // ── Measurement ───────────────────────────────────────────────────────

  register(
    'shruwd_run_measurement',
    {
      title: 'Run a measurement',
      description:
        'Schedules a measurement cycle now: every active prompt, on every entitled engine, repeated as ' +
        'the plan sets (three times on weekly plans, once for the free snapshot). It starts at once and ' +
        'completes over the following day; this response contains only the cycle id. Watch it with shruwd_list_cycles, then read ' +
        'shruwd_get_visibility and shruwd_list_findings. A cycle spends the period\'s run allowance ' +
        '(see shruwd_get_workspace); weekly plans already run one per week, so use this after a change ' +
        'worth measuring. Do not call it to start a new brand: shruwd_create_brand plants the first ' +
        'measurement, and it starts by itself once the brand has prompts. On the free tier that first ' +
        'measurement is the single free one.',
      inputSchema: { brandId },
      annotations: { ...WRITE, openWorldHint: true },
    },
    ({ brandId }) => call(() => shruwd.cycles.run(brandId)),
  );

  register(
    'shruwd_list_cycles',
    {
      title: 'List cycles',
      description:
        'Recent measurement cycles, newest first, with state (pending, running, complete, partial, ' +
        'failed, skipped_quota) and run counts. "partial" means some runs failed; "skipped_quota" means ' +
        'the allowance, the plan or billing stopped it. On a weekly plan the newest is next week\'s ' +
        'cycle, still pending: the newest that is not pending is the current measurement, and its ' +
        'results are in once it is complete or partial.',
      inputSchema: { brandId, limit: z.number().int().min(1).max(100).optional() },
      annotations: READ,
    },
    ({ brandId, limit }) => call(() => shruwd.cycles.list(brandId, limit)),
  );

  register(
    'shruwd_get_visibility',
    {
      title: 'Get visibility',
      description:
        'Mention rate and share of voice for the brand and each competitor on one engine over a window ' +
        '(default: last 30 days), plus per-prompt coverage. Each metric is {state: "ok", point, lo, hi, n} ' +
        '— a proportion with its 95% interval — or {state: "insufficient_data"} when fewer than ten ' +
        'responses exist, or {state: "undefined"}. A metric with state insufficient_data is NOT zero; do ' +
        'not report it as a number, and do not compare two metrics whose intervals overlap as if one were ' +
        'higher. "asOf" is the day the numbers describe. "historyFrom" is set when the window was ' +
        'clamped to the plan\'s history. "modelIds" lists the provider models seen; a change there can ' +
        'move metrics on its own. "intents" pools the per-prompt coverage by question type, each with its ' +
        'own n. Report the brand\'s rate on commercial (buying) questions separately from informational ' +
        'ones, and treat an insufficient_data row as no number. "firstNamed" is how often the entity is the ' +
        'first of the tracked companies an answer names (n = share of voice\'s): a proxy for being the ' +
        'first pick, not a recommendation. engine defaults to google_aio. engine: "all" returns every ' +
        'engine\'s mention rate for each entity in one call ("byEngine"), plus the mention rate across ' +
        'engines: an equal-weight average over the engines that answered through the whole window ' +
        '("engines"; "joining" names any that start later). Use it for an overview. Share of voice, named ' +
        'first, prominence and the per-prompt rows are per engine: for those, call once per engine and ' +
        'report each separately. Findings, rechecks and movement are per engine; never report a change in ' +
        'the cross-engine rate as a result of a fix.',
      inputSchema: { brandId, engine: engine.optional(), from: day().optional(), to: day().optional() },
      annotations: READ,
    },
    ({ brandId, engine, from, to }) =>
      call(() =>
        shruwd.visibility.get(brandId, {
          ...(engine !== undefined ? { engine } : {}),
          ...(from !== undefined ? { from } : {}),
          ...(to !== undefined ? { to } : {}),
        }),
      ),
  );

  register(
    'shruwd_get_visibility_series',
    {
      title: 'Get visibility over time',
      description:
        'The window metric at every cycle close in a range (default: the last ninety days, 30-day window): ' +
        'for the brand and each competitor, mention rate and share of voice per close, each a ' +
        '{state: "ok", point, lo, hi, n} metric or an explicit non-number. Use it to answer "is this ' +
        'changing" — but two points whose intervals overlap have NOT moved, and a change across a ' +
        '"modelChanges" entry may be the provider\'s model rather than the brand (the comparison is ' +
        'confounded). "series" is index-aligned with "points"; null means no rollup row for that close. ' +
        'engine: "all" returns the mention rate across engines at every close, with "engineSets" (the ' +
        'engines in it at each point) and "engineSetChanges", where the set changed: never compare two ' +
        'points across one. Findings, rechecks and movement are per engine; never report a change in the ' +
        'cross-engine rate as a result of a fix.',
      inputSchema: {
        brandId,
        engine: engine.optional(),
        window: windowDays.optional(),
        from: day().optional(),
        to: day().optional(),
      },
      annotations: READ,
    },
    ({ brandId, engine, window, from, to }) =>
      call(() =>
        shruwd.visibility.series(brandId, {
          ...(engine !== undefined ? { engine } : {}),
          ...(window !== undefined ? { window } : {}),
          ...(from !== undefined ? { from } : {}),
          ...(to !== undefined ? { to } : {}),
        }),
      ),
  );

  register(
    'shruwd_get_crawlers',
    {
      title: 'Get crawler activity',
      description:
        'Which AI crawlers fetched the brand\'s site, from its server logs, over a window. verifiedHits ' +
        'were confirmed against the vendor\'s published IP ranges; unverifiedHits merely claimed the ' +
        'user-agent, which anyone can send. Only verified hits are a signal, and the two are never ' +
        'summed. "live_retrieval" bots fetch pages to answer a question now, so a page they cannot fetch ' +
        'cannot be cited in those answers; "training" crawlers collect pages for model training. ' +
        '"coverage" says whether log ingest has been continuous — if not, an absence of hits means nothing.',
      inputSchema: { brandId, from: day().optional(), to: day().optional() },
      annotations: READ,
    },
    ({ brandId, from, to }) =>
      call(() =>
        shruwd.crawlers.get(brandId, {
          ...(from !== undefined ? { from } : {}),
          ...(to !== undefined ? { to } : {}),
        }),
      ),
  );

  register(
    'shruwd_list_crawler_pages',
    {
      title: 'List the pages AI crawlers read most',
      description:
        'Which pages of the brand\'s site AI crawlers fetched most, every bot on a page added up, verified hits only. ' +
        'liveRetrievalHits are fetches for answers being written now (a ChatGPT-User fetch means someone\'s question ' +
        'pulled that page); trainingHits are crawls for model training, which tend to sweep every page evenly, so ' +
        'they say little about which pages matter. Ordered by live retrieval, then training; purpose "training" ' +
        'orders by training instead. bots says which bots fetched each page. Pass contentOnly to drop files, ' +
        'framework data and sign-in pages. A page fetched is not a page cited: shruwd_list_sources says what the ' +
        'answers cite. For one bot, or where errors came from, use shruwd_list_crawler_paths. Kept 90 days.',
      inputSchema: {
        brandId,
        from: day().optional(),
        to: day().optional(),
        purpose: z
          .enum(['live_retrieval', 'training'])
          .optional()
          .describe('Only pages this kind of crawler fetched, ordered by its hits.'),
        contentOnly: z.boolean().optional().describe('Only pages a person reads (contentPage true).'),
        limit: z.number().int().min(1).max(200).optional().describe('How many pages. Defaults to 50.'),
      },
      annotations: READ,
    },
    ({ brandId, from, to, purpose, contentOnly, limit }) =>
      call(() =>
        shruwd.crawlers.pages(brandId, {
          ...(from !== undefined ? { from } : {}),
          ...(to !== undefined ? { to } : {}),
          ...(purpose !== undefined ? { purpose } : {}),
          ...(contentOnly === true ? { contentOnly: '1' as const } : {}),
          ...(limit !== undefined ? { limit } : {}),
        }),
      ),
  );

  register(
    'shruwd_list_crawler_paths',
    {
      title: 'List crawler activity per path',
      description:
        'Which paths each AI crawler fetched and what it got, one row per bot and path, verified hits only. ' +
        'Use status "error" to find where the errors in shruwd_get_crawlers came from. Read contentPage before ' +
        'calling an error a problem: it is false for files and framework data (_payload.json, scripts, images, ' +
        'feeds) and for sign-in and account pages, and a framework data file can 404 to everyone by design. ' +
        'worstStatus tells a missing page (404) from a refusal (403). totalPaths above the rows returned means ' +
        'the list was cut. Per-path detail is kept 90 days.',
      inputSchema: {
        brandId,
        from: day().optional(),
        to: day().optional(),
        bot: z
          .string()
          .min(1)
          .optional()
          .describe('Only this bot: a botId from shruwd_get_crawlers, such as oai_searchbot.'),
        status: z
          .enum(['2xx', '3xx', '4xx', '5xx', 'error'])
          .optional()
          .describe('Only paths that got this answer, most often first. error = 4xx or 5xx.'),
        contentOnly: z.boolean().optional().describe('Only pages a person reads (contentPage true).'),
        limit: z.number().int().min(1).max(200).optional().describe('How many rows. Defaults to 50.'),
      },
      annotations: READ,
    },
    ({ brandId, from, to, bot, status, contentOnly, limit }) =>
      call(() =>
        shruwd.crawlers.paths(brandId, {
          ...(from !== undefined ? { from } : {}),
          ...(to !== undefined ? { to } : {}),
          ...(bot !== undefined ? { bot } : {}),
          ...(status !== undefined ? { status } : {}),
          ...(contentOnly === true ? { contentOnly: '1' as const } : {}),
          ...(limit !== undefined ? { limit } : {}),
        }),
      ),
  );

  register(
    'shruwd_list_sources',
    {
      title: 'List the sources the answers cite',
      description:
        'Which sites and pages the AI answers cite, and whose they are: one row per domain, most-cited first, ' +
        'with its most-cited pages. Use it to see what the engines read for the brand\'s questions, or for one ' +
        "question (pass a promptGroupId, or a finding's subjectRef). kind says whose a domain is: yours, a " +
        'competitor\'s, or a third party (review_directory, forum, wikipedia, video, editorial). rate is the share ' +
        'of answers citing it with its 95% interval; state insufficient_data is not zero, never report it as a ' +
        'number. answers.citingAny is how many answers cite anything at all: where few do (ChatGPT often cites ' +
        'nothing), a share means less. yourAnswers counts answers citing your own pages there, or videos on your ' +
        'named YouTube channel. findings lists the live findings about a source.',
      inputSchema: {
        brandId,
        from: day().optional(),
        to: day().optional(),
        engine: z
          .enum(['google_aio', 'google_ai_mode', 'chatgpt', 'gemini', 'perplexity'])
          .optional()
          .describe(
            "Only this engine's answers. google_aio = Google AI Overviews; google_ai_mode = Google AI Mode; " +
              'chatgpt = ChatGPT; gemini = Gemini; perplexity = Perplexity (its Sonar API).',
          ),
        promptGroupId: z
          .string()
          .min(1)
          .optional()
          .describe("Only the answers to this prompt: a promptGroupId from shruwd_list_prompts, or a finding's subjectRef."),
        limit: z.number().int().min(1).max(100).optional().describe('How many sources. Defaults to 25.'),
      },
      annotations: READ,
    },
    ({ brandId, from, to, engine, promptGroupId, limit }) =>
      call(() =>
        shruwd.sources.list(brandId, {
          ...(from !== undefined ? { from } : {}),
          ...(to !== undefined ? { to } : {}),
          ...(engine !== undefined ? { engine } : {}),
          ...(promptGroupId !== undefined ? { promptGroupId } : {}),
          ...(limit !== undefined ? { limit } : {}),
        }),
      ),
  );

  // ── Findings ──────────────────────────────────────────────────────────

  register(
    'shruwd_list_findings',
    {
      title: 'List findings',
      description:
        'Diagnoses, ordered by severity, then confidence, then estimated impact. Each has a specific ' +
        'recommendation: what to change, where, and which metric should move. confidence: "observed" was ' +
        'measured from first-party data; "inferred" follows a reliable pattern; "heuristic" is a ' +
        'plausible cause that could not be confirmed — treat it as a hypothesis, not a fact. By default ' +
        'the open, acknowledged, fix_applied and rechecking findings; pass states to change that. ' +
        '"queued" counts open findings held back by the weekly cap. On plans that cap visible findings, ' +
        '"locked" counts the rest by severity: they exist and are not returned. When locked.count is above ' +
        'zero, never present the returned findings as the complete set — say how many are withheld.',
      inputSchema: {
        brandId,
        states: z
          .array(
            z.enum(['open', 'acknowledged', 'fix_applied', 'rechecking', 'resolved', 'not_moved', 'dismissed', 'stale']),
          )
          .optional(),
        includeSuppressed: z
          .boolean()
          .optional()
          .describe(
            'Also return held findings: suppressed because a more fundamental finding explains them, or waiting while another fix on the same question is measured (suppressedReason).',
          ),
      },
      annotations: READ,
    },
    ({ brandId, states, includeSuppressed }) =>
      call(() =>
        shruwd.findings.list(brandId, {
          ...(states !== undefined && states.length > 0 ? { states: states.join(',') } : {}),
          ...(includeSuppressed ? { suppressed: '1' } : {}),
        }),
      ),
  );

  register(
    'shruwd_suggest_setup',
    {
      title: 'Suggest prompts and competitors',
      description:
        "Reads the brand's homepage and sitemap and drafts prompts (10 to 25, as many as the workspace's " +
        "prompt pool has room for), each with the page on the brand's site that should answer it or null, " +
        'and up to six competitors. Nothing is saved to the ' +
        'brand: show the draft to the user, then add each competitor they confirm with shruwd_add_competitor, ' +
        'passing its aliases and contextTerms from the draft, ' +
        'and after that the prompts they keep, with their page, in one shruwd_add_prompts call. Returns the stored draft ' +
        'when one exists unless regenerate is true. Three drafts per brand per day; a new draft can take ' +
        'up to a minute.',
      inputSchema: {
        brandId,
        regenerate: z.boolean().optional().describe('Replace the stored draft with a new one.'),
      },
      // regenerate overwrites the stored draft.
      annotations: { ...WRITE, destructiveHint: true, openWorldHint: true },
    },
    ({ brandId, regenerate }) =>
      call(() => shruwd.setup.suggest(brandId, regenerate === undefined ? {} : { regenerate })),
  );

  register(
    'shruwd_list_answers',
    {
      title: 'List latest answers',
      description:
        'The latest individual AI answers for the brand, newest first: the prompt, the engine, whether the brand ' +
        'was named and at what rank, the competitors named and the pages cited. Evidence, not a metric: never ' +
        'compute a rate from these; use shruwd_get_visibility, which withholds numbers below ten answers. ' +
        'To read the answers behind a finding on a prompt, pass its subjectRef as promptGroupId.',
      inputSchema: {
        brandId,
        limit: z.number().int().min(1).max(50).optional().describe('How many answers. Defaults to 10.'),
        promptGroupId: z
          .string()
          .min(1)
          .optional()
          .describe("Only this prompt's answers: a promptGroupId from shruwd_list_prompts, or a finding's subjectRef."),
        engine: z
          .enum(['google_aio', 'google_ai_mode', 'chatgpt', 'gemini', 'perplexity'])
          .optional()
          .describe(
            "Only this engine's answers. google_aio = Google AI Overviews; google_ai_mode = Google AI Mode; " +
              'chatgpt = ChatGPT; gemini = Gemini; perplexity = Perplexity (its Sonar API).',
          ),
      },
      annotations: READ,
    },
    ({ brandId, limit, promptGroupId, engine }) =>
      call(() =>
        shruwd.answers.list(brandId, {
          ...(limit !== undefined ? { limit } : {}),
          ...(promptGroupId !== undefined ? { promptGroupId } : {}),
          ...(engine !== undefined ? { engine } : {}),
        }),
      ),
  );

  register(
    'shruwd_get_finding',
    {
      title: 'Get finding',
      description:
        'One finding with its full evidence, recommendation, and the history of state changes. A finding ' +
        'the plan does not show in full — one counted in a findings list\'s "locked" — is refused with ' +
        '403 not_entitled: it exists, the plan withholds it.',
      inputSchema: { findingId },
      annotations: READ,
    },
    ({ findingId }) => call(() => shruwd.findings.get(findingId)),
  );

  register(
    'shruwd_transition_finding',
    {
      title: 'Transition finding',
      description:
        'Moves a finding: "acknowledged" (seen), "fix_applied" (the recommended change is live), or ' +
        '"dismissed". Order matters: an open finding must be acknowledged before fix_applied, or the ' +
        'call is refused with 409 invalid_transition. fix_applied captures a baseline of the affected ' +
        'prompts and starts the wait: 14 days, 30 for a listing on someone else\'s page (the gatekeeper and ' +
        'competitor findings), and a fix to a page of the brand\'s own site also waits until the change is ' +
        'live and, with Search Console connected, Google has re-read the page. A recheck then measures again, and the finding becomes ' +
        '"resolved" ONLY if the movement gates pass (a significant change whose 95% interval excludes zero, ' +
        'and at least five points of change), else "not_moved", whose verdict says which outcome it was ' +
        '(rising but not proven, no change, fell, model changed, too few answers). ACCESS findings are ' +
        'instead confirmed from the site\'s own logs, ' +
        'robots.txt or page, with no wait and no recheck spent. Neither resolved nor not_moved can be ' +
        'set here. Do not mark fix_applied until the change is actually deployed; the baseline is taken ' +
        'at that moment. A finding withheld by the plan is refused with 403 not_entitled.',
      inputSchema: {
        findingId,
        to: z.enum(['acknowledged', 'fix_applied', 'dismissed']),
        note: z.string().max(2000).optional().describe('What was done, for the record.'),
      },
      // fix_applied starts a recheck that asks the AI engines again, or reads the site.
      annotations: { ...WRITE, openWorldHint: true },
    },
    ({ findingId, to, note }) =>
      call(() => shruwd.findings.transition(findingId, { to, ...(note !== undefined ? { note } : {}) })),
  );

  // ── Connections ───────────────────────────────────────────────────────

  register(
    'shruwd_create_ingest_token',
    {
      title: 'Create log-drain token',
      description:
        'Mints the token the brand\'s server sends its access logs with, and returns the endpoint to ' +
        'POST them to plus a `setup` object with three routes: an HTTP log drain (Vercel on Pro or ' +
        'Enterprise, Netlify on Enterprise, Fly), a Cloudflare Logpush HTTP destination (Enterprise ' +
        'zones; the destinationUrl embeds the token), or the reference forwarder Worker (any other Cloudflare plan or CDN-served site). ' +
        'The token is shown once and never again; previous tokens are revoked. Ask which platform the ' +
        'site runs on, then give the user that route\'s values verbatim. Logs power the crawler view ' +
        'and the highest-confidence findings. Requires the admin role on the brand: a key held by an ' +
        'editor or viewer there is refused with 403 insufficient_role.',
      inputSchema: { brandId, label: z.string().max(80).optional() },
      annotations: { ...WRITE, destructiveHint: true },
    },
    ({ brandId, label }) => call(() => shruwd.connections.createIngestToken(brandId, label)),
  );

  return server;
}
