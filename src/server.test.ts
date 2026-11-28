/**
 * The MCP server end to end, in memory: a real MCP client talks to the real
 * server over a linked transport, and the server talks to a fake Shruwd API.
 * What this proves is the wiring — tool names, argument passing, that an API
 * error comes back as a tool error carrying the structured body — not the
 * API itself, which has its own tests.
 */
import { readFile } from 'node:fs/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Shruwd } from '@shruwd/sdk';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createShruwdMcpServer, SERVER_VERSION } from './server.js';

interface Recorded {
  readonly method: string;
  readonly url: string;
  readonly body: unknown;
}

function fakeApi(responses: Array<{ status: number; body: unknown }>) {
  const calls: Recorded[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      method: init?.method ?? 'GET',
      url: String(input),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    });
    const next = responses.shift();
    if (!next) throw new Error('no response queued');
    return new Response(JSON.stringify(next.body), {
      status: next.status,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

async function connect(fetch: typeof globalThis.fetch) {
  const shruwd = new Shruwd({ apiKey: 'sh_live_test', baseUrl: 'https://example.test/api/v1', fetch, maxRetries: 0 });
  const server = createShruwdMcpServer(shruwd);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  await client.connect(clientTransport);
  return { client, server };
}

function text(result: Awaited<ReturnType<Client['callTool']>>): string {
  const content = result.content as Array<{ type: string; text?: string }>;
  return content[0]?.text ?? '';
}

describe('shruwd-mcp', () => {
  let cleanup: (() => Promise<void>) | null = null;

  beforeEach(() => {
    cleanup = null;
  });
  afterEach(async () => {
    await cleanup?.();
  });

  it('exposes one tool per API operation an agent needs, named shruwd_<verb>_<resource>', async () => {
    const { client, server } = await connect(fakeApi([]).fetch);
    cleanup = async () => {
      await client.close();
      await server.close();
    };

    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();

    expect(names).toEqual(
      [
        'shruwd_add_competitor',
        'shruwd_add_prompts',
        'shruwd_archive_brand',
        'shruwd_create_brand',
        'shruwd_accept_suggestion',
        'shruwd_create_ingest_token',
        'shruwd_dismiss_suggestion',
        'shruwd_get_brand',
        'shruwd_get_crawlers',
        'shruwd_get_finding',
        'shruwd_get_visibility',
        'shruwd_get_visibility_series',
        'shruwd_get_workspace',
        'shruwd_list_brands',
        'shruwd_list_answers',
        'shruwd_list_crawler_pages',
        'shruwd_list_crawler_paths',
        'shruwd_list_cycles',
        'shruwd_list_entities',
        'shruwd_list_findings',
        'shruwd_list_prompts',
        'shruwd_list_sources',
        'shruwd_list_suggestions',
        'shruwd_remove_entity',
        'shruwd_remove_prompt',
        'shruwd_run_measurement',
        'shruwd_set_entity',
        'shruwd_suggest_setup',
        'shruwd_transition_finding',
        'shruwd_update_brand',
        'shruwd_update_prompt',
      ].sort(),
    );

    // The descriptions carry the rules the agent needs (api.md §6).
    const byName = new Map(tools.map((t) => [t.name, t.description ?? '']));
    expect(byName.get('shruwd_get_visibility')).toContain('insufficient_data is NOT zero');
    expect(byName.get('shruwd_add_competitor')).toContain('contextTerms');
    expect(byName.get('shruwd_get_crawlers')).toContain('never summed');
    expect(byName.get('shruwd_list_crawler_paths')).toContain('_payload.json');
    // A fetched page is not a cited one, and training sweeps say little.
    expect(byName.get('shruwd_list_crawler_pages')).toContain('A page fetched is not a page cited');
    expect(byName.get('shruwd_list_crawler_pages')).toContain('sweep every page evenly');
    // A withheld share is not zero, and a share means less where few answers cite anything.
    expect(byName.get('shruwd_list_sources')).toContain('insufficient_data is not zero');
    expect(byName.get('shruwd_list_sources')).toContain('citingAny');
    expect(byName.get('shruwd_transition_finding')).toContain('14 days, 30 for a listing');
    expect(byName.get('shruwd_transition_finding')).toContain('Google has re-read the page');
    expect(byName.get('shruwd_transition_finding')).toContain('must be acknowledged before fix_applied');
    expect(byName.get('shruwd_run_measurement')).toContain('completes over the following day');
    // The first measurement counts only the competitors that exist when it
    // starts, and a visibility read is one engine (api.md §2.2, §2.5).
    expect(byName.get('shruwd_create_brand')).toContain('Add competitors first');
    expect(byName.get('shruwd_add_prompts')).toContain('add its competitors before this');
    expect(byName.get('shruwd_add_competitor')).toContain('before any prompt');
    expect(byName.get('shruwd_get_visibility')).toContain('engine defaults to google_aio');
    // A brand-level rate can hide a loss on buying questions (metrics.md §3.1).
    expect(byName.get('shruwd_get_visibility')).toContain('"intents" pools the per-prompt coverage by question type');
    // Named first is not recommended (metrics.md §3.4).
    expect(byName.get('shruwd_get_visibility')).toContain('not a recommendation');
  });

  // Directory review (Claude connectors) reads annotations.title, and flags a
  // parameter whose schema is a $ref to another one as having no type.
  it('gives every tool an annotations.title and every parameter a self-contained schema', async () => {
    const { client, server } = await connect(fakeApi([]).fetch);
    cleanup = async () => {
      await client.close();
      await server.close();
    };

    const { tools } = await client.listTools();
    for (const tool of tools) {
      expect(tool.annotations?.title, tool.name).toBe(tool.title);
      // ChatGPT's plugin review refuses a tool that leaves a hint to its default.
      for (const hint of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const) {
        expect(typeof tool.annotations?.[hint], `${tool.name}.${hint}`).toBe('boolean');
      }
      expect(JSON.stringify(tool.inputSchema), tool.name).not.toContain('$ref');
    }
  });

  // The two ChatGPT's plugin scan held on 2026-10-15 (providers/mcp-clients.md §9).
  it('marks overwriting the setup draft destructive and a finding transition open-world', async () => {
    const { client, server } = await connect(fakeApi([]).fetch);
    cleanup = async () => {
      await client.close();
      await server.close();
    };

    const { tools } = await client.listTools();
    const hints = (name: string) => tools.find((t) => t.name === name)?.annotations;
    // regenerate replaces the stored draft.
    expect(hints('shruwd_suggest_setup')).toMatchObject({ readOnlyHint: false, destructiveHint: true, openWorldHint: true });
    // fix_applied starts a recheck that asks the AI engines, like shruwd_run_measurement.
    expect(hints('shruwd_transition_finding')).toMatchObject({ readOnlyHint: false, destructiveHint: false, openWorldHint: true });
    expect(hints('shruwd_run_measurement')).toMatchObject({ openWorldHint: true });
  });

  it('calls the API with the tool arguments and returns the response as JSON text', async () => {
    const api = fakeApi([
      { status: 201, body: { prompts: [{ promptGroupId: 'g1', text: 'best crm', intent: 'commercial' }] } },
    ]);
    const { client, server } = await connect(api.fetch);
    cleanup = async () => {
      await client.close();
      await server.close();
    };

    const result = await client.callTool({
      name: 'shruwd_add_prompts',
      arguments: { brandId: 'b1', prompts: [{ text: 'best crm', intent: 'commercial' }] },
    });

    expect(result.isError).toBeFalsy();
    expect(JSON.parse(text(result))).toEqual([{ promptGroupId: 'g1', text: 'best crm', intent: 'commercial' }]);
    expect(api.calls[0]).toEqual({
      method: 'POST',
      url: 'https://example.test/api/v1/brands/b1/prompts',
      body: { prompts: [{ text: 'best crm', intent: 'commercial' }] },
    });
  });

  it('turns an API refusal into a tool error carrying the structured body', async () => {
    const api = fakeApi([
      {
        status: 422,
        body: {
          code: 'context_terms_required',
          message: '"Arc" is 3 characters.',
          retryable: false,
          details: { name: 'Arc' },
        },
      },
    ]);
    const { client, server } = await connect(api.fetch);
    cleanup = async () => {
      await client.close();
      await server.close();
    };

    const result = await client.callTool({
      name: 'shruwd_add_competitor',
      arguments: { brandId: 'b1', name: 'Arc' },
    });

    expect(result.isError).toBe(true);
    expect(JSON.parse(text(result))).toEqual({
      error: {
        status: 422,
        code: 'context_terms_required',
        message: '"Arc" is 3 characters.',
        retryable: false,
        details: { name: 'Arc' },
      },
    });
  });

  it('maps list_findings arguments onto the API query', async () => {
    const api = fakeApi([{ status: 200, body: { findings: [], counts: {}, queued: 0, brand: {} } }]);
    const { client, server } = await connect(api.fetch);
    cleanup = async () => {
      await client.close();
      await server.close();
    };

    await client.callTool({
      name: 'shruwd_list_findings',
      arguments: { brandId: 'b1', states: ['resolved', 'not_moved'], includeSuppressed: true },
    });

    expect(api.calls[0]?.url).toBe(
      'https://example.test/api/v1/brands/b1/findings?states=resolved%2Cnot_moved&suppressed=1',
    );
  });

  it('maps list_crawler_paths arguments onto the API query', async () => {
    const api = fakeApi([{ status: 200, body: { totalPaths: 0, paths: [] } }]);
    const { client, server } = await connect(api.fetch);
    cleanup = async () => {
      await client.close();
      await server.close();
    };

    await client.callTool({
      name: 'shruwd_list_crawler_paths',
      arguments: { brandId: 'b1', bot: 'oai_searchbot', status: 'error', contentOnly: true, limit: 20 },
    });

    expect(api.calls[0]?.url).toBe(
      'https://example.test/api/v1/brands/b1/crawlers/paths?bot=oai_searchbot&status=error&contentOnly=1&limit=20',
    );
  });

  it('maps list_crawler_pages arguments onto the API query', async () => {
    const api = fakeApi([{ status: 200, body: { totalPages: 0, pages: [] } }]);
    const { client, server } = await connect(api.fetch);
    cleanup = async () => {
      await client.close();
      await server.close();
    };

    await client.callTool({
      name: 'shruwd_list_crawler_pages',
      arguments: { brandId: 'b1', purpose: 'live_retrieval', contentOnly: true, limit: 20 },
    });

    expect(api.calls[0]?.url).toBe(
      'https://example.test/api/v1/brands/b1/crawlers/pages?purpose=live_retrieval&contentOnly=1&limit=20',
    );
  });

  it('maps list_sources arguments onto the API query', async () => {
    const api = fakeApi([{ status: 200, body: { totalSources: 0, sources: [] } }]);
    const { client, server } = await connect(api.fetch);
    cleanup = async () => {
      await client.close();
      await server.close();
    };

    await client.callTool({
      name: 'shruwd_list_sources',
      arguments: { brandId: 'b1', engine: 'google_aio', promptGroupId: 'pg_1', limit: 10 },
    });

    expect(api.calls[0]?.url).toBe(
      'https://example.test/api/v1/brands/b1/sources?engine=google_aio&promptGroupId=pg_1&limit=10',
    );
  });

  it('reports the version it is published as', async () => {
    // cli.ts sends this to the API as `shruwd-mcp/<version>`, which is what
    // makes a tool call countable as one (api.md §1.2), and hands the same
    // string to the MCP client as the server version.
    const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as {
      version: string;
    };
    expect(SERVER_VERSION).toBe(pkg.version);
  });

  it('publishes the registry entry at the same version, linked to shruwd.io', async () => {
    // server.json is what the MCP Registry lists, and what its readers (Notion's
    // curated list, Glama, mcpservers.org) use to tie the server to a company:
    // the title, the website and the icon. The limits are schema 2025-12-11's.
    const read = async (file: string) => JSON.parse(await readFile(new URL(file, import.meta.url), 'utf8'));
    const pkg = (await read('../package.json')) as { version: string };
    const entry = (await read('../server.json')) as {
      version: string;
      title?: string;
      websiteUrl?: string;
      icons?: { src: string; mimeType?: string; sizes?: string[] }[];
      packages: { version: string }[];
    };

    expect(entry.version).toBe(pkg.version);
    expect(entry.packages[0]?.version).toBe(pkg.version);

    expect(entry.title).toBe('Shruwd');
    expect(entry.websiteUrl).toBe('https://shruwd.io');
    expect(entry.icons?.length).toBeGreaterThan(0);
    for (const icon of entry.icons ?? []) {
      expect(icon.src).toMatch(/^https:\/\//);
      expect(icon.src.length).toBeLessThanOrEqual(255);
      expect(['image/png', 'image/jpeg', 'image/jpg', 'image/svg+xml', 'image/webp']).toContain(icon.mimeType);
      for (const size of icon.sizes ?? []) expect(size).toMatch(/^(\d+x\d+|any)$/);
    }
  });

  it('ships the Gemini CLI extension at the same version, with the key declared as a setting', async () => {
    // gemini-extension.json sits at the root of the public repo, which is where
    // geminicli.com/extensions looks for it. Gemini CLI strips every variable
    // whose name matches *KEY* from a server's environment unless the extension
    // declares it under `settings`, so without that entry cli.ts starts with no
    // key and exits. A sensitive setting is kept in the system keychain.
    const read = async (file: string) => JSON.parse(await readFile(new URL(file, import.meta.url), 'utf8'));
    const pkg = (await read('../package.json')) as { name: string; version: string };
    const extension = (await read('../gemini-extension.json')) as {
      name: string;
      version: string;
      description: string;
      mcpServers: Record<string, { command: string; args: string[]; env?: Record<string, string> }>;
      settings: { name: string; description: string; envVar: string; sensitive?: boolean }[];
    };

    expect(extension.version).toBe(pkg.version);
    // The CLI installs into a directory of this name and accepts only these characters.
    expect(extension.name).toBe(pkg.name);
    expect(extension.name).toMatch(/^[a-z0-9-]+$/);
    expect(extension.description.length).toBeGreaterThan(0);

    // Server names must not carry an underscore: the CLI's tool policy splits on it.
    expect(Object.keys(extension.mcpServers)).toEqual(['shruwd']);
    const server = extension.mcpServers.shruwd;
    expect(server?.command).toBe('npx');
    expect(server?.args).toContain(pkg.name);
    expect(server?.env).toEqual({ SHRUWD_API_KEY: '$SHRUWD_API_KEY' });

    expect(extension.settings.map((setting) => setting.envVar)).toEqual(['SHRUWD_API_KEY']);
    expect(extension.settings[0]?.sensitive).toBe(true);
  });
});
