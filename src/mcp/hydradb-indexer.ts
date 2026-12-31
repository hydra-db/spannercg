import { execFile } from 'node:child_process';
import { mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
import { HydraDB, type Indexing } from '../db/hydradb';
import { NODE_RUNTIME_FLAGS, WASM_RUNTIME_FLAGS } from '../extraction/wasm-runtime-flags';

const run = promisify(execFile);
const HOUR = 3_600_000;
const ATTEMPTS = 2;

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
  private turn = Promise.resolve();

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
      await this.enqueue(repo, async () => {
        await new HydraDB(repo).track({ state: 'queued', error: undefined });
        return true;
      });
    }
  }

  private async resume() {
    for (const { repo, indexing } of await HydraDB.list()) {
      if (!indexing || !await this.due(repo, indexing)) continue;
      // An index may have finished since the list was read.
      await this.enqueue(repo, async () =>
        isDeepStrictEqual((await new HydraDB(repo).status())?.indexing, indexing),
      ).catch(error => console.error(`Cannot queue ${repo}: ${error}`));
    }
  }

  private async due(repo: string, { state, commit, attempts = 0, finishedAt = '' }: Indexing) {
    if (state === 'queued' || state === 'running') return true;
    if (Date.now() - Date.parse(finishedAt) < 24 * HOUR) return false;
    if (state === 'failed' && attempts <= ATTEMPTS) return true;
    const head = await this.head(repo).catch(() => undefined);
    // A repo that became unreadable is queued too, so that graph_status shows why.
    return head ? head !== commit : state === 'done';
  }

  /** Prepares one repo at a time, so that concurrent calls cannot queue a repo twice. */
  private enqueue(repo: string, prepare: () => Promise<boolean>) {
    const turn = this.turn.then(async () => {
      if (this.pending.has(repo) || !await prepare()) return;
      this.pending.add(repo);
      this.last = this.last.then(() => this.index(repo)).finally(() => this.pending.delete(repo));
    });
    this.turn = turn.catch(() => undefined);
    return turn;
  }

  private async index(repo: string) {
    const store = new HydraDB(repo);
    const startedAt = new Date().toISOString();
    // A container restarts with the same process ID, so this also finds what a killed server left.
    const work = join(tmpdir(), `spannercg-index-${process.pid}`);
    let attempts = 1;
    try {
      const last = (await store.status())?.indexing;
      if (last?.state === 'running') attempts += last.attempts ?? 0;
      // Running out of memory kills the server too. Without a limit it would restart into the same index forever.
      if (attempts > ATTEMPTS) throw new Error('The server stopped twice during this index. It may need more memory');
      const head = await this.head(repo);
      await store.track({ state: 'running', commit: head, startedAt, finishedAt: undefined, error: undefined, attempts });
      await rm(work, { recursive: true, force: true });
      await mkdir(work, { mode: 0o700 });
      const source = join(work, repo);
      await this.git('clone', '--quiet', '--depth=1', this.prefix + repo, source);
      const commit = await this.git('-C', source, 'rev-parse', 'HEAD');
      // Without these flags the CLI starts itself again, and the timeout would stop only the first process.
      await run(process.execPath, [
        ...NODE_RUNTIME_FLAGS, ...WASM_RUNTIME_FLAGS,
        resolve(__dirname, '../bin/codegraph.js'), 'index', source, '--quiet', '--no-color',
      ], {
        env: { ...process.env, HYDRADB_REPO: repo, TMPDIR: work, MCP_TOKEN: undefined, GIT_TOKEN: undefined },
        timeout: 3 * HOUR, killSignal: 'SIGKILL',
      });
      await store.track({ state: 'done', commit, finishedAt: new Date().toISOString() });
    } catch (cause) {
      const error = reason(cause);
      console.error(`Index of ${repo} failed: ${error}`);
      await store.track({ state: 'failed', error, finishedAt: new Date().toISOString(), attempts })
        .catch(() => undefined);
    } finally {
      await rm(work, { recursive: true, force: true }).catch(error => console.error(`Cannot remove ${work}: ${error}`));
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
