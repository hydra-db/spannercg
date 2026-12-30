import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { SqliteDatabase } from '../src/db/sqlite-adapter';
import { Turbolay } from '../src/db/turbolay';
import { httpServer } from '../src/mcp/turbolay';

const page = (row?: Record<string, unknown>) => Response.json({
  columns: Object.keys(row ?? {}),
  rows: row ? [Object.values(row).map(value => ({ type: typeof value, value }))] : [],
});

beforeEach(() => {
  vi.stubEnv('TURBOLAY_URL', 'https://example.test/base');
  vi.stubEnv('TURBOLAY_TOKEN', randomUUID());
  vi.stubEnv('TURBOLAY_REPO', 'project');
  vi.stubEnv('TURBOLAY_GRAPH', 'graph');
  vi.stubEnv('TURBOLAY_SOURCE', undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('Turbolay Cypher', () => {
  it('binds user input, scopes search to the active snapshot and decodes typed rows', async () => {
    const request = vi.fn().mockResolvedValueOnce(page({ snapshot: 'active' }))
      .mockResolvedValueOnce(page({ symbol: 's', startLine: 42 }));
    vi.stubGlobal('fetch', request);
    const text = "' MATCH (n) RETURN n";
    expect(await new Turbolay().search(text)).toEqual([{ symbol: 's', startLine: 42 }]);
    const [url, init] = request.mock.calls[1]!;
    expect(url.href).toBe('https://example.test/base/v1/graphs/graph/query');
    const body = JSON.parse(init.body);
    expect(body.query).not.toContain(text.toLowerCase());
    expect(body.parameters).toMatchObject({ snapshot: 'active', text: text.toLowerCase() });
  });

  it('keeps the old snapshot when a batch fails and cleans only the staged snapshot', async () => {
    const request = vi.fn().mockResolvedValueOnce(page({ snapshot: 'old' }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(page()).mockResolvedValueOnce(page());
    vi.stubGlobal('fetch', request);
    const db = { prepare: () => ({ iterate: () => [{ path: 'file.ts' }] }) } as unknown as SqliteDatabase;
    await expect(new Turbolay().publish(db)).rejects.toThrow('503');
    const queries = request.mock.calls.map(([, init]) => JSON.parse(init.body));
    const snapshot = queries[1].parameters.rows[0].snapshot;
    expect(snapshot).not.toBe('old');
    expect(queries).toHaveLength(4);
    for (const cleanup of queries.slice(2)) {
      expect(cleanup.query).toContain('DETACH DELETE');
      expect(cleanup.parameters.snapshot).toBe(snapshot);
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
