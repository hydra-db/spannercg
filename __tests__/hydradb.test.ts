import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { SqliteDatabase } from '../src/db/sqlite-adapter';
import { HydraDB } from '../src/db/hydradb';
import { httpServer } from '../src/mcp/hydradb';

const page = (row?: Record<string, unknown>) => Response.json({
  columns: Object.keys(row ?? {}),
  rows: row ? [Object.values(row).map(value => ({ type: typeof value, value }))] : [],
});

beforeEach(() => {
  vi.stubEnv('HYDRADB_URL', 'https://example.test/base');
  vi.stubEnv('HYDRADB_TOKEN', randomUUID());
  vi.stubEnv('HYDRADB_REPO', 'project');
  vi.stubEnv('HYDRADB_GRAPH', 'graph');
  vi.stubEnv('HYDRADB_SOURCE', undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('HydraDB Cypher', () => {
  it('binds user input, scopes search to the active snapshot and decodes typed rows', async () => {
    const request = vi.fn().mockResolvedValueOnce(page({ snapshot: 'active' }))
      .mockResolvedValueOnce(page({ symbol: 's', startLine: 42 }));
    vi.stubGlobal('fetch', request);
    const text = "' MATCH (n) RETURN n";
    expect(await new HydraDB().search(text)).toEqual([{ symbol: 's', startLine: 42 }]);
    const [url, init] = request.mock.calls[1]!;
    expect(url.href).toBe('https://example.test/base/v1/graphs/graph/query');
    const body = JSON.parse(init.body);
    expect(body.query).not.toContain(text.toLowerCase());
    expect(body.parameters).toMatchObject({ snapshot: 'active', text: text.toLowerCase() });
  });

  it('keeps the old snapshot when a batch fails and removes everything else of that repo', async () => {
    const request = vi.fn().mockResolvedValueOnce(page({ snapshot: 'old' }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(page({ removed: 500 })).mockResolvedValueOnce(page({ removed: 0 }))
      .mockResolvedValueOnce(page({ removed: 0 }));
    vi.stubGlobal('fetch', request);
    const db = { prepare: () => ({ iterate: () => [{ path: 'file.ts' }] }) } as unknown as SqliteDatabase;
    await expect(new HydraDB().publish(db)).rejects.toThrow('503');
    const queries = request.mock.calls.map(([, init]) => JSON.parse(init.body));
    const [row] = queries[1].parameters.rows;
    expect(row.snapshot).not.toBe('old');
    expect(queries).toHaveLength(5);
    for (const cleanup of queries.slice(2)) {
      expect(cleanup.query).toContain('DETACH DELETE');
      expect(cleanup.query).toContain('n.snapshot <> $snapshot');
      expect(cleanup.parameters).toEqual({ repo: row.repo, snapshot: 'old' });
    }
  });

  it('does not switch to a snapshot the database stored only in part', async () => {
    const request = vi.fn().mockResolvedValueOnce(page({ snapshot: 'old' }))
      .mockResolvedValueOnce(page({ written: 0 })).mockImplementation(async () => page({ removed: 0 }));
    vi.stubGlobal('fetch', request);
    const db = { prepare: () => ({ iterate: () => [{ path: 'file.ts' }] }) } as unknown as SqliteDatabase;
    await expect(new HydraDB().publish(db)).rejects.toThrow('Incomplete');
    expect(request.mock.calls.some(([, init]) => init.body.includes('CodeRepository,g.repo'))).toBe(false);
  });

  it('answers graph_index at once and reports a failed run through graph_status', async () => {
    const database = createServer((_, res) => res.setHeader('content-type', 'application/json')
      .end(JSON.stringify({ columns: ['nodes'], rows: [[{ type: 'integer', value: 7 }]] })));
    await new Promise<void>(resolve => database.listen(0, '127.0.0.1', resolve));
    const token = randomUUID();
    vi.stubEnv('HYDRADB_URL', `http://127.0.0.1:${(database.address() as AddressInfo).port}`);
    vi.stubEnv('HYDRADB_SOURCE', tmpdir());
    vi.stubEnv('MCP_TOKEN', token);
    const server = httpServer();
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const client = new Client({ name: 'integration', version: '1' });
    const call = async (name: string) => {
      const { content } = await client.callTool({ name });
      return JSON.parse((content as { text: string }[])[0]!.text);
    };
    try {
      await client.connect(new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`),
        { requestInit: { headers: { Authorization: `Bearer ${token}` } } },
      ));
      expect((await call('graph_index')).indexing.state).toBe('running');
      // The CLI is not built next to the sources, so this run cannot succeed.
      await vi.waitFor(async () => expect(await call('graph_status')).toMatchObject({
        nodes: 7, indexing: { state: 'failed', error: expect.stringContaining('MODULE_NOT_FOUND') },
      }), 10_000);
    } finally {
      await client.close();
      server.close();
      database.close();
    }
  });

  it('does not advertise indexing without a server-configured source', async () => {
    const token = randomUUID();
    vi.stubEnv('MCP_TOKEN', token);
    const server = httpServer();
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`);
    const client = new Client({ name: 'integration', version: '1' });
    try {
      expect((await fetch(url, { method: 'POST' })).status).toBe(401);
      await client.connect(new StreamableHTTPClientTransport(url, {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }));
      expect((await client.listTools()).tools.map(t => t.name).sort())
        .toEqual(['graph_neighbors', 'graph_search', 'graph_status']);
    } finally {
      await client.close();
      server.close();
    }
  });
});
