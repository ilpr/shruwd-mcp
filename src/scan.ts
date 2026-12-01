/**
 * `shruwd-mcp scan <domain>`: the free audit's two access checks, run from the
 * user's own machine. No API key, no account, and nothing sent to shruwd.io.
 *
 * It answers what the audit page answers (https://shruwd.io/tools/ai-visibility-audit):
 * what robots.txt says to each AI crawler token, and whether a page's content
 * is in the HTML a crawler receives. The verdicts come from vendor/scan-core.js,
 * which is the audit's own code, bundled (scripts/build-scan-core.mjs). This
 * file adds what a command needs around it: arguments, extra pages, and output.
 *
 * What it deliberately does not do, for the reasons the audit gives:
 *   - send an AI crawler's user agent. From an address the crawler's maker
 *     does not own, that tests how a site treats a spoofed crawler, and sites
 *     that verify crawlers by address refuse those on purpose.
 *   - read anything from the working directory. The domain comes from the
 *     arguments and nowhere else: no .env, no config discovery.
 *   - fetch outside the domain it was given, or a private address. An agent
 *     may pass a host it was handed, so the server's guard stays on.
 */
import {
  assessRawHtml,
  clearScanCache,
  guardedGet,
  robotsVerdictsFor,
  scanDomain,
  scanDomainInput,
  type DomainScanResult,
  type Get,
  type GuardedFailure,
  type GuardedGetOptions,
  type GuardedResult,
  type RawHtmlAssessment,
  type RobotsTokenVerdict,
  type ScanDeps,
} from '../vendor/scan-core.js';

export const AUDIT_URL = 'https://shruwd.io/tools/ai-visibility-audit';
export const MAX_PATHS = 10;

export const USAGE = `Usage: shruwd-mcp scan <domain> [--path /pricing]... [--json]

Checks what a site's robots.txt says to AI crawlers, and whether each page's
content is in its HTML, from this machine. It needs no account or API key and
sends nothing to Shruwd.

  --path <path>  Also check this page on the same site. Up to ${MAX_PATHS}.
  --json         Print the result as JSON.
  --help         Show this text.
`;

// ─── Arguments ──────────────────────────────────────────────────────────────

export interface ScanArgs {
  readonly domain: string;
  /** What was typed, when it was more than the domain (a URL, a subdomain). */
  readonly reducedFrom: string | null;
  readonly paths: readonly string[];
  readonly json: boolean;
}

export type ParsedArgs =
  | { readonly kind: 'scan'; readonly args: ScanArgs }
  | { readonly kind: 'help' }
  | { readonly kind: 'error'; readonly message: string };

const fail = (message: string): ParsedArgs => ({ kind: 'error', message });

/**
 * A `--path` value as the path and query to request, or the reason it is not one.
 *
 * Git Bash rewrites an argument that starts with `/` into a Windows path
 * before the command sees it, so a path may also be given without its slash.
 */
export function normalizePath(raw: string): { path: string } | { error: string } {
  const value = raw.trim();
  if (value.length === 0) return { error: '--path needs a value, such as /pricing.' };
  if (/^[a-zA-Z]:[\\/]/.test(value)) {
    return {
      error:
        `--path got "${value}", which looks like a path your shell rewrote ` +
        '(Git Bash does this to arguments that start with /). Pass it without the leading slash: --path pricing',
    };
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value) || value.startsWith('//')) {
    return { error: `--path takes a path on the same site, such as /pricing, not a URL ("${value}").` };
  }
  if (value.length > 2048) return { error: '--path is too long.' };

  try {
    const url = new URL(value.startsWith('/') ? value : `/${value}`, 'https://path.invalid');
    if (url.host !== 'path.invalid') return { error: `--path takes a path on the same site ("${value}").` };
    return { path: url.pathname + url.search };
  } catch {
    return { error: `--path could not be read as a path ("${value}").` };
  }
}

export function parseScanArgs(argv: readonly string[]): ParsedArgs {
  const positional: string[] = [];
  const paths: string[] = [];
  let json = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === '--help' || arg === '-h') return { kind: 'help' };
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--path' || arg.startsWith('--path=')) {
      const raw = arg === '--path' ? argv[++i] : arg.slice('--path='.length);
      if (raw === undefined) return fail('--path needs a value, such as /pricing.');
      const normalized = normalizePath(raw);
      if ('error' in normalized) return fail(normalized.error);
      if (!paths.includes(normalized.path)) paths.push(normalized.path);
      continue;
    }
    if (arg.startsWith('-')) return fail(`Unknown option ${arg}.`);
    positional.push(arg);
  }

  if (positional.length === 0) return fail('Which site? Pass a domain, such as example.com.');
  if (positional.length > 1) return fail(`One domain at a time (got ${positional.join(', ')}). Use --path for more pages.`);
  const typed = positional[0] as string;
  const domain = scanDomainInput(typed);
  if (domain === null) return fail(`"${typed}" is not a public domain. Pass one such as example.com.`);

  // A URL or a subdomain is reduced to the site's domain, as the audit page does. Say so.
  const host = typed.trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/[/?#].*$/, '');
  const sameSite = host === domain || host === `www.${domain}`;
  const reducedFrom = sameSite ? null : typed.trim();

  // The URL of a page on the site means that page too: `scan https://acme.com/pricing` checks /pricing.
  const rest = typed.trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/^[^/?#]*/, '');
  if (sameSite && rest.startsWith('/')) {
    const page = normalizePath(rest);
    if ('path' in page && page.path !== '/' && !paths.includes(page.path)) paths.unshift(page.path);
  }
  if (paths.length > MAX_PATHS) return fail(`--path can be given at most ${MAX_PATHS} times (got ${paths.length}).`);

  return { kind: 'scan', args: { domain, reducedFrom, paths, json } };
}

// ─── The scan ───────────────────────────────────────────────────────────────

export interface PageResult {
  /** The path that was asked for. `/` is the homepage. */
  readonly path: string;
  /** The URL that answered, after redirects. Null when the page could not be fetched. */
  readonly url: string | null;
  readonly status: number | null;
  /** Why it could not be fetched. Null when it was. */
  readonly failure: GuardedFailure | null;
  /** Whether the page's content is in its HTML. Null when the page could not be fetched. */
  readonly assessment: RawHtmlAssessment | null;
  /** What robots.txt says about this page, per AI crawler token. `robots.path` is the path judged. */
  readonly robots: DomainScanResult['robots'];
  /** Set when something about this page needs saying that the fields above cannot. */
  readonly note: string | null;
}

export interface ScanReport {
  readonly domain: string;
  readonly checkedAt: string;
  /** The homepage first, then each `--path` in the order given. */
  readonly pages: readonly PageResult[];
  /** What this command cannot tell, so a reader of the JSON does not claim it. */
  readonly notChecked: readonly string[];
}

export const NOT_CHECKED: readonly string[] = [
  'Whether a firewall or CDN turns the real AI crawlers away. This command fetches as a browser and never sends ' +
    "an AI crawler's user agent: from an address the crawler's maker doesn't own, that would test how the site " +
    'treats a fake crawler. The site\'s server or CDN logs show what the real ones got.',
  `Whether AI answers name the brand. Shruwd measures that with a free account: ${AUDIT_URL}`,
];

/** Who is asking. The user agent is a browser's (the guard sets it), so this header says what it really is. */
export function scanIdentity(version: string): GuardedGetOptions['identity'] {
  return { header: 'x-shruwd-scan', value: `shruwd-mcp scan ${version} (run on the user's own machine; ${AUDIT_URL})` };
}

const isRobotsRequest = (url: string): boolean => {
  try {
    return new URL(url).pathname === '/robots.txt';
  } catch {
    return false;
  }
};

export async function runScan(
  args: Pick<ScanArgs, 'domain' | 'paths'>,
  options: { readonly version: string; readonly deps?: ScanDeps },
): Promise<ScanReport> {
  const deps = options.deps ?? { get: guardedGet, now: Date.now };
  const identity = scanIdentity(options.version);

  // Every request goes through here: the audit's own homepage and robots.txt
  // requests, and the extra pages below. The robots.txt answer and the options
  // the audit fetched the homepage with are kept, so an extra page is fetched
  // the same way and judged against the same file without a second request.
  const seen: { robots: GuardedResult | null; pageOptions: GuardedGetOptions | null } = { robots: null, pageOptions: null };
  const get: Get = async (url, domain, requestOptions) => {
    const ours = { ...requestOptions, identity };
    const robots = isRobotsRequest(url);
    if (!robots && seen.pageOptions === null) seen.pageOptions = ours;
    const result = await deps.get(url, domain, ours);
    if (robots && result.ok) seen.robots = result;
    return result;
  };

  // The audit keeps a result for ten minutes, which suits a server. Here a kept
  // result would skip the requests this run has to see.
  clearScanCache();
  const home = await scanDomain(args.domain, { get, now: deps.now });

  const robotsBody = seen.robots?.ok ? seen.robots.body : '';
  const robotsOrigin = home.robots.url ? new URL(home.robots.url).origin : null;
  const origin = home.homepage.url ? new URL(home.homepage.url).origin : (robotsOrigin ?? `https://${args.domain}`);

  /** The site's robots.txt, read for another path. The state is the audit's; only the verdicts are per path. */
  const robotsFor = (path: string): DomainScanResult['robots'] => {
    let verdicts: readonly RobotsTokenVerdict[] = [];
    if (home.robots.state === 'ok') verdicts = robotsVerdictsFor(robotsBody, path);
    if (home.robots.state === 'none') verdicts = robotsVerdictsFor('', path);
    return { ...home.robots, path, verdicts };
  };

  const pages: PageResult[] = [
    {
      path: '/',
      url: home.homepage.url,
      status: home.homepage.status,
      failure: home.homepage.failure,
      assessment: home.homepage.assessment,
      robots: home.robots,
      note: null,
    },
  ];

  for (const path of args.paths) {
    if (path === '/') continue;
    const fetchOptions: GuardedGetOptions = seen.pageOptions ?? { accept: 'text/html,*/*;q=0.5', identity };
    const page = await get(origin + path, args.domain, fetchOptions);

    if (!page.ok) {
      pages.push({ path, url: null, status: null, failure: page.reason, assessment: null, robots: robotsFor(path), note: null });
      continue;
    }

    const answered = new URL(page.url);
    const assessment = assessRawHtml({ html: page.body, status: page.status, contentType: page.contentType });
    const base = { path, url: page.url, status: page.status, failure: null, assessment };

    // robots.txt is per host. A page that ends up on another host of the same
    // site is governed by a file this run did not read.
    if (robotsOrigin !== null && answered.origin !== robotsOrigin) {
      pages.push({
        ...base,
        robots: { url: null, state: 'unreadable', status: null, servedHtml: false, path: answered.pathname + answered.search, verdicts: [] },
        note: `This page is served from ${answered.host}, which has its own robots.txt. Only ${robotsOrigin}/robots.txt was read, so nothing is known about this page's.`,
      });
      continue;
    }

    pages.push({ ...base, robots: robotsFor(answered.pathname + answered.search), note: null });
  }

  return { domain: home.domain, checkedAt: home.checkedAt, pages, notChecked: NOT_CHECKED };
}

// ─── Output for a person ────────────────────────────────────────────────────

const count = (n: number): string => new Intl.NumberFormat('en-US').format(n);

const FETCH_FAILURES: Record<GuardedFailure, string> = {
  timeout: 'It did not answer within eight seconds.',
  unreachable: 'The connection failed. Check the spelling, and that the site is up.',
  not_public: 'The name does not resolve to a public address.',
  off_site: 'It redirects to a different domain, which this command does not follow. Scan that domain instead.',
  too_many_redirects: 'It redirected more than four times.',
  invalid_target: 'It redirects somewhere this command will not follow.',
};

function notMeasured(reason: string, status: number | null): string {
  if (reason.startsWith('status ')) {
    return `it answered ${status} to this request, which came from this machine with a browser user agent.`;
  }
  if (reason === 'redirect') return 'it answers with a redirect that names no destination.';
  if (reason === 'login wall') return 'it is a login page, which is thin on purpose.';
  if (reason === 'meta refresh') return 'it redirects with a meta refresh, so there is no content at this address.';
  return 'it does not serve HTML.';
}

function contentLines(page: PageResult): string[] {
  if (page.failure) return [`Not fetched. ${FETCH_FAILURES[page.failure]}`];
  const a = page.assessment;
  if (!a) return ['Not measured.'];

  const chars = count(a.visibleTextChars ?? 0);
  if (a.state === 'rendered') return [`Yes. ${chars} characters of text arrive without running JavaScript.`];
  if (a.state === 'js_only') {
    return [
      `No. The HTML carries ${chars} characters of text and an empty #${a.mountNodeId} container` +
        `${a.framework ? ` (${a.framework})` : ''}.`,
      "A crawler that doesn't run JavaScript receives this page without its content. Serve the content in the HTML.",
    ];
  }
  if (a.state === 'thin') {
    return [
      `Unclear. ${chars} characters of text, under the ${count(a.threshold)} this check looks for, and no empty app container it recognises.`,
      'That reads as a short page, but a page built by JavaScript can land here too. It needs a look.',
    ];
  }
  return [`Not measured: ${notMeasured(a.reason ?? '', page.status)}`];
}

function robotsLines(page: PageResult): string[] {
  const robots = page.robots;
  if (page.note) return [page.note];
  if (robots.state === 'unreadable') return ["robots.txt could not be fetched, so this check can't say what it allows."];
  if (robots.state === 'server_error') {
    return [
      `robots.txt returns a server error (${robots.status}). Crawlers treat that as "disallow everything" until it recovers.`,
    ];
  }

  const blocked = robots.verdicts.filter((v) => !v.allowed);
  const allowed = robots.verdicts.filter((v) => v.allowed);
  const lines: string[] = [];

  if (robots.state === 'none') {
    lines.push(`No robots.txt (the request returned ${robots.status}), so nothing is blocked.`);
  } else if (robots.servedHtml && blocked.length === 0) {
    lines.push('The server answers /robots.txt with a web page, not a robots file. Crawlers find no rules in it, so nothing is blocked.');
  }

  for (const v of blocked) {
    const where = v.group.includes('*') ? 'in the rules for every crawler' : 'in rules that name it';
    lines.push(`Blocked: ${v.token}${v.trainingOnly ? ' (training only)' : ''}, by "${v.directive}" on line ${v.line}, ${where}.`);
    if (v.impact) lines.push(`  ${v.impact}`);
  }
  if (allowed.length > 0) lines.push(`Allowed: ${allowed.map((v) => v.token).join(', ')}.`);
  return lines;
}

export function formatReport(report: ScanReport): string {
  const when = `${report.checkedAt.slice(0, 10)} ${report.checkedAt.slice(11, 16)} UTC`;
  const out: string[] = [
    `AI visibility audit of ${report.domain}`,
    `Checked ${when} from this machine, as a browser. Nothing was sent to Shruwd.`,
  ];

  for (const page of report.pages) {
    const name = page.path === '/' ? 'Homepage' : page.path;
    out.push('', page.url ? `${name}  ${page.url}` : name);
    out.push(`  Can AI crawlers fetch it? (robots.txt${page.robots.path !== page.path ? `, for ${page.robots.path}` : ''})`);
    for (const line of robotsLines(page)) out.push(`    ${line}`);
    out.push('  Is the content in the HTML?');
    for (const line of contentLines(page)) out.push(`    ${line}`);
  }

  out.push('', 'Not checked');
  for (const item of report.notChecked) out.push(`  - ${item}`);
  return `${out.join('\n')}\n`;
}

// ─── The command ────────────────────────────────────────────────────────────

export interface ScanCliOptions {
  readonly version: string;
  readonly deps?: ScanDeps;
  readonly stdout?: (text: string) => void;
  readonly stderr?: (text: string) => void;
}

/** Runs the command and returns its exit code: 0 when the scan ran, 1 when the arguments were wrong. */
export async function scanCli(argv: readonly string[], options: ScanCliOptions): Promise<number> {
  const stdout = options.stdout ?? ((text: string) => void process.stdout.write(text));
  const stderr = options.stderr ?? ((text: string) => void process.stderr.write(text));

  const parsed = parseScanArgs(argv);
  if (parsed.kind === 'help') {
    stdout(USAGE);
    return 0;
  }
  if (parsed.kind === 'error') {
    stderr(`shruwd-mcp scan: ${parsed.message}\n\n${USAGE}`);
    return 1;
  }

  const { args } = parsed;
  if (args.reducedFrom !== null) {
    stderr(`shruwd-mcp scan: checking ${args.domain}, the site that ${args.reducedFrom} belongs to.\n`);
  }

  const report = await runScan(args, { version: options.version, ...(options.deps ? { deps: options.deps } : {}) });
  stdout(args.json ? `${JSON.stringify(report, null, 2)}\n` : formatReport(report));
  return 0;
}
