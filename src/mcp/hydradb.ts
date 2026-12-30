import { execFile } from 'node:child_process';
import { timingSafeEqual } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { isAbsolute, resolve } from 'node:path';
import { promisify } from 'node:util';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod/v4';
import { required, HydraDB } from '../db/hydradb';

type Indexing = { state: 'running' | 'done' | 'failed'; startedAt: string; finishedAt?: string; error?: string };

function tools(store: HydraDB, root = process.env.HYDRADB_SOURCE) {
  if (root && (!isAbsolute(root) || !statSync(root).isDirectory())) {
    throw new Error('HYDRADB_SOURCE must be an absolute checkout directory');
  }
  let indexing: Indexing | undefined;
  const index = async (source: string) => {
    const startedAt = new Date().toISOString();
    indexing = { state: 'running', startedAt };
    try {
      await promisify(execFile)(process.execPath, [
        resolve(__dirname, '../bin/codegraph.js'), 'index', realpathSync(source), '--quiet', '--no-color',
      ], { env: { ...process.env, MCP_TOKEN: undefined }, timeout: 1_800_000 });
      indexing = { state: 'done', startedAt, finishedAt: new Date().toISOString() };
    } catch (cause) {
      const { stderr, message } = cause as Error & { stderr?: string };
      const error = stderr?.trim().slice(-500) || message;
      indexing = { state: 'failed', startedAt, finishedAt: new Date().toISOString(), error };
      console.error(`Index failed: ${error}`);
    }
  };
  const result = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }] });
  return () => {
    const server = new McpServer({ name: 'spannercg-hydradb', version: '1.0.0' });
    server.registerTool('graph_status', {
      description: 'Current repository snapshot, graph counts and the state of the last graph_index call.',
    }, async () => result({ ...await store.status(), indexing }));
    server.registerTool('graph_search', {
      description: 'Find up to 50 symbols by case-insensitive name substring.',
      inputSchema: { text: z.string().min(1).max(512) },
    }, async ({ text }) => result(await store.search(text)));
    server.registerTool('graph_neighbors', {
      description: 'Follow up to 50 incoming or outgoing edges for a symbol ID from graph_search.',
      inputSchema: { symbol: z.string().min(1).max(4096), direction: z.enum(['in', 'out']) },
    }, async ({ symbol, direction }) => result(await store.neighbors(symbol, direction)));
    if (root) {
      server.registerTool('graph_index', {
        description: 'Start rebuilding the configured checkout in the background. Replaces the current snapshot '
          + 'when it finishes; follow it with graph_status.',
        annotations: { destructiveHint: true, readOnlyHint: false },
      }, async () => {
        if (indexing?.state === 'running') throw new Error('Index already running');
        void index(root);
        return result({ indexing });
      });
    }
    return server;
  };
}

export async function startStdio(root?: string) {
  await tools(new HydraDB(), root)().connect(new StdioServerTransport());
}

export function httpServer() {
  const expected = Buffer.from(`Bearer ${required('MCP_TOKEN')}`);
  const store = new HydraDB();
  const createMcp = tools(store);
  return createServer(async (req, res) => {
    if (req.url === '/healthz') return res.writeHead(200).end();
    if (req.url === '/readyz') {
      try {
        await store.status();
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
