import { createHash, randomUUID } from 'node:crypto';
import type { SqliteDatabase } from './sqlite-adapter';

type Row = Record<string, unknown>;
type Page = {
  columns: string[];
  rows: { type: string; value?: unknown }[][];
  next_cursor?: string | null;
};
export type Indexing = {
  state: 'queued' | 'running' | 'done' | 'failed';
  commit?: string;
  startedAt?: string;
  finishedAt?: string;
  error?: string;
  attempts?: number;
};

// A query may read 100,000 rows. Reading the symbols in parts keeps larger repos searchable.
const PARTS = Array.from({ length: 8 }, (_, part) => part);

export function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function vertex(...parts: string[]) {
  const hash = createHash('sha256').update(JSON.stringify(['spannercg', ...parts])).digest();
  const id = hash.readBigUInt64BE() & 0x7fffffffffffffffn;
  return (JSON as JSON & { rawJSON(value: string): object }).rawJSON(id.toString());
}

const symbols = `
  UNWIND $rows AS row MERGE (n {id:row.vertex})
  SET n:CodeSymbol,n.part=row.part,n.symbol=row.symbol,n.name=row.name,
      n.kind=row.kind,n.path=row.path,n.language=row.language,n.startLine=row.startLine,
      n.endLine=row.endLine,n.qualifiedName=row.qualifiedName,n.details=row.details
  RETURN count(n) AS written`;
const edges = `
  UNWIND $rows AS row
  MATCH (a:CodeSymbol {id:row.source})
  MATCH (b:CodeSymbol {id:row.target})
  MERGE (a)-[r:CODE_EDGE {id:row.vertex}]->(b)
  SET r.kind=row.kind,r.details=row.details
  RETURN count(r) AS written`;
const files = `
  UNWIND $rows AS row MERGE (n {id:row.vertex})
  SET n:CodeFile,n.part=row.part,n.path=row.path,n.details=row.details
  RETURN count(n) AS written`;

export class HydraDB {
  readonly repo: string;
  private readonly token = required('HYDRADB_TOKEN');
  private readonly queryUrl = new URL(required('HYDRADB_URL'));
  private readonly cell = process.env.HYDRADB_CELL || 'cell-0';

  constructor(repo = required('HYDRADB_REPO')) {
    this.repo = repo.toLowerCase();
    const url = this.queryUrl;
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error('HYDRADB_URL must be an HTTP(S) base URL');
    }
    url.pathname = `${url.pathname.replace(/\/$/, '')}/v1/graphs/${encodeURIComponent(process.env.HYDRADB_GRAPH || 'default')}/query`;
  }

  private namespace(name = this.repo) {
    return (process.env.HYDRADB_NAMESPACE || 'default').replace('{repo}', Buffer.from(name).toString('base64url'));
  }

  private async run(query: string, parameters: Row, namespace = this.namespace()): Promise<Row[]> {
    const response = await fetch(this.queryUrl, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(60_000),
      headers: {
        'Content-Type': 'application/json', Authorization: `Bearer ${this.token}`,
        'X-Graph-Namespace': namespace,
      },
      body: JSON.stringify({ cell_id: this.cell, query, parameters }),
    });
    if (!response.ok) {
      const body = await response.json().catch(() => null) as { error?: { code?: string } } | null;
      throw new Error(`HydraDB HTTP ${response.status}: ${body?.error?.code ?? 'query failed'}`);
    }
    const page = await response.json() as Page;
    if (page.next_cursor || !Array.isArray(page.columns) || !Array.isArray(page.rows)) {
      throw new Error('Incomplete HydraDB response');
    }
    return page.rows.map(row => Object.fromEntries(page.columns.map((key, i) => [key, row[i]!.value ?? null])));
  }

  /** For the writes of an index, which can take an hour. All of them can safely run twice. */
  private async runWithRetries(query: string, parameters: Row) {
    for (const seconds of [1, 10, 60]) {
      try {
        return await this.run(query, parameters);
      } catch (error) {
        if (String(error).includes('HydraDB HTTP 4')) throw error;
        await new Promise(resolve => setTimeout(resolve, seconds * 1000));
      }
    }
    return this.run(query, parameters);
  }

  /** Every repo that was published or queued, with its counts and the state of its index. */
  static async list() {
    const db = new HydraDB('repos');
    return db.rows(await db.run(`
      MATCH (g:CodeRepository)
      RETURN g.repo AS repo,g.snapshot AS snapshot,g.files AS files,g.nodes AS nodes,g.edges AS edges,
             g.indexing AS indexing`, {}, db.namespace('repos')));
  }

  async status() {
    const [row] = this.rows(await this.run(`
      MATCH (g {id:$id})
      RETURN g.repo AS repo,g.snapshot AS snapshot,g.files AS files,g.nodes AS nodes,g.edges AS edges,
             g.indexing AS indexing`, { id: vertex(this.repo) }, this.namespace('repos')));
    return row ?? null;
  }

  private rows(rows: Row[]) {
    return rows.map(({ indexing, ...row }) => ({
      ...row, repo: String(row.repo), indexing: indexing ? JSON.parse(String(indexing)) as Indexing : undefined,
    } as Row & { repo: string; indexing?: Indexing }));
  }

  async track(change: Indexing) {
    const indexing = JSON.stringify({ ...(await this.status())?.indexing, ...change });
    await this.run(`
      UNWIND $rows AS row MERGE (g {id:row.vertex})
      SET g:CodeRepository,g.repo=row.repo,g.indexing=row.indexing`,
    { rows: [{ vertex: vertex(this.repo), repo: this.repo, indexing }] }, this.namespace('repos'));
  }

  private async snapshot() {
    const current = await this.status();
    if (!current?.snapshot) throw new Error(`${this.repo} has no graph yet. graph_status lists the repos that do`);
    return current.snapshot;
  }

  async search(text: string, kind?: string, limit = 50) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error('Limit must be 1–50');
    const snapshot = await this.snapshot();
    const found = await Promise.all(PARTS.map(part => this.run(`
      MATCH (n:CodeSymbol {part:$part})
      WHERE toLower(n.name) CONTAINS $text ${kind ? 'AND n.kind=$kind' : ''}
      RETURN n.symbol AS symbol,n.name AS name,n.kind AS kind,n.path AS path,
             n.startLine AS startLine,n.endLine AS endLine LIMIT $limit`,
    { part: `${snapshot}:${part}`, text: text.toLowerCase(), kind, limit })));
    return found.flat().slice(0, limit);
  }

  // The ID already identifies the snapshot. Adding a label or property here makes the
  // engine scan every symbol instead of looking one up.
  async neighbors(symbol: string, direction: 'in' | 'out') {
    const snapshot = String(await this.snapshot());
    const pattern = direction === 'in' ? '<-[r:CODE_EDGE]-' : '-[r:CODE_EDGE]->';
    return this.run(`
      MATCH (n {id:$id})${pattern}(m)
      RETURN r.kind AS relation,m.symbol AS symbol,m.name AS name,m.path AS path,
             m.startLine AS startLine LIMIT 50`,
    { id: vertex(snapshot, 'node', symbol) });
  }

  private async remove(snapshot: string) {
    for (const part of ['files', ...PARTS]) {
      let removed: unknown;
      do {
        [{ removed }] = await this.runWithRetries(`
          MATCH (n:${part === 'files' ? 'CodeFile' : 'CodeSymbol'} {part:$part})
          WITH n LIMIT 500 DETACH DELETE n RETURN count(n) AS removed`, { part: `${snapshot}:${part}` }) as [Row];
      } while (removed);
    }
    await this.run('MATCH (s {id:$id}) DELETE s', { id: vertex(snapshot) });
  }

  async publish(db: SqliteDatabase) {
    const snapshot = randomUUID();
    const startedAt = Date.now();
    const write = async (table: 'nodes' | 'edges' | 'files', query: string, map: (row: Row) => Row) => {
      let rows: Row[] = [];
      let size = 0;
      let total = 0;
      const send = async () => {
        const [page] = await this.runWithRetries(query, { rows });
        if (page?.written !== rows.length) throw new Error(`Incomplete HydraDB ${table} write`);
      };
      for (const row of db.prepare(`SELECT * FROM ${table}`).iterate()) {
        const item = map(row);
        const bytes = Buffer.byteLength(JSON.stringify(item));
        if (rows.length && (rows.length >= 250 || size + bytes > 512 * 1024)) {
          await send();
          rows = [];
          size = 0;
        }
        rows.push(item);
        size += bytes;
        total++;
      }
      if (rows.length) await send();
      return total;
    };
    const counts = { files: 0, nodes: 0, edges: 0 };
    let symbol = 0;
    try {
      await this.run(`
        UNWIND $rows AS row MERGE (s {id:row.vertex})
        SET s:CodeSnapshot,s.repo=row.repo,s.snapshot=row.snapshot,s.startedAt=row.startedAt`,
      { rows: [{ vertex: vertex(snapshot), repo: this.repo, snapshot, startedAt }] });
      counts.files = await write('files', files, row => ({
        vertex: vertex(snapshot, 'file', String(row.path)), part: `${snapshot}:files`, path: row.path,
        details: JSON.stringify(row),
      }));
      counts.nodes = await write('nodes', symbols, row => ({
        vertex: vertex(snapshot, 'node', String(row.id)), part: `${snapshot}:${symbol++ % PARTS.length}`,
        symbol: row.id, name: row.name,
        path: row.file_path, kind: row.kind, language: row.language, startLine: row.start_line,
        endLine: row.end_line, qualifiedName: row.qualified_name, details: JSON.stringify(row),
      }));
      counts.edges = await write('edges', edges, row => ({
        vertex: vertex(snapshot, 'edge', String(row.id)), kind: row.kind, details: JSON.stringify(row),
        source: vertex(snapshot, 'node', String(row.source)), target: vertex(snapshot, 'node', String(row.target)),
      }));
    } catch (error) {
      await this.remove(snapshot).catch(() => undefined);
      throw error;
    }
    await this.run(`
      UNWIND $rows AS row MERGE (g {id:row.vertex})
      SET g:CodeRepository,g.repo=row.repo,g.snapshot=row.snapshot,
          g.files=row.files,g.nodes=row.nodes,g.edges=row.edges`,
    { rows: [{ vertex: vertex(this.repo), repo: this.repo, snapshot, ...counts }] }, this.namespace('repos'));
    try {
      // The previous snapshot, and what an index that was killed left behind.
      const old = await this.run(`
        MATCH (s:CodeSnapshot)
        WHERE s.repo=$repo AND s.startedAt<$startedAt
        RETURN s.snapshot AS snapshot`, { repo: this.repo, startedAt });
      for (const row of old) await this.remove(String(row.snapshot));
    } catch {
      console.warn('Old snapshot cleanup failed');
    }
    return { repo: this.repo, snapshot, ...counts };
  }
}
