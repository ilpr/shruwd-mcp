#!/usr/bin/env node
/**
 * `shruwd-mcp` — stdio entry point.
 *
 *   SHRUWD_API_KEY   required; an API key minted in the dashboard
 *   SHRUWD_API_URL   optional; defaults to https://shruwd.io/api/v1
 *
 * stdout is the MCP channel, so nothing here writes to it except the
 * transport. Diagnostics go to stderr.
 *
 * `shruwd-mcp scan <domain>` is the one other thing this binary does: the free
 * audit's access checks, run locally (scan.ts). It starts no server, needs no
 * key, and stdout is its result.
 */
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Shruwd } from '@shruwd/sdk';
import { createShruwdMcpServer, SERVER_VERSION } from './server.js';

if (process.argv[2] === 'scan') {
  // Before the key check: this command has to work with no account at all.
  const { scanCli } = await import('./scan.js');
  let code = 1;
  try {
    code = await scanCli(process.argv.slice(3), { version: SERVER_VERSION });
  } catch (error) {
    process.stderr.write(`shruwd-mcp scan: ${error instanceof Error ? error.message : String(error)}\n`);
  }
  // Exit once the result has left: a piped stdout is written asynchronously on
  // Windows, and a connection kept open by fetch would hold the process a few
  // seconds otherwise.
  process.stdout.write('', () => process.exit(code));
} else {
  const apiKey = process.env.SHRUWD_API_KEY;
  if (!apiKey) {
    process.stderr.write(
      'shruwd-mcp: SHRUWD_API_KEY is not set. Mint a key in the Shruwd dashboard (Account → API keys) ' +
        'and put it in the MCP server\'s environment.\n' +
        'To check a site with no account, run: shruwd-mcp scan <domain>\n',
    );
    process.exit(1);
  }

  const baseUrl = process.env.SHRUWD_API_URL;
  // `client` is what makes these calls countable as MCP rather than as any other
  // use of the SDK: the API meters the request as an `mcp_tool_call` (api.md §1.2).
  const shruwd = new Shruwd({
    apiKey,
    client: `shruwd-mcp/${SERVER_VERSION}`,
    ...(baseUrl ? { baseUrl } : {}),
  });
  const server = createShruwdMcpServer(shruwd);

  await server.connect(new StdioServerTransport());
  process.stderr.write(`shruwd-mcp ${SERVER_VERSION} ready\n`);
}
