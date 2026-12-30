import { createHash, randomUUID } from 'node:crypto';
import type { SqliteDatabase } from './sqlite-adapter';

type Row = Record<string, unknown>;
type Page = {
  columns: string[];
  rows: { type: string; value?: unknown }[][];
  next_cursor?: string | null;
};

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
  SET n:CodeSymbol,n.repo=row.repo,n.startedAt=row.startedAt,n.snapshot=row.snapshot,n.symbol=row.symbol,n.name=row.name,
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
  SET n:CodeFile,n.repo=row.repo,n.startedAt=row.startedAt,n.snapshot=row.snapshot,n.path=row.path,n.details=row.details
  RETURN count(n) AS written`;

export class HydraDB {
  private readonly repo = required('HYDRADB_REPO');
  private readonly token = required('HYDRADB_TOKEN');
  private readonly queryUrl = new URL(required('HYDRADB_URL'));
  private readonly namespace = process.env.HYDRADB_NAMESPACE || 'default';
  private readonly cell = process.env.HYDRADB_CELL || 'cell-0';

  constructor() {
    const url = this.queryUrl;
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error('HYDRADB_URL must be an HTTP(S) base URL');
    }
    url.pathname = `${url.pathname.replace(/\/$/, '')}/v1/graphs/${encodeURIComponent(process.env.HYDRADB_GRAPH || 'default')}/query`;
  }

  private async run(query: string, parameters: Row): Promise<Row[]> {
    const response = await fetch(this.queryUrl, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(60_000),
      headers: {
        'Content-Type': 'application/json', Authorization: `Bearer ${this.token}`,
        'X-Graph-Namespace': this.namespace,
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

  async status() {
    const [result] = await this.run(`
      MATCH (g {id:$id})
      RETURN g.repo AS repo,g.snapshot AS snapshot,g.files AS files,g.nodes AS nodes,g.edges AS edges`,
    { id: vertex(this.repo) });
    return result ?? null;
  }

  private async snapshot() {
    const current = await this.status();
    if (!current?.snapshot) throw new Error('Index this repository first');
    return current.snapshot;
  }

  async search(text: string, kind?: string, limit = 50) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error('Limit must be 1–50');
    return this.run(`
      MATCH (n:CodeSymbol {snapshot:$snapshot})
      WHERE toLower(n.name) CONTAINS $text ${kind ? 'AND n.kind=$kind' : ''}
      RETURN n.symbol AS symbol,n.name AS name,n.kind AS kind,n.path AS path,
             n.startLine AS startLine,n.endLine AS endLine LIMIT $limit`,
    { snapshot: await this.snapshot(), text: text.toLowerCase(), kind, limit });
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

  private async remove(snapshot: string, abandonedBefore = 0) {
    for (const label of ['CodeSymbol', 'CodeFile']) {
      let removed: unknown;
      do {
        [{ removed }] = await this.run(`
          MATCH (n:${label}) WHERE n.snapshot=$snapshot OR (n.repo=$repo AND n.startedAt < $abandonedBefore)
          WITH n LIMIT 500 DETACH DELETE n RETURN count(n) AS removed`,
        { snapshot, repo: this.repo, abandonedBefore }) as [Row];
      } while (removed);
    }
  }

  async publish(db: SqliteDatabase) {
    const previous = await this.status();
    const snapshot = randomUUID();
    const startedAt = Date.now();
    const write = async (table: 'nodes' | 'edges' | 'files', query: string, map: (row: Row) => Row) => {
      let rows: Row[] = [];
      let size = 0;
      let total = 0;
      const send = async () => {
        const [page] = await this.run(query, { rows });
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
    try {
      counts.files = await write('files', files, row => ({
        vertex: vertex(snapshot, 'file', String(row.path)), repo: this.repo, startedAt, snapshot, path: row.path,
        details: JSON.stringify(row),
      }));
      counts.nodes = await write('nodes', symbols, row => ({
        vertex: vertex(snapshot, 'node', String(row.id)), repo: this.repo, startedAt, snapshot, symbol: row.id, name: row.name,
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
    { rows: [{ vertex: vertex(this.repo), repo: this.repo, snapshot, ...counts }] });
    // An index killed halfway cannot clean up. No index runs for a day, so older snapshots are leftovers.
    await this.remove(String(previous?.snapshot ?? ''), startedAt - 86_400_000)
      .catch(() => console.warn('Old snapshot cleanup failed'));
    return { repo: this.repo, snapshot, ...counts };
  }
}
