import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod/v4';
import { required, HydraDB } from '../db/hydradb';
import { Indexer } from './hydradb-indexer';

function tools() {
  new HydraDB('repos'); // Stops the server here if a database setting is missing.
  const prefix = process.env.GIT_URL_PREFIX;
  const indexer = prefix ? new Indexer(prefix) : undefined;
  indexer?.start();
  const repo = z.string().min(1).max(200).describe('A repo from graph_status');
  const result = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }] });
  return () => {
    const server = new McpServer({ name: 'spannercg-hydradb', version: '1.0.0' });
    server.registerTool('graph_status', {
      description: 'The indexed repos, with their counts and the state of the last index of each.',
    }, async () => result(await HydraDB.list()));
    server.registerTool('graph_search', {
      description: 'Find up to 50 symbols of a repo by case-insensitive name substring.',
      inputSchema: { repo, text: z.string().min(1).max(512) },
    }, async ({ repo, text }) => result(await new HydraDB(repo).search(text)));
    server.registerTool('graph_neighbors', {
      description: 'Follow up to 50 incoming or outgoing edges for a symbol ID from graph_search.',
      inputSchema: { repo, symbol: z.string().min(1).max(4096), direction: z.enum(['in', 'out']) },
    }, async ({ repo, symbol, direction }) => result(await new HydraDB(repo).neighbors(symbol, direction)));
    if (indexer) {
      server.registerTool('graph_index', {
        description: `Index repos of ${prefix} in the background, one after the other, and keep them up to date. `
          + 'Adds new repos and rebuilds known ones. Follow it with graph_status.',
        inputSchema: {
          repos: z.array(z.string().regex(/^(?!\.{1,2}$)[\w.-]{1,100}$/)).min(1).max(50)
            .describe('Names without the owner, like ["api", "web"]'),
        },
        annotations: { destructiveHint: true, readOnlyHint: false },
      }, async ({ repos }) => {
        await indexer.add(repos);
        return result(await HydraDB.list());
      });
    }
    return server;
  };
}

export async function startStdio() {
  await tools()().connect(new StdioServerTransport());
}

export function httpServer() {
  const expected = Buffer.from(`Bearer ${required('MCP_TOKEN')}`);
  const createMcp = tools();
  return createServer(async (req, res) => {
    if (req.url === '/healthz') return res.writeHead(200).end();
    if (req.url === '/readyz') {
      try {
        await HydraDB.list();
        return res.writeHead(200).end();
      } catch {
        return res.writeHead(503).end();
      }
    }
    if (req.url !== '/mcp') return res.writeHead(404).end();
    if (req.headers.origin) return res.writeHead(403).end();
    const auth = Buffer.from(req.headers.authorization ?? '');
    if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) {
      return res.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end();
    }
    if (req.method !== 'POST') return res.writeHead(405, { Allow: 'POST' }).end();
    const server = createMcp();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.once('close', () => void server.close());
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
    return;
  });
}

if (require.main === module) {
  httpServer().listen(Number(process.env.PORT || 8080), process.env.MCP_HOST || '127.0.0.1');
}
