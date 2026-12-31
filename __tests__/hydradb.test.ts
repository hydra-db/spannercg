import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { SqliteDatabase } from '../src/db/sqlite-adapter';
import { HydraDB, type Indexing } from '../src/db/hydradb';
import { httpServer } from '../src/mcp/hydradb';
import { Indexer } from '../src/mcp/hydradb-indexer';

const page = (...rows: Record<string, unknown>[]) => Response.json({
  columns: Object.keys(rows[0] ?? {}),
  rows: rows.map(row => Object.values(row).map(value => ({ type: typeof value, value }))),
});
const oneFile = { prepare: () => ({ iterate: () => [{ path: 'file.ts' }] }) } as unknown as SqliteDatabase;

async function connected(test: (client: Client, url: URL) => Promise<unknown>) {
  const token = randomUUID();
  vi.stubEnv('MCP_TOKEN', token);
  const server = httpServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`);
  const client = new Client({ name: 'integration', version: '1' });
  try {
    await client.connect(new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }));
    await test(client, url);
  } finally {
    await client.close();
    server.close();
  }
}

beforeEach(() => {
  vi.stubEnv('HYDRADB_URL', 'https://example.test/base');
  vi.stubEnv('HYDRADB_TOKEN', randomUUID());
  vi.stubEnv('HYDRADB_REPO', 'Project');
  vi.stubEnv('HYDRADB_NAMESPACE', 'team/{repo}');
  vi.stubEnv('HYDRADB_GRAPH', 'graph');
  vi.stubEnv('GIT_URL_PREFIX', undefined);
  vi.stubEnv('GIT_TOKEN', undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('HydraDB Cypher', () => {
  it('binds user input and searches every part of the active snapshot', async () => {
    const request = vi.fn().mockResolvedValueOnce(page({ repo: 'project', snapshot: 'active' }))
      .mockImplementation(async () => page({ symbol: 's', startLine: 42 }));
    vi.stubGlobal('fetch', request);
    const text = "' MATCH (n) RETURN n";
    expect(await new HydraDB().search(text, undefined, 3)).toEqual(Array(3).fill({ symbol: 's', startLine: 42 }));
    const [status, ...parts] = request.mock.calls.map(([url, init]) => ({ url, headers: init.headers, ...JSON.parse(init.body) }));
    expect(status.headers['X-Graph-Namespace']).toBe(`team/${Buffer.from('repos').toString('base64url')}`);
    expect(parts.map(part => part.parameters.part)).toEqual([0, 1, 2, 3, 4, 5, 6, 7].map(part => `active:${part}`));
    for (const part of parts) {
      expect(part.url.href).toBe('https://example.test/base/v1/graphs/graph/query');
      expect(part.headers['X-Graph-Namespace']).toBe(`team/${Buffer.from('project').toString('base64url')}`);
      expect(part.query).not.toContain(text.toLowerCase());
      expect(part.parameters.text).toBe(text.toLowerCase());
    }
  });

  it('keeps the old snapshot when a batch fails and cleans only the staged snapshot', async () => {
    const request = vi.fn().mockResolvedValueOnce(page())
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(page({ removed: 500 })).mockImplementation(async () => page({ removed: 0 }));
    vi.stubGlobal('fetch', request);
    await expect(new HydraDB().publish(oneFile)).rejects.toThrow('403');
    const queries = request.mock.calls.map(([, init]) => JSON.parse(init.body));
    const [{ snapshot }] = queries[0].parameters.rows;
    const removed = queries.slice(2, -1);
    expect(removed.map(query => query.parameters.part)).toEqual(
      ['files', 'files', 0, 1, 2, 3, 4, 5, 6, 7].map(part => `${snapshot}:${part}`));
    for (const { query } of removed) expect(query).toContain('DETACH DELETE');
    expect(JSON.stringify(queries)).not.toContain('g.snapshot=row.snapshot');
  });

  it('repeats a write that the database could not answer', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const answers = [page(), new Response(null, { status: 503 }), new Error('timeout'), page({ written: 1 })];
    const request = vi.fn(async () => {
      const answer = answers.shift() ?? page();
      if (answer instanceof Error) throw answer;
      return answer;
    });
    vi.stubGlobal('fetch', request);
    // The same file row is also read as a symbol. That write gets no answer rows and ends the test.
    const published = expect(new HydraDB().publish(oneFile)).rejects.toThrow('Incomplete HydraDB nodes write');
    await vi.runAllTimersAsync();
    await published;
    const bodies = (request.mock.calls as unknown as [URL, RequestInit][]).map(([, init]) => init.body);
    expect(new Set(bodies.slice(1, 4)).size).toBe(1);
  });

  it('does not switch to a snapshot the database stored only in part', async () => {
    const request = vi.fn().mockResolvedValueOnce(page())
      .mockResolvedValueOnce(page({ written: 0 })).mockImplementation(async () => page({ removed: 0 }));
    vi.stubGlobal('fetch', request);
    await expect(new HydraDB().publish(oneFile)).rejects.toThrow('Incomplete');
    expect(request.mock.calls.some(([, init]) => init.body.includes('g.snapshot=row.snapshot'))).toBe(false);
  });
});

describe('graph_index', () => {
  const root = mkdtempSync(join(tmpdir(), 'git-host-'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  beforeEach(() => {
    vi.stubEnv('GIT_URL_PREFIX', `file://${root}/`);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  function repo(name: string) {
    const path = join(root, name);
    mkdirSync(path, { recursive: true });
    const git = (...args: string[]) => execFileSync('git', ['-C', path, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]);
    git('init', '-q');
    git('commit', '-q', '--allow-empty', '-m', 'first');
    return head(name);
  }
  const head = (name: string) => execFileSync('git', ['-C', join(root, name), 'rev-parse', 'HEAD']).toString().trim();

  /** Replaces the database rows that hold the state of each repo. */
  function registry(initial: Record<string, Indexing> = {}) {
    const states = new Map(Object.entries(initial));
    const history: string[] = [];
    const row = (repo: string) => ({ repo, indexing: states.get(repo) });
    vi.spyOn(HydraDB, 'list').mockImplementation(async () => [...states.keys()].map(row));
    vi.spyOn(HydraDB.prototype, 'status').mockImplementation(async function (this: HydraDB) { return row(this.repo); });
    vi.spyOn(HydraDB.prototype, 'track').mockImplementation(async function (this: HydraDB, change) {
      states.set(this.repo, { ...states.get(this.repo), ...change });
      history.push(`${this.repo} ${change.state}`);
    });
    return { states, history };
  }

  it('queues every repo, runs one at a time and reports each failure', async () => {
    repo('one');
    repo('two');
    const { states, history } = registry();
    const indexer = new Indexer(`file://${root}/`);
    await indexer.add(['One', 'two']);
    // The CLI is not built next to the sources, so these runs cannot succeed.
    await vi.waitFor(() => expect(states.get('two')?.state).toBe('failed'), 20_000);
    expect(history.filter(step => !step.endsWith('queued')))
      .toEqual(['one running', 'one failed', 'two running', 'two failed']);
    expect(states.get('one')!.error).toContain('MODULE_NOT_FOUND');
  }, 30_000);

  it('refuses the whole list when one repo does not exist', async () => {
    repo('one');
    const { history } = registry();
    await expect(new Indexer(`file://${root}/`).add(['one', 'missing'])).rejects.toThrow(`Cannot read file://${root}/missing`);
    expect(history).toEqual([]);
  });

  it('continues after a restart and repeats what is due', async () => {
    const commit = repo('same');
    for (const name of ['cut', 'fatal', 'fresh', 'flaky', 'fixed', 'too-big', 'moved']) repo(name);
    const finishedAt = new Date(Date.now() - 86_400_001).toISOString();
    const { states, history } = registry({
      cut: { state: 'running', attempts: 1 },
      fatal: { state: 'running', attempts: 2 },
      same: { state: 'done', commit, finishedAt, attempts: 2 },
      fresh: { state: 'done', commit: 'an older one', finishedAt: new Date().toISOString() },
      flaky: { state: 'failed', commit: head('flaky'), finishedAt, attempts: 2 },
      'too-big': { state: 'failed', commit: head('too-big'), finishedAt, attempts: 3 },
      'too-big-and-unreadable': { state: 'failed', commit: 'any', finishedAt, attempts: 3 },
      fixed: { state: 'failed', commit: 'an older one', finishedAt, attempts: 3 },
      moved: { state: 'done', commit: 'an older one', finishedAt },
    });
    new Indexer(`file://${root}/`).start();
    await vi.waitFor(() => expect(states.get('moved')!.state).toBe('failed'), 20_000);
    expect(history).toEqual(['cut running', 'cut failed', 'fatal failed', ...['flaky', 'fixed', 'moved']
      .flatMap(name => [`${name} running`, `${name} failed`])]);
    expect(states.get('fatal')).toMatchObject({ attempts: 3, error: expect.stringContaining('more memory') });
    expect(states.get('fixed')).toMatchObject({ attempts: 1, commit: head('fixed') });
  }, 30_000);

  it('does not repeat an index that finished after the list was read', async () => {
    repo('one');
    const { states, history } = registry({ one: { state: 'running', attempts: 1 } });
    vi.mocked(HydraDB.list).mockImplementationOnce(async () => {
      const rows = [{ repo: 'one', indexing: states.get('one') }];
      states.set('one', { state: 'done', finishedAt: new Date().toISOString() });
      return rows;
    });
    const indexer = new Indexer(`file://${root}/`);
    await indexer['resume']();
    expect(history).toEqual([]);
    await indexer.add(['one']);
    expect(history).toEqual(['one queued']);
    await indexer['last'];
  });

  it('queues a repo once for concurrent calls, also when the database fails for one of them', async () => {
    repo('one');
    const { history } = registry();
    const indexer = new Indexer(`file://${root}/`);
    vi.mocked(HydraDB.prototype.track).mockRejectedValueOnce(new Error('HTTP 503'));
    const calls = await Promise.allSettled([['one'], ['one', 'one'], ['one']].map(names => indexer.add(names)));
    expect(calls.map(call => call.status).sort()).toEqual(['fulfilled', 'fulfilled', 'rejected']);
    await indexer['last'];
    expect(history).toEqual(['one queued', 'one running', 'one failed']);
  }, 30_000);

  it('continues with the next repo when the state of one cannot be read', async () => {
    repo('two');
    const { history } = registry({ one: { state: 'queued' }, two: { state: 'queued' } });
    vi.mocked(HydraDB.prototype.status).mockRejectedValueOnce(new Error('HTTP 503'));
    const indexer = new Indexer(`file://${root}/`);
    await indexer['resume']();
    await indexer['last'];
    expect(history).toEqual(['two running', 'two failed']);
  }, 30_000);

  it('removes what a killed server left in the scratch directory', async () => {
    repo('one');
    registry();
    const scratch = join(tmpdir(), `spannercg-index-${process.pid}`);
    mkdirSync(join(scratch, 'one', '.git'), { recursive: true });
    const indexer = new Indexer(`file://${root}/`);
    await indexer.add(['one']);
    await indexer['last'];
    expect(vi.mocked(HydraDB.prototype.track).mock.lastCall![0].error).toContain('MODULE_NOT_FOUND');
    expect(existsSync(scratch)).toBe(false);
  }, 30_000);

  it('rejects a prefix with credentials or without a trailing slash', () => {
    for (const prefix of ['https://github.com/org', 'https://token@github.com/org/']) {
      expect(() => new Indexer(prefix)).toThrow('GIT_URL_PREFIX');
    }
  });

  it.each([[['../other']], [['..']], [['org/repo']], [[]]])('does not accept %j as repos', async repos => {
    registry();
    await connected(async client => {
      expect(await client.callTool({ name: 'graph_index', arguments: { repos } })).toMatchObject({ isError: true });
    });
  });
});

describe('MCP', () => {
  it('needs the token, and offers indexing only with a Git URL prefix', async () => {
    const names = (client: Client) => client.listTools().then(({ tools }) => tools.map(tool => tool.name).sort());
    await connected(async (client, url) => {
      expect((await fetch(url, { method: 'POST' })).status).toBe(401);
      expect(await names(client)).toEqual(['graph_neighbors', 'graph_search', 'graph_status']);
    });
    vi.spyOn(HydraDB, 'list').mockResolvedValue([]);
    vi.stubEnv('GIT_URL_PREFIX', 'https://github.com/org/');
    await connected(async client => expect(await names(client)).toContain('graph_index'));
  });
});
