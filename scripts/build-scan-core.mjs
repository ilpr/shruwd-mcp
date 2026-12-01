#!/usr/bin/env node
/**
 * Builds vendor/scan-core.js: the code behind `shruwd-mcp scan`.
 *
 * The `scan` command has to give the same verdicts as the free audit on
 * shruwd.io and as a customer's findings, so it must run the same code. That
 * code lives in the private monorepo (`@shruwd/core`, `server/utils`), and this
 * package is published from a subtree split that builds alone. So the code is
 * bundled here, in the monorepo, into one file that is committed with the
 * package:
 *
 *   vendor/scan-core.js            the bundle (esbuild, tree-shaken)
 *   vendor/scan-core.d.ts          its types, read out of the same sources
 *   vendor/scan-core.sources.json  a hash of every source file it was built from
 *
 * `src/scan.test.ts` rehashes those sources whenever they are present and fails
 * when one has changed since the bundle was built. The fix is to run this
 * script again and commit the result. Nothing in vendor/ is edited by hand.
 *
 * Only what is named below can get in. `@shruwd/core` is replaced by a shim
 * that exports four functions from three files; an import of anything else
 * from it fails the build instead of pulling the rest of core into a public
 * package.
 *
 *   node scripts/build-scan-core.mjs          write vendor/
 *   node scripts/build-scan-core.mjs --check  exit 1 when vendor/ is stale
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(packageRoot, '..', '..');
const vendorDir = join(packageRoot, 'vendor');

const SERVER_SCAN = 'server/utils/domainScan.ts';
const SERVER_FETCH = 'server/utils/guardedFetch.ts';
const CORE_SCAN = 'packages/core/src/diagnostics/domainScan.ts';
const CORE_DOMAIN = 'packages/core/src/url/domain.ts';
const CORE_HOMEPAGE = 'packages/core/src/setup/homepage.ts';

const CORE_PLANS = 'packages/core/src/plans.ts';

/**
 * Files that come in as a few named top-level declarations and nothing else.
 * plans.ts holds the plan table (limits, list prices, Stripe lookup keys), and
 * the bundler cannot drop it by itself. The scan needs one constant from it.
 */
const ONLY = { [CORE_PLANS]: ['IMPLEMENTED_ENGINES'] };

/** Everything `@shruwd/core` may hand to the bundled server files. */
const CORE_SHIM = [
  `export { assessRawHtml, robotsVerdictsFor } from './${CORE_SCAN}';`,
  `export { registrableDomain } from './${CORE_DOMAIN}';`,
  `export { isPublicIpAddress } from './${CORE_HOMEPAGE}';`,
].join('\n');

const ENTRY = [
  `export { clearScanCache, scanDomain, scanDomainInput } from './${SERVER_SCAN}';`,
  `export { guardedGet } from './${SERVER_FETCH}';`,
  `export { assessRawHtml, robotsVerdictsFor } from './${CORE_SCAN}';`,
].join('\n');

/** The declarations written to scan-core.d.ts, by the file each is read from. */
const TYPES = [
  { file: SERVER_FETCH, types: ['GuardedGetOptions', 'GuardedFailure', 'GuardedResult'], functions: ['guardedGet'] },
  { file: CORE_SCAN, types: ['RobotsTokenVerdict', 'RawHtmlState', 'RawHtmlAssessment'], functions: ['robotsVerdictsFor', 'assessRawHtml'] },
  { file: SERVER_SCAN, types: ['RobotsState', 'DomainScanResult', 'Get', 'ScanDeps'], functions: ['scanDomainInput', 'clearScanCache', 'scanDomain'] },
];

/**
 * Strings that would mean internal code came along: plan and price tables,
 * the rules' finding text, provider adapters. A guard on top of the shim, for
 * the day a source file grows a top-level statement the bundler must keep.
 */
const MUST_NOT_CONTAIN = ['promptMicros', 'priceCents', 'crawl_v1', 'pro_v1', 'ruleId', 'dataforseo', 'DataForSEO', 'stripe'];

const lf = (text) => text.replace(/\r\n/g, '\n');
const sha256 = (text) => createHash('sha256').update(lf(text), 'utf8').digest('hex');

if (!existsSync(join(repoRoot, SERVER_SCAN)) || !existsSync(join(repoRoot, CORE_SCAN))) {
  process.stderr.write(
    'build-scan-core: the sources are not here. This script runs in the Shruwd monorepo;\n' +
      'in the public repo vendor/ is already built and committed, and there is nothing to run.\n',
  );
  process.exit(1);
}

const esbuild = await import('esbuild').catch(() => null);
const ts = (await import('typescript').catch(() => null))?.default;
if (!esbuild || !ts) {
  process.stderr.write('build-scan-core: needs esbuild and typescript. Run `npm install` at the monorepo root.\n');
  process.exit(1);
}

// ─── The bundle ─────────────────────────────────────────────────────────────

const bundled = await esbuild.build({
  absWorkingDir: repoRoot,
  stdin: { contents: ENTRY, resolveDir: repoRoot, sourcefile: 'scan-core.entry.ts', loader: 'ts' },
  bundle: true,
  write: false,
  metafile: true,
  format: 'esm',
  platform: 'node',
  target: 'node18',
  treeShaking: true,
  charset: 'utf8',
  legalComments: 'none',
  logLevel: 'silent',
  // No tsconfig: the root one is Nuxt's, and its paths and flags are not this bundle's.
  tsconfigRaw: {},
  plugins: [
    {
      name: 'core-shim',
      setup(build) {
        build.onResolve({ filter: /^@shruwd\/core(\/.*)?$/ }, (args) => {
          if (args.path !== '@shruwd/core') {
            return { errors: [{ text: `${args.path} is not in the scan bundle. Add what is needed to CORE_SHIM.` }] };
          }
          return { path: 'core-shim', namespace: 'shim' };
        });
        build.onLoad({ filter: /.*/, namespace: 'shim' }, () => ({ contents: CORE_SHIM, resolveDir: repoRoot, loader: 'ts' }));
      },
    },
    {
      name: 'named-declarations-only',
      setup(build) {
        build.onLoad({ filter: /\.ts$/ }, async (args) => {
          const file = relative(repoRoot, args.path).split(sep).join('/');
          const names = ONLY[file];
          if (!names) return null;
          const text = lf(await readFile(args.path, 'utf8'));
          const source = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
          const kept = names.map((name) => {
            const statement = source.statements.find(
              (node) => ts.isVariableStatement(node) && node.declarationList.declarations.some((d) => d.name.getText(source) === name),
            );
            if (!statement) throw new Error(`${file}: ${name} not found. Was it renamed?`);
            return statement.getText(source);
          });
          return { contents: `${kept.join('\n')}\n`, loader: 'ts' };
        });
      },
    },
  ],
}).catch((error) => {
  process.stderr.write(
    'build-scan-core: the bundle failed. A file it reads probably imports something new;\n' +
      'see the header of this script for what may come in.\n\n',
  );
  for (const e of error.errors ?? []) {
    const at = e.location ? ` (${e.location.file}:${e.location.line})` : '';
    process.stderr.write(`  ${e.text}${at}\n`);
  }
  if (!error.errors) process.stderr.write(`  ${error?.message ?? error}\n`);
  process.exit(1);
});

const code = lf(bundled.outputFiles[0].text);

// esbuild writes `// path/to/file.ts` above each module's code, which says where a line came from.
const leaks = [];
let moduleName = '';
for (const line of code.split('\n')) {
  const marker = /^\/\/ (\S+\.(?:ts|js|mjs))$/.exec(line);
  if (marker) moduleName = marker[1];
  const needle = MUST_NOT_CONTAIN.find((n) => line.includes(n));
  if (needle) leaks.push(`  "${needle}" from ${moduleName || 'unknown'}: ${line.trim().slice(0, 100)}`);
}
if (leaks.length > 0) {
  process.stderr.write(
    'build-scan-core: the bundle contains code that is not scan code. Nothing was written.\n' +
      'A source file keeps something at its top level that the bundler cannot drop:\n' +
      `${leaks.slice(0, 20).join('\n')}\n`,
  );
  process.exit(1);
}

// ─── What it was built from ─────────────────────────────────────────────────

const inputPaths = Object.keys(bundled.metafile.inputs)
  .filter((path) => existsSync(join(repoRoot, path)))
  .sort();

const inputs = {};
for (const path of inputPaths) inputs[path] = sha256(await readFile(join(repoRoot, path), 'utf8'));

const thirdParty = [];
for (const name of new Set(inputPaths.map((p) => /^node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(p)?.[1]).filter(Boolean))) {
  const dir = join(repoRoot, 'node_modules', name);
  const pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
  const licenseFile = ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'license'].map((f) => join(dir, f)).find(existsSync);
  thirdParty.push({
    name,
    version: pkg.version,
    license: pkg.license ?? 'see its repository',
    text: licenseFile ? lf(await readFile(licenseFile, 'utf8')).trim() : null,
  });
}

// ─── The types ──────────────────────────────────────────────────────────────

function leadingComment(source, node) {
  const ranges = ts.getLeadingCommentRanges(source.text, node.getFullStart()) ?? [];
  const last = ranges[ranges.length - 1];
  return last && source.text.slice(last.pos, last.end).startsWith('/**') ? `${source.text.slice(last.pos, last.end)}\n` : '';
}

async function declarationsFrom({ file, types, functions }) {
  const text = lf(await readFile(join(repoRoot, file), 'utf8'));
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const found = new Map();

  for (const node of source.statements) {
    if ((ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) && types.includes(node.name.text)) {
      const body = node.getText(source);
      found.set(node.name.text, leadingComment(source, node) + (body.startsWith('export ') ? body : `export ${body}`));
    }
    if (ts.isFunctionDeclaration(node) && node.name && functions.includes(node.name.text)) {
      const name = node.name.text;
      if (!node.type) throw new Error(`${file}: ${name}() has no return type to copy`);
      const params = node.parameters.map((p) => {
        if (!p.type) throw new Error(`${file}: ${name}(${p.name.getText(source)}) has no type to copy`);
        const optional = p.questionToken || p.initializer ? '?' : '';
        return `${p.name.getText(source)}${optional}: ${p.type.getText(source)}`;
      });
      found.set(name, `${leadingComment(source, node)}export declare function ${name}(${params.join(', ')}): ${node.type.getText(source)};`);
    }
  }

  const missing = [...types, ...functions].filter((name) => !found.has(name));
  if (missing.length > 0) throw new Error(`${file}: ${missing.join(', ')} not found. Was it renamed?`);
  return [`// ─── ${file} ───`, ...[...types, ...functions].map((name) => found.get(name))].join('\n\n');
}

let declarations;
try {
  declarations = (await Promise.all(TYPES.map(declarationsFrom))).join('\n\n');
} catch (error) {
  process.stderr.write(`build-scan-core: ${error.message}\n`);
  process.exit(1);
}

// ─── Write ──────────────────────────────────────────────────────────────────

const ownSources = inputPaths.filter((p) => !p.startsWith('node_modules/'));
const header = [
  '// GENERATED by scripts/build-scan-core.mjs. Do not edit: change the source and run the script again.',
  '//',
  '// The checks behind `shruwd-mcp scan`, bundled from the code that runs the free audit at',
  '// https://shruwd.io/tools/ai-visibility-audit, so the two cannot disagree. Built from:',
  ...ownSources.map((p) => `//   ${p}`),
  ...thirdParty.map((t) => `//   ${t.name} ${t.version} (${t.license})`),
].join('\n');

const notices = thirdParty
  .filter((t) => t.text)
  .map((t) => `/*\n * ${t.name} ${t.version}\n *\n${t.text.split('\n').map((line) => ` * ${line}`.trimEnd()).join('\n')}\n */`)
  .join('\n\n');

const files = {
  'scan-core.js': `${header}\n\n${notices ? `${notices}\n\n` : ''}${code}`,
  'scan-core.d.ts': `${header}\n\n${declarations}\n`,
};

const manifest = `${JSON.stringify(
  {
    note: 'Written by scripts/build-scan-core.mjs. src/scan.test.ts compares these hashes with the files.',
    outputs: Object.fromEntries(Object.entries(files).map(([name, text]) => [name, sha256(text)])),
    inputs,
  },
  null,
  2,
)}\n`;

if (process.argv.includes('--check')) {
  const current = existsSync(join(vendorDir, 'scan-core.sources.json'))
    ? lf(await readFile(join(vendorDir, 'scan-core.sources.json'), 'utf8'))
    : '';
  if (current !== manifest) {
    process.stderr.write('build-scan-core: vendor/ is stale. Run `npm run build:scan-core` and commit the result.\n');
    process.exit(1);
  }
  process.stdout.write('vendor/scan-core is up to date.\n');
} else {
  await mkdir(vendorDir, { recursive: true });
  for (const [name, text] of Object.entries(files)) await writeFile(join(vendorDir, name), text, 'utf8');
  await writeFile(join(vendorDir, 'scan-core.sources.json'), manifest, 'utf8');
  const kb = (bytes) => `${(bytes / 1024).toFixed(1)} KB`.padStart(9);
  const output = Object.values(bundled.metafile.outputs)[0];
  for (const path of inputPaths) process.stdout.write(`${kb(output.inputs[path]?.bytesInOutput ?? 0)}  ${path}\n`);
  process.stdout.write(`${kb(Buffer.byteLength(files['scan-core.js']))}  vendor/scan-core.js\n`);
}
