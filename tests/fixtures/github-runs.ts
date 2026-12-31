// GitHub's workflow runs and artifacts in memory, for the tests of scripts/lib/trusted-runs.mjs and of the jobs that use
// it, and of the heartbeat Worker: `get` answers the API paths they read the way GitHub does (newest first, pages of up
// to 100, total_count).

export const REPO_ID = 42;
export const FORK_ID = 7;

export interface FakeRun {
  id: number;
  path: string;
  event: string;
  head_branch: string;
  created_at: string;
  conclusion: string | null;
  /** Default: completed. */
  status?: string;
  /** When it ended, for a completed run. */
  updated_at?: string;
  repository: { id: number };
  head_repository: { id: number } | null;
}
export interface FakeArtifact {
  id: number;
  name: string;
  expired: boolean;
  created_at: string;
  workflow_run: { id: number; repository_id: number; head_repository_id: number | undefined; head_branch: string } | null;
}

export class FakeGitHub {
  readonly runs = new Map<number, FakeRun>();
  readonly artifacts: FakeArtifact[] = [];
  readonly calls: string[] = [];
  /** Paths that match throw like a reader whose retries are used up. */
  fail: RegExp | null = null;
  private nextArtifact = 1;

  /** A run of `file` on this repository's main by a dispatch, unless `over` says otherwise. */
  run(id: number, file: string, createdMs: number, over: Partial<FakeRun> = {}): FakeRun {
    const run: FakeRun = {
      id,
      path: `.github/workflows/${file}`,
      event: 'workflow_dispatch',
      head_branch: 'main',
      created_at: new Date(createdMs).toISOString(),
      conclusion: 'success',
      repository: { id: REPO_ID },
      head_repository: { id: REPO_ID },
      ...over,
    };
    this.runs.set(id, run);
    return run;
  }

  /** An artifact of `run`, uploaded when the run was created, unless `over` says otherwise. */
  artifact(name: string, run: FakeRun, over: Partial<FakeArtifact> = {}): FakeArtifact {
    const a: FakeArtifact = {
      id: this.nextArtifact++,
      name,
      expired: false,
      created_at: run.created_at,
      workflow_run: { id: run.id, repository_id: run.repository.id, head_repository_id: run.head_repository?.id, head_branch: run.head_branch },
      ...over,
    };
    this.artifacts.push(a);
    return a;
  }

  /** `count` artifacts named `name` of a fork's pull request runs, the oldest at `fromMs`, a minute apart. The fork's
   *  branch is called main too. */
  crowd(name: string, file: string, count: number, fromMs: number, firstRun = 900_000): void {
    for (let i = 0; i < count; i++) {
      const run = this.run(firstRun + i, file, fromMs + i * 60_000, { event: 'pull_request', head_repository: { id: FORK_ID } });
      this.artifact(name, run);
    }
  }

  readonly get = async (path: string): Promise<unknown> => {
    this.calls.push(path);
    if (this.fail?.test(path)) throw new Error('HTTP 500 after 3 attempt(s)');
    const url = new URL(path, 'https://api.github.test');
    const q = url.searchParams;
    const newest = <T extends { created_at: string }>(list: T[]): T[] => [...list].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
    const per = Number(q.get('per_page') ?? 30);
    const page = <T>(list: T[]): T[] => list.slice((Number(q.get('page') ?? 1) - 1) * per).slice(0, per);
    const at = url.pathname.replace(/^\/repos\/[^/]+\/[^/]+\/actions\//, '');
    let m: RegExpExecArray | null;
    if (at === 'artifacts') {
      const all = newest(this.artifacts.filter((a) => a.name === q.get('name')));
      return { total_count: all.length, artifacts: page(all) };
    }
    if ((m = /^runs\/(\d+)$/.exec(at))) {
      const run = this.runs.get(Number(m[1]));
      if (!run) throw new Error('HTTP 404 after 1 attempt(s)');
      return run;
    }
    if ((m = /^runs\/(\d+)\/artifacts$/.exec(at))) {
      const all = newest(this.artifacts.filter((a) => a.workflow_run?.id === Number(m![1]) && a.name === q.get('name')));
      return { total_count: all.length, artifacts: page(all) };
    }
    const inStatus = (r: FakeRun): boolean => !q.has('status') || (r.status ?? 'completed') === q.get('status');
    if (at === 'runs') {
      const all = newest([...this.runs.values()].filter((r) => r.event === q.get('event') && inStatus(r)));
      return { total_count: all.length, workflow_runs: page(all) };
    }
    if ((m = /^workflows\/([^/]+)\/runs$/.exec(at))) {
      const since = q.get('created') ? Date.parse(q.get('created')!.replace(/^>=/, '')) : 0;
      const all = newest(
        [...this.runs.values()].filter((r) => r.path === `.github/workflows/${m![1]}` && r.head_branch === q.get('branch') && r.event === q.get('event') && inStatus(r) && Date.parse(r.created_at) >= since),
      );
      return { total_count: all.length, workflow_runs: page(all) };
    }
    throw new Error(`no route for ${path}`);
  };
}
