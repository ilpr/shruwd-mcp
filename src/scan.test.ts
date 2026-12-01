/**
 * `shruwd-mcp scan`: its arguments, what it asks a site for, and what it
 * reports. The network is injected, so every answer here is a fixture.
 *
 * What the bytes mean (the robots parser, the raw-HTML thresholds) is the
 * audit's own code, bundled into vendor/scan-core.js and tested where it
 * lives. The last suite checks that the bundle is still built from the files
 * it names, whenever those files are present.
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

vi.mock('node:dns/promises', () => ({ lookup: vi.fn() }));

import { lookup } from 'node:dns/promises';
import { guardedGet, robotsVerdictsFor, type GuardedGetOptions, type GuardedResult } from '../vendor/scan-core.js';
import {
  AUDIT_URL,
  MAX_PATHS,
  formatReport,
  normalizePath,
  parseScanArgs,
  runScan,
  scanCli,
  scanIdentity,
  type ScanReport,
} from './scan.js';

const VERSION = '9.9.9';

const LONG = 'Shruwd reads what a crawler receives and says what it found. '.repeat(12);
const RENDERED = `<html><body><main><p>${LONG}</p></main></body></html>`;
const JS_ONLY = '<html><head><title>App</title></head><body><div id="root"></div><script src="/app.js"></script></body></html>';

// Line numbers matter below: GPTBot's rule is on line 6, OAI-SearchBot's on line 9.
const ROBOTS = [
  'User-agent: *',
  'Disallow: /admin/',
  'Disallow: /pricing',
  '',
  'User-agent: GPTBot',
  'Disallow: /',
  '',
  'User-agent: OAI-SearchBot',
  'Disallow: /',
  '',
].join('\n');

const ok = (url: string, body: string, over: Partial<{ status: number; contentType: string }> = {}): GuardedResult => ({
  ok: true,
  url,
  status: 200,
  contentType: 'text/html; charset=utf-8',
  body,
  ...over,
});
const text = (url: string, body: string, status = 200): GuardedResult => ok(url, body, { status, contentType: 'text/plain' });

/** A stub network over a URL -> answer table that records what was asked, and how. */
function site(entries: Record<string, GuardedResult>) {
  const asked: { url: string; domain: string; options: GuardedGetOptions }[] = [];
  return {
    asked,
    urls: () => asked.map((a) => a.url),
    deps: {
      now: () => Date.UTC(2026, 11, 1, 14, 3, 0),
      get: async (url: string, domain: string, options: GuardedGetOptions): Promise<GuardedResult> => {
        asked.push({ url, domain, options });
        return entries[url] ?? { ok: false, reason: 'unreachable' };
      },
    },
  };
}

const ACME = {
  'https://acme.com/': ok('https://acme.com/', RENDERED),
  'https://acme.com/robots.txt': text('https://acme.com/robots.txt', ROBOTS),
  'https://acme.com/pricing': ok('https://acme.com/pricing', JS_ONLY),
};

const scan = (entries: Record<string, GuardedResult>, paths: string[] = []) => {
  const s = site(entries);
  return runScan({ domain: 'acme.com', paths }, { version: VERSION, deps: s.deps }).then((report) => ({ report, ...s }));
};

const verdict = (report: ScanReport, page: number, token: string) => {
  const found = report.pages[page]?.robots.verdicts.find((v) => v.token === token);
  if (!found) throw new Error(`no verdict for ${token} on page ${page}`);
  return found;
};

describe('arguments', () => {
  it('takes a domain, and reduces a URL or a subdomain to the site it belongs to', () => {
    expect(parseScanArgs(['acme.com'])).toEqual({
      kind: 'scan',
      args: { domain: 'acme.com', reducedFrom: null, paths: [], json: false },
    });
    expect(parseScanArgs(['https://www.Acme.com/', '--json'])).toMatchObject({ args: { domain: 'acme.com', reducedFrom: null, json: true } });
    expect(parseScanArgs(['https://blog.acme.co.uk/post?x=1'])).toMatchObject({
      args: { domain: 'acme.co.uk', reducedFrom: 'https://blog.acme.co.uk/post?x=1' },
    });
  });

  it('checks the page too when the site is given as the URL of one', () => {
    expect(parseScanArgs(['https://www.acme.com/pricing?plan=pro#faq', '--path', '/docs'])).toMatchObject({
      args: { domain: 'acme.com', reducedFrom: null, paths: ['/pricing?plan=pro', '/docs'] },
    });
    // A page on another host is not on the site's own origin, so only the note is given.
    expect(parseScanArgs(['https://blog.acme.com/post'])).toMatchObject({ args: { paths: [] } });
    expect(parseScanArgs(['acme.com/pricing'])).toMatchObject({ args: { domain: 'acme.com', paths: ['/pricing'] } });
    expect(parseScanArgs(['https://acme.com/'])).toMatchObject({ args: { paths: [] } });
  });

  it('takes --path in both spellings, with or without its slash, once each', () => {
    expect(parseScanArgs(['acme.com', '--path', '/pricing', '--path=docs/start?tab=2', '--path', '/pricing#plans'])).toMatchObject({
      args: { paths: ['/pricing', '/docs/start?tab=2'] },
    });
  });

  it('says what is wrong with arguments it cannot use', () => {
    const message = (argv: string[]) => {
      const parsed = parseScanArgs(argv);
      return parsed.kind === 'error' ? parsed.message : `not an error: ${parsed.kind}`;
    };
    expect(message([])).toMatch(/Which site/);
    expect(message(['acme.com', 'other.com'])).toMatch(/One domain at a time/);
    expect(message(['localhost'])).toMatch(/not a public domain/);
    expect(message(['127.0.0.1'])).toMatch(/not a public domain/);
    expect(message(['acme.com', '--verbose'])).toMatch(/Unknown option --verbose/);
    expect(message(['acme.com', '--path'])).toMatch(/--path needs a value/);
    expect(message(['acme.com', '--path', 'https://acme.com/pricing'])).toMatch(/not a URL/);
    expect(message(['acme.com', '--path', '//evil.com/x'])).toMatch(/not a URL/);
    const many = Array.from({ length: MAX_PATHS + 1 }, (_, i) => ['--path', `/p${i}`]).flat();
    expect(message(['acme.com', ...many])).toMatch(/at most 10 times/);
  });

  it('recognises a path the shell rewrote, and says how to pass it', () => {
    // Git Bash turns `--path /pricing` into this before the command runs.
    expect(normalizePath('C:/Program Files/Git/pricing')).toEqual({
      error: expect.stringMatching(/your shell rewrote.*--path pricing/),
    });
  });

  it('shows the usage for --help', () => {
    expect(parseScanArgs(['--help'])).toEqual({ kind: 'help' });
    expect(parseScanArgs(['acme.com', '-h'])).toEqual({ kind: 'help' });
  });
});

describe('the scan', () => {
  it('reports each blocked crawler with the rule and line that decided it, and labels a training-only block', async () => {
    const { report, urls } = await scan(ACME);

    expect(urls()).toEqual(['https://acme.com/', 'https://acme.com/robots.txt']);
    expect(report).toMatchObject({ domain: 'acme.com', checkedAt: '2026-12-01T14:03:00.000Z' });
    expect(report.pages).toHaveLength(1);
    expect(report.pages[0]).toMatchObject({ path: '/', url: 'https://acme.com/', status: 200, failure: null, note: null });
    expect(report.pages[0]?.assessment?.state).toBe('rendered');
    expect(report.pages[0]?.robots).toMatchObject({ url: 'https://acme.com/robots.txt', state: 'ok', status: 200, path: '/' });

    expect(verdict(report, 0, 'GPTBot')).toMatchObject({ allowed: false, directive: 'Disallow: /', line: 6, trainingOnly: true });
    expect(verdict(report, 0, 'OAI-SearchBot')).toMatchObject({ allowed: false, directive: 'Disallow: /', line: 9, trainingOnly: false });
    expect(verdict(report, 0, 'OAI-SearchBot').impact).toMatch(/prevents citation/);
    expect(verdict(report, 0, 'ClaudeBot')).toMatchObject({ allowed: true, impact: null });
    expect(report.pages[0]?.robots.verdicts.filter((v) => !v.allowed).map((v) => v.token)).toEqual(['OAI-SearchBot', 'GPTBot']);
  });

  it('checks each --path as its own page, against the one robots.txt', async () => {
    const { report, asked, urls } = await scan(ACME, ['/pricing']);

    // One robots.txt request for the whole run, and the extra page fetched as the homepage was.
    expect(urls()).toEqual(['https://acme.com/', 'https://acme.com/robots.txt', 'https://acme.com/pricing']);
    expect(asked[2]?.options).toEqual(asked[0]?.options);
    expect(asked[2]?.domain).toBe('acme.com');

    const pricing = report.pages[1];
    expect(pricing).toMatchObject({ path: '/pricing', url: 'https://acme.com/pricing', failure: null });
    expect(pricing?.assessment).toMatchObject({ state: 'js_only', mountNodeId: 'root' });
    expect(pricing?.robots).toMatchObject({ state: 'ok', path: '/pricing' });
    // `Disallow: /pricing` is in the rules for every crawler, so it reaches the ones with no group of their own.
    expect(verdict(report, 1, 'ClaudeBot')).toMatchObject({ allowed: false, directive: 'Disallow: /pricing', line: 3, group: ['*'] });
    expect(verdict(report, 0, 'ClaudeBot').allowed).toBe(true);
    // GPTBot has its own group, and only that group applies to it.
    expect(verdict(report, 1, 'GPTBot')).toMatchObject({ allowed: false, line: 6 });
  });

  it('says who is asking, and that it is not the web audit', async () => {
    const { asked } = await scan(ACME, ['/pricing']);
    for (const request of asked) {
      expect(request.options.identity).toEqual(scanIdentity(VERSION));
      expect(request.options.identity.value).toContain(`shruwd-mcp scan ${VERSION}`);
    }
  });

  it('reads a missing robots.txt as no restrictions, on every page', async () => {
    const { report } = await scan(
      { ...ACME, 'https://acme.com/robots.txt': text('https://acme.com/robots.txt', 'Not found', 404) },
      ['/pricing'],
    );
    for (const page of report.pages) {
      expect(page.robots.state).toBe('none');
      expect(page.robots.verdicts).toHaveLength(9);
      expect(page.robots.verdicts.every((v) => v.allowed)).toBe(true);
    }
  });

  it('gives no verdicts when robots.txt answers with a server error, and never calls that unblocked', async () => {
    const { report } = await scan(
      { ...ACME, 'https://acme.com/robots.txt': text('https://acme.com/robots.txt', 'oops', 503) },
      ['/pricing'],
    );
    for (const page of report.pages) expect(page.robots).toMatchObject({ state: 'server_error', status: 503, verdicts: [] });
    const out = formatReport(report);
    expect(out).toMatch(/server error \(503\)/);
    expect(out).not.toMatch(/Allowed:|nothing is blocked/);
  });

  it('reports a page it could not fetch, and still says what robots.txt allows there', async () => {
    const { report } = await scan({ ...ACME, 'https://acme.com/pricing': { ok: false, reason: 'timeout' } }, ['/pricing']);
    expect(report.pages[1]).toMatchObject({ path: '/pricing', url: null, status: null, failure: 'timeout', assessment: null });
    expect(verdict(report, 1, 'ClaudeBot').allowed).toBe(false);
  });

  it('does not judge a page that lands on another host by a robots.txt that is not its own', async () => {
    const { report } = await scan({ ...ACME, 'https://acme.com/docs': ok('https://docs.acme.com/start', RENDERED) }, ['/docs']);
    const docs = report.pages[1];
    expect(docs?.assessment?.state).toBe('rendered');
    expect(docs?.robots).toMatchObject({ state: 'unreadable', url: null, path: '/start', verdicts: [] });
    expect(docs?.note).toMatch(/docs\.acme\.com, which has its own robots\.txt/);
  });

  it('still checks robots.txt and the other pages when the homepage does not answer', async () => {
    const { report, urls } = await scan(
      {
        'https://www.acme.com/robots.txt': text('https://www.acme.com/robots.txt', ROBOTS),
        'https://www.acme.com/pricing': ok('https://www.acme.com/pricing', RENDERED),
      },
      ['/pricing'],
    );
    expect(urls()).toEqual([
      'https://acme.com/',
      'https://www.acme.com/',
      'https://acme.com/robots.txt',
      'https://www.acme.com/robots.txt',
      'https://www.acme.com/pricing',
    ]);
    expect(report.pages[0]).toMatchObject({ url: null, failure: 'unreachable', assessment: null });
    expect(report.pages[0]?.robots.state).toBe('ok');
    expect(report.pages[1]?.assessment?.state).toBe('rendered');
  });

  it('asks the site again on every run', async () => {
    // The audit's server keeps a result for ten minutes. A command must not.
    const first = await scan(ACME);
    const second = await scan({ ...ACME, 'https://acme.com/robots.txt': text('https://acme.com/robots.txt', '', 404) });
    expect(second.urls()).toEqual(first.urls());
    expect(second.report.pages[0]?.robots.state).toBe('none');
  });
});

describe('the output', () => {
  it('prints one section per page and ends on what was not checked', async () => {
    const { report } = await scan(ACME, ['/pricing']);
    const out = formatReport(report);

    expect(out).toContain('AI visibility audit of acme.com\nChecked 2026-12-01 14:03 UTC from this machine, as a browser. Nothing was sent to Shruwd.');
    expect(out).toContain('Homepage  https://acme.com/');
    expect(out).toContain('Blocked: OAI-SearchBot, by "Disallow: /" on line 9, in rules that name it.');
    expect(out).toContain('Blocked: GPTBot (training only), by "Disallow: /" on line 6, in rules that name it.');
    expect(out).toContain('Allowed: ChatGPT-User, PerplexityBot, Perplexity-User, ClaudeBot, Claude-SearchBot, Claude-User, Google-Extended.');
    expect(out).toMatch(/Yes\. [\d,]+ characters of text arrive without running JavaScript\./);

    expect(out).toContain('/pricing  https://acme.com/pricing');
    expect(out).toContain('Blocked: Claude-SearchBot, by "Disallow: /pricing" on line 3, in the rules for every crawler.');
    expect(out).toContain('Blocked: ClaudeBot (training only), by "Disallow: /pricing" on line 3, in the rules for every crawler.');
    expect(out).toMatch(/No\. The HTML carries \d+ characters of text and an empty #root container/);

    expect(out).toMatch(/never sends an AI crawler's user agent/);
    expect(out.trimEnd().endsWith(`Shruwd measures that with a free account: ${AUDIT_URL}`)).toBe(true);
  });

  it('prints the same report as JSON, with the keys the audit uses', async () => {
    const s = site(ACME);
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await scanCli(['acme.com', '--path', '/pricing', '--json'], {
      version: VERSION,
      deps: s.deps,
      stdout: (t) => stdout.push(t),
      stderr: (t) => stderr.push(t),
    });

    expect(code).toBe(0);
    expect(stderr).toEqual([]);
    const report = JSON.parse(stdout.join('')) as ScanReport;
    const keys = (value: object | null | undefined) => Object.keys(value ?? {}).sort();
    expect(keys(report)).toEqual(['checkedAt', 'domain', 'notChecked', 'pages']);
    expect(report.pages.map((p) => p.path)).toEqual(['/', '/pricing']);
    // The audit skill reads these names, on every page alike.
    for (const page of report.pages) {
      expect(keys(page)).toEqual(['assessment', 'failure', 'note', 'path', 'robots', 'status', 'url']);
      expect(keys(page.robots)).toEqual(['path', 'servedHtml', 'state', 'status', 'url', 'verdicts']);
      expect(keys(page.robots.verdicts[0])).toEqual(['allowed', 'directive', 'group', 'impact', 'line', 'token', 'trainingOnly']);
      expect(keys(page.assessment)).toEqual(['framework', 'mountNodeId', 'reason', 'state', 'threshold', 'visibleTextChars']);
    }
    expect(report.notChecked).toHaveLength(2);
  });

  it('exits 1 with the usage when the arguments are wrong, and prints no result', async () => {
    const s = site(ACME);
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await scanCli(['--path', '/pricing'], { version: VERSION, deps: s.deps, stdout: (t) => stdout.push(t), stderr: (t) => stderr.push(t) });

    expect(code).toBe(1);
    expect(stdout).toEqual([]);
    expect(stderr.join('')).toMatch(/Which site\?[\s\S]*Usage: shruwd-mcp scan <domain>/);
    expect(s.asked).toEqual([]);
  });

  it('tells the user when it checks a different host than the one typed', async () => {
    const s = site(ACME);
    const stderr: string[] = [];
    await scanCli(['blog.acme.com'], { version: VERSION, deps: s.deps, stdout: () => {}, stderr: (t) => stderr.push(t) });
    expect(stderr.join('')).toMatch(/checking acme\.com, the site that blog\.acme\.com belongs to/);
  });
});

describe('on the wire', () => {
  const PUBLIC = [{ address: '93.184.216.34', family: 4 }];
  let fetchMock: Mock;

  beforeEach(() => {
    fetchMock = vi.fn(async () => new Response(RENDERED, { status: 200, headers: { 'content-type': 'text/html' } }));
    vi.stubGlobal('fetch', fetchMock);
    (lookup as unknown as Mock).mockImplementation(async () => PUBLIC);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("fetches as a browser and never with an AI crawler's user agent", async () => {
    const options = { accept: 'text/html', identity: scanIdentity(VERSION) };
    expect(await guardedGet('https://acme.com/', 'acme.com', options)).toMatchObject({ ok: true, status: 200 });

    const headers = (fetchMock.mock.calls[0]?.[1] as { headers: Record<string, string> }).headers;
    expect(headers['user-agent']).toMatch(/^Mozilla\/5\.0 /);
    for (const { token } of robotsVerdictsFor('', '/')) {
      expect(JSON.stringify(headers).toLowerCase(), token).not.toContain(token.toLowerCase());
    }
    expect(headers['x-shruwd-scan']).toContain('shruwd-mcp scan');
  });

  it('refuses a private address and another domain before any request is made', async () => {
    const options = { accept: 'text/html', identity: scanIdentity(VERSION) };

    (lookup as unknown as Mock).mockImplementation(async () => [{ address: '169.254.169.254', family: 4 }]);
    expect(await guardedGet('https://metadata.acme.com/', 'acme.com', options)).toEqual({ ok: false, reason: 'not_public' });

    (lookup as unknown as Mock).mockImplementation(async () => PUBLIC);
    expect(await guardedGet('https://evil.com/', 'acme.com', options)).toEqual({ ok: false, reason: 'off_site' });
    expect(await guardedGet('http://127.0.0.1/', 'acme.com', options)).toEqual({ ok: false, reason: 'invalid_target' });

    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// vendor/scan-core.js is built from files in the private monorepo. There, a
// change to one of them must be followed by `npm run build:scan-core`, or the
// command stops agreeing with the audit. In the public repo the sources are
// absent and this suite has nothing to compare.
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const inMonorepo = existsSync(`${repoRoot}server/utils/domainScan.ts`) && existsSync(`${repoRoot}packages/core/src/diagnostics/domainScan.ts`);

describe('vendor/scan-core', () => {
  const sha256 = (text: string) => createHash('sha256').update(text.replace(/\r\n/g, '\n'), 'utf8').digest('hex');
  const manifest = async () =>
    JSON.parse(await readFile(new URL('../vendor/scan-core.sources.json', import.meta.url), 'utf8')) as {
      outputs: Record<string, string>;
      inputs: Record<string, string>;
    };

  it('is the file the build wrote, unedited', async () => {
    const { outputs } = await manifest();
    expect(Object.keys(outputs).sort()).toEqual(['scan-core.d.ts', 'scan-core.js']);
    for (const [name, hash] of Object.entries(outputs)) {
      expect(sha256(await readFile(new URL(`../vendor/${name}`, import.meta.url), 'utf8')), name).toBe(hash);
    }
  });

  it('is published with the package', async () => {
    // dist/scan.js imports ../vendor/scan-core.js. Left out of `files`, the command breaks only once installed.
    const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as {
      files: string[];
      scripts: Record<string, string>;
    };
    expect(pkg.files).toContain('vendor');
    expect(pkg.scripts['build:scan-core']).toBe('node scripts/build-scan-core.mjs');
  });

  it.skipIf(!inMonorepo)('is built from the sources as they are now (if not: npm run build:scan-core)', async () => {
    const { inputs } = await manifest();
    expect(Object.keys(inputs)).toContain('server/utils/domainScan.ts');
    const stale: string[] = [];
    for (const [path, hash] of Object.entries(inputs)) {
      const file = `${repoRoot}${path}`;
      if (!existsSync(file) || sha256(await readFile(file, 'utf8')) !== hash) stale.push(path);
    }
    expect(stale, 'changed since vendor/scan-core.js was built; run `npm run build:scan-core` in packages/mcp').toEqual([]);
  });
});
