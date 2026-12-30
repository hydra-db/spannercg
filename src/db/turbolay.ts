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
  SET n:CodeSymbol,n.snapshot=row.snapshot,n.symbol=row.symbol,n.name=row.name,
      n.kind=row.kind,n.path=row.path,n.language=row.language,n.startLine=row.startLine,
      n.endLine=row.endLine,n.qualifiedName=row.qualifiedName,n.details=row.details`;
const edges = `
  UNWIND $rows AS row
  MATCH (a:CodeSymbol {id:row.source})
  MATCH (b:CodeSymbol {id:row.target})
  MERGE (a)-[r:CODE_EDGE {id:row.vertex}]->(b)
  SET r.kind=row.kind,r.details=row.details`;
const files = `
  UNWIND $rows AS row MERGE (n {id:row.vertex})
  SET n:CodeFile,n.snapshot=row.snapshot,n.path=row.path,n.details=row.details`;

export class Turbolay {
  private readonly repo = required('TURBOLAY_REPO');
  private readonly token = required('TURBOLAY_TOKEN');
  private readonly queryUrl = new URL(required('TURBOLAY_URL'));
  private readonly namespace = process.env.TURBOLAY_NAMESPACE || 'default';
  private readonly cell = process.env.TURBOLAY_CELL || 'cell-0';

  constructor() {
    const url = this.queryUrl;
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error('TURBOLAY_URL must be an HTTP(S) base URL');
    }
    url.pathname = `${url.pathname.replace(/\/$/, '')}/v1/graphs/${encodeURIComponent(process.env.TURBOLAY_GRAPH || 'default')}/query`;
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
      throw new Error(`Turbolay HTTP ${response.status}: ${body?.error?.code ?? 'query failed'}`);
    }
    const page = await response.json() as Page;
    if (page.next_cursor || !Array.isArray(page.columns) || !Array.isArray(page.rows)) {
      throw new Error('Incomplete Turbolay response');
    }
    return page.rows.map(row => Object.fromEntries(page.columns.map((key, i) => [key, row[i]!.value ?? null])));
  }

  async status() {
    const [result] = await this.run(`
      MATCH (g:CodeRepository {id:$id})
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

  async neighbors(symbol: string, direction: 'in' | 'out') {
    const snapshot = String(await this.snapshot());
    const pattern = direction === 'in' ? '<-[r:CODE_EDGE]-' : '-[r:CODE_EDGE]->';
    return this.run(`
      MATCH (n:CodeSymbol {id:$id,snapshot:$snapshot})${pattern}(m:CodeSymbol)
      RETURN r.kind AS relation,m.symbol AS symbol,m.name AS name,m.path AS path,
             m.startLine AS startLine LIMIT 50`,
    { id: vertex(snapshot, 'node', symbol), snapshot });
  }

  private async remove(snapshot: string) {
    for (const label of ['CodeSymbol', 'CodeFile']) {
      await this.run(`MATCH (n:${label} {snapshot:$snapshot}) DETACH DELETE n`, { snapshot });
    }
  }

  async publish(db: SqliteDatabase) {
    const previous = await this.status();
    const snapshot = randomUUID();
    const write = async (table: 'nodes' | 'edges' | 'files', query: string, map: (row: Row) => Row) => {
      let rows: Row[] = [];
      let size = 0;
      let total = 0;
      for (const row of db.prepare(`SELECT * FROM ${table}`).iterate()) {
        const item = map(row);
        const bytes = Buffer.byteLength(JSON.stringify(item));
        if (rows.length && (rows.length >= 250 || size + bytes > 512 * 1024)) {
          await this.run(query, { rows });
          rows = [];
          size = 0;
        }
        rows.push(item);
        size += bytes;
        total++;
      }
      if (rows.length) await this.run(query, { rows });
      return total;
    };
    const counts = { files: 0, nodes: 0, edges: 0 };
    try {
      counts.files = await write('files', files, row => ({
        vertex: vertex(snapshot, 'file', String(row.path)), snapshot, path: row.path, details: JSON.stringify(row),
      }));
      counts.nodes = await write('nodes', symbols, row => ({
        vertex: vertex(snapshot, 'node', String(row.id)), snapshot, symbol: row.id, name: row.name,
        path: row.file_path, kind: row.kind, language: row.language, startLine: row.start_line,
        endLine: row.end_line, qualifiedName: row.qualified_name, details: JSON.stringify(row),
      }));
      counts.edges = await write('edges', edges, row => ({
        vertex: vertex(snapshot, 'edge', String(row.id)), kind: row.kind, details: JSON.stringify(row),
        source: vertex(snapshot, 'node', String(row.source)), target: vertex(snapshot, 'node', String(row.target)),
      }));
      for (const [label, total] of [['CodeFile', counts.files], ['CodeSymbol', counts.nodes]] as const) {
        const [check] = await this.run(`MATCH (n:${label} {snapshot:$snapshot}) RETURN count(n) AS total`, { snapshot });
        if (check?.total !== total) throw new Error(`Incomplete Turbolay ${label} write`);
      }
      const [check] = await this.run(`
        MATCH (a:CodeSymbol {snapshot:$snapshot})-[r:CODE_EDGE]->(b:CodeSymbol)
        RETURN count(r) AS total`, { snapshot });
      if (check?.total !== counts.edges) throw new Error('Incomplete Turbolay edge write');
    } catch (error) {
      await this.remove(snapshot).catch(() => undefined);
      throw error;
    }
    await this.run(`
      UNWIND $rows AS row MERGE (g {id:row.vertex})
      SET g:CodeRepository,g.repo=row.repo,g.snapshot=row.snapshot,
          g.files=row.files,g.nodes=row.nodes,g.edges=row.edges`,
    { rows: [{ vertex: vertex(this.repo), repo: this.repo, snapshot, ...counts }] });
    if (previous?.snapshot) {
      await this.remove(String(previous.snapshot)).catch(() => console.warn('Old snapshot cleanup failed'));
    }
    return { repo: this.repo, snapshot, ...counts };
  }
}
