import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { expect, it, vi } from 'vitest';

it.skipIf(!process.env.TEST_DATAFUSION_ADMIN)('indexes, traverses and replaces a graph on local DataFusion over MCP', async () => {
  const admin = new URL(process.env.TEST_DATAFUSION_ADMIN!);
  const db = new URL(process.env.HYDRADB_URL!);
  for (const url of [admin, db]) expect(['127.0.0.1', 'localhost']).toContain(url.hostname);
  const metrics = await fetch(new URL('/metrics', admin));
  expect(await metrics.text()).toContain('graph_cypher_engine{configured="datafusion",effective="datafusion"} 1');
  const root = mkdtempSync(join(tmpdir(), 'graph-test-'));
  const token = randomUUID();
  vi.stubEnv('HYDRADB_SOURCE', root);
  vi.stubEnv('HYDRADB_REPO', randomUUID());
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
  async function index() {
    await call('graph_index');
    return vi.waitFor(async () => {
      const status = await call('graph_status');
      expect(status.indexing, status.indexing.error).toMatchObject({ state: 'done' });
      return status;
    }, { timeout: 60_000, interval: 500 });
  }
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`);
    await client.connect(new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }));
    const path = join(root, 'demo.ts');
    writeFileSync(path, 'export function hello(){return 42}\nexport function caller(){return hello()}\n');
    const first = await index();
    expect(first.files).toBe(1);
    expect(first.edges).toBeGreaterThan(0);
    const [hit] = await call('graph_search', { text: 'HELLO' });
    const incoming = await call('graph_neighbors', { symbol: hit.symbol, direction: 'in' });
    expect(incoming).toContainEqual(expect.objectContaining({ name: 'caller', relation: 'calls' }));
    writeFileSync(path, 'export function replacement(){return 1}\n');
    expect((await index()).snapshot).not.toBe(first.snapshot);
    expect(await call('graph_search', { text: 'hello' })).toEqual([]);
    expect(await call('graph_search', { text: 'replacement' })).toHaveLength(1);
  } finally {
    await client.close();
    server.close();
    rmSync(root, { recursive: true, force: true });
    vi.unstubAllEnvs();
  }
}, 120_000);
