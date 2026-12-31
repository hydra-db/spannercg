import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { expect, it, vi } from 'vitest';

it.skipIf(!process.env.TEST_DATAFUSION_ADMIN)('indexes, traverses and replaces the graphs of two repos on local DataFusion over MCP', async () => {
  const admin = new URL(process.env.TEST_DATAFUSION_ADMIN!);
  const db = new URL(process.env.HYDRADB_URL!);
  for (const url of [admin, db]) expect(['127.0.0.1', 'localhost']).toContain(url.hostname);
  const metrics = await fetch(new URL('/metrics', admin));
  expect(await metrics.text()).toContain('graph_cypher_engine{configured="datafusion",effective="datafusion"} 1');
  const root = mkdtempSync(join(tmpdir(), 'graph-test-'));
  const token = randomUUID();
  const [demo, other] = ['demo', 'other'].map(name => `${name}-${randomUUID()}`) as [string, string];
  vi.stubEnv('GIT_URL_PREFIX', `file://${root}/`);
  vi.stubEnv('MCP_TOKEN', token);
  const { httpServer } = require('../dist/mcp/hydradb.js') as typeof import('../src/mcp/hydradb');
  const server = httpServer();
  const client = new Client({ name: 'test', version: '1' });
  async function call(name: string, args = {}) {
    const result = await client.callTool({ name, arguments: args });
    const [item] = result.content as { text: string }[];
    expect(result.isError, item?.text).not.toBe(true);
    return JSON.parse(item!.text);
  }
  function commit(repo: string, source: string) {
    const path = join(root, repo);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, 'demo.ts'), source);
    const git = (...args: string[]) => execFileSync('git', ['-C', path, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]);
    git('init', '-q');
    git('add', '.');
    git('commit', '-q', '-m', 'demo');
  }
  async function index(...repos: string[]) {
    await call('graph_index', { repos });
    return vi.waitFor(async () => {
      const status = await call('graph_status') as { repo: string; indexing: { state: string; error?: string } }[];
      return repos.map(name => {
        const row = status.find(({ repo }) => repo === name)!;
        expect(row.indexing, row.indexing.error).toMatchObject({ state: 'done' });
        return row as typeof row & { snapshot: string; files: number; edges: number };
      });
    }, { timeout: 90_000, interval: 500 });
  }
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`);
    await client.connect(new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }));
    commit(demo, 'export function hello(){return 42}\nexport function caller(){return hello()}\n');
    commit(other, 'export function elsewhere(){return 1}\n');
    const [first] = await index(demo, other);
    expect(first!.files).toBe(1);
    expect(first!.edges).toBeGreaterThan(0);
    const [hit] = await call('graph_search', { repo: demo, text: 'HELLO' });
    const incoming = await call('graph_neighbors', { repo: demo, symbol: hit.symbol, direction: 'in' });
    expect(incoming).toContainEqual(expect.objectContaining({ name: 'caller', relation: 'calls' }));
    expect(await call('graph_search', { repo: demo, text: 'elsewhere' })).toEqual([]);
    commit(demo, 'export function replacement(){return 1}\n');
    expect((await index(demo))[0]!.snapshot).not.toBe(first!.snapshot);
    expect(await call('graph_search', { repo: demo, text: 'hello' })).toEqual([]);
    expect(await call('graph_search', { repo: demo, text: 'replacement' })).toHaveLength(1);
    expect(await call('graph_search', { repo: other, text: 'elsewhere' })).toHaveLength(1);
  } finally {
    await client.close();
    server.close();
    rmSync(root, { recursive: true, force: true });
    vi.unstubAllEnvs();
  }
}, 240_000);
