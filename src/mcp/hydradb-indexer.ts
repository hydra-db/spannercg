import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { HydraDB } from '../db/hydradb';

const run = promisify(execFile);
const HOUR = 3_600_000;

function reason(cause: unknown) {
  const { stderr, message } = cause as Error & { stderr?: string };
  return stderr?.trim().slice(-500) || message;
}

/**
 * Indexes the repos under one Git URL prefix, one at a time, and repeats that daily for the
 * ones that changed. The database holds the list, so a restarted server continues with it.
 */
export class Indexer {
  private readonly pending = new Set<string>();
  private last = Promise.resolve();

  constructor(private readonly prefix: string) {
    const { username, password } = new URL(prefix);
    if (!prefix.endsWith('/') || username || password) {
      throw new Error('GIT_URL_PREFIX must end with / and hold no credentials, like https://github.com/my-org/');
    }
  }

  start() {
    const resume = () => this.resume().catch(error => console.error(`Cannot read the list of repos: ${error}`));
    void resume();
    setInterval(resume, HOUR).unref();
  }

  async add(names: string[]) {
    const repos = names.map(name => name.toLowerCase());
    await Promise.all(repos.map(repo => this.head(repo)));
    for (const repo of repos) {
      if (this.pending.has(repo)) continue;
      await new HydraDB(repo).track({ state: 'queued', attempts: 0, error: undefined });
      this.enqueue(repo);
    }
  }

  private async resume() {
    for (const { repo, indexing } of await HydraDB.list()) {
      if (!indexing) continue;
      const { state, commit, finishedAt = '' } = indexing;
      if (state === 'done' || state === 'failed') {
        if (Date.now() - Date.parse(finishedAt) < 24 * HOUR) continue;
        // A repo that cannot be read is queued too, so that graph_status shows why.
        if (await this.head(repo).catch(() => undefined) === commit) continue;
      }
      this.enqueue(repo);
    }
  }

  private enqueue(repo: string) {
    if (this.pending.has(repo)) return;
    this.pending.add(repo);
    this.last = this.last.then(() => this.index(repo)).finally(() => this.pending.delete(repo));
  }

  private async index(repo: string) {
    const store = new HydraDB(repo);
    const startedAt = new Date().toISOString();
    let work: string | undefined;
    try {
      const attempts = ((await store.status())?.indexing?.attempts ?? 0) + 1;
      // Running out of memory kills the server too. Without a limit it would restart into the same index forever.
      if (attempts > 2) throw new Error('The server stopped twice during this index. It may need more memory');
      await store.track({ state: 'running', startedAt, finishedAt: undefined, error: undefined, attempts });
      work = await mkdtemp(join(tmpdir(), 'spannercg-source-'));
      const source = join(work, repo);
      await this.git('clone', '--quiet', '--depth=1', this.prefix + repo, source);
      const commit = await this.git('-C', source, 'rev-parse', 'HEAD');
      await run(process.execPath, [
        resolve(__dirname, '../bin/codegraph.js'), 'index', source, '--quiet', '--no-color',
      ], { env: { ...process.env, HYDRADB_REPO: repo, MCP_TOKEN: undefined, GIT_TOKEN: undefined }, timeout: 3 * HOUR });
      await store.track({ state: 'done', commit, finishedAt: new Date().toISOString(), attempts: 0 });
    } catch (cause) {
      const error = reason(cause);
      console.error(`Index of ${repo} failed: ${error}`);
      await store.track({ state: 'failed', error, finishedAt: new Date().toISOString(), attempts: 0 })
        .catch(() => undefined);
    } finally {
      if (work) await rm(work, { recursive: true, force: true });
    }
  }

  private async head(repo: string) {
    try {
      return (await this.git('ls-remote', this.prefix + repo, 'HEAD')).split('\t')[0];
    } catch (cause) {
      throw new Error(`Cannot read ${this.prefix}${repo}: ${reason(cause)}`, { cause });
    }
  }

  private async git(...args: string[]) {
    const token = process.env.GIT_TOKEN;
    // The environment keeps the token off the command line and out of the checkout.
    const { stdout } = await run('git', args, {
      timeout: HOUR / 4,
      env: {
        PATH: process.env.PATH, HOME: tmpdir(), GIT_TERMINAL_PROMPT: '0',
        ...token && {
          GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `http.${this.prefix}.extraHeader`,
          GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`,
        },
      },
    });
    return stdout.trim();
  }
}
