import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { computeAppTreeHash } from './app-inputs-hash.ts';

export interface CheckRun {
  id: number;
  run_attempt: number;
  workflow_id: number;
  head_sha: string;
  head_branch: string;
  event: string;
  display_title: string;
  status: string;
  conclusion: string | null;
}
export interface CheckJob {
  id: number;
  name: string;
  conclusion: string | null;
}
export interface Receipt {
  schema: number;
  repository: string;
  parentRunId: string;
  sha: string;
  appTreeHash?: string;
  testTreeHash?: string;
  testSha: string;
  requiredJobs: string[];
}
export interface ParentCheck {
  repository: string;
  runId: string;
  sha: string;
}
export interface PrivateEvidence {
  runId: number;
  attempt: number;
  workflowId: number;
  testSha: string;
  requiredJobCount: number;
  appTreeHash?: string;
  testTreeHash?: string;
  reused?: boolean;
}
export type Api = (_route: string, _body?: unknown) => Promise<unknown>;
export type ReceiptLoader = (_run: CheckRun) => Promise<Receipt | undefined>;

export class ApiHttpError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`Closed check API failed (HTTP ${status})`);
    this.status = status;
  }
}

const DEFAULT_DISPATCH_POLL_DELAYS_MS = [
  1_000, 2_000, 3_000, 5_000, 5_000, 10_000, 10_000, 10_000, 14_000,
];

export function assertCurrentSuccess(
  current: Pick<CheckRun, 'id' | 'run_attempt' | 'head_sha' | 'status' | 'conclusion'>,
  selected: Pick<CheckRun, 'id' | 'run_attempt' | 'head_sha'>,
) {
  assert.equal(current.id, selected.id);
  assert.equal(current.head_sha, selected.head_sha);
  assert.ok(current.run_attempt >= selected.run_attempt);
  assert.equal(current.status, 'completed', 'A later attempt is still running');
  assert.equal(current.conclusion, 'success', 'A later attempt invalidated readiness');
}

export function checkTitle(parent: ParentCheck): string {
  return `Release check ${parent.repository}/${parent.runId} ${parent.sha}`;
}

function assertRequiredJobsSucceeded(receipt: Receipt, jobs: CheckJob[]) {
  assert.ok(Array.isArray(receipt.requiredJobs) && receipt.requiredJobs.length > 0);
  assert.equal(new Set(receipt.requiredJobs).size, receipt.requiredJobs.length);
  const latest = new Map<string, CheckJob>();
  for (const job of jobs) {
    if (job.id > (latest.get(job.name)?.id ?? 0)) latest.set(job.name, job);
  }
  for (const name of receipt.requiredJobs) {
    assert.equal(
      latest.get(name)?.conclusion,
      'success',
      'A mandatory closed check is missing or unsuccessful',
    );
  }
}

export function validatePrivateCheck(
  parent: ParentCheck,
  run: CheckRun,
  workflowId: number,
  receipt: Receipt,
  jobs: CheckJob[],
): PrivateEvidence {
  assert.equal(run.event, 'workflow_dispatch');
  assert.equal(run.workflow_id, workflowId);
  assert.equal(run.display_title, checkTitle(parent));
  assert.equal(run.status, 'completed');
  assert.equal(run.conclusion, 'success');
  assert.equal(receipt.schema, 1);
  assert.equal(receipt.repository, parent.repository);
  assert.equal(receipt.parentRunId, parent.runId);
  assert.equal(receipt.sha, parent.sha);
  assert.equal(receipt.testSha, run.head_sha);
  assert.match(receipt.testSha, /^[0-9a-f]{40}$/);
  assertRequiredJobsSucceeded(receipt, jobs);
  return {
    runId: run.id,
    attempt: run.run_attempt,
    workflowId,
    testSha: run.head_sha,
    requiredJobCount: receipt.requiredJobs.length,
  };
}

export async function computeRemoteTestTreeHash(
  api: Api,
  sha: string,
): Promise<string | undefined> {
  try {
    const file = (await api(`contents/test-inputs.json?ref=${encodeURIComponent(sha)}`)) as {
      content?: string;
      encoding?: string;
    };
    if (typeof file?.content !== 'string' || file.encoding !== 'base64') return undefined;
    const manifest = JSON.parse(Buffer.from(file.content, 'base64').toString('utf8')) as {
      prefixes?: unknown;
      files?: unknown;
    };
    if (
      !Array.isArray(manifest.prefixes) ||
      !Array.isArray(manifest.files) ||
      !manifest.prefixes.every((item): item is string => typeof item === 'string') ||
      !manifest.files.every((item): item is string => typeof item === 'string')
    ) {
      return undefined;
    }
    const prefixes: string[] = manifest.prefixes;
    const fileSet = new Set<string>(manifest.files);
    const tree = (await api(`git/trees/${encodeURIComponent(sha)}?recursive=1`)) as {
      tree?: Array<{ path?: string; mode?: string; type?: string; sha?: string }>;
      truncated?: boolean;
    };
    if (!Array.isArray(tree?.tree) || tree.truncated) return undefined;
    const included = tree.tree
      .filter(
        (entry): entry is { path: string; mode: string; type: 'blob'; sha: string } =>
          entry.type === 'blob' &&
          typeof entry.path === 'string' &&
          typeof entry.mode === 'string' &&
          typeof entry.sha === 'string' &&
          (fileSet.has(entry.path) || prefixes.some((prefix) => entry.path!.startsWith(prefix))),
      )
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    if (included.length === 0) return undefined;
    const hash = createHash('sha256');
    hash.update('ftpeach-test-inputs-v1\n');
    for (const entry of included) {
      hash.update(`${entry.mode} ${entry.sha} ${entry.path}\n`);
    }
    return hash.digest('hex');
  } catch {
    return undefined;
  }
}

export function validateReusablePrivateCheck(
  parent: ParentCheck,
  run: CheckRun,
  workflowId: number,
  receipt: Receipt,
  jobs: CheckJob[],
  expectedAppTreeHash: string,
  expectedTestSha: string,
  expectedTestTreeHash?: string,
): PrivateEvidence {
  assert.match(expectedAppTreeHash, /^[0-9a-f]{64}$/);
  assert.match(expectedTestSha, /^[0-9a-f]{40}$/);
  assert.equal(run.event, 'workflow_dispatch');
  assert.equal(run.workflow_id, workflowId);
  assert.equal(run.status, 'completed');
  assert.equal(run.conclusion, 'success');
  assert.equal(receipt.schema, 1);
  assert.equal(receipt.repository, parent.repository);
  assert.match(receipt.parentRunId, /^[1-9][0-9]*$/);
  assert.match(receipt.sha, /^[0-9a-f]{40}$/);
  assert.equal(
    run.display_title,
    checkTitle({ repository: receipt.repository, runId: receipt.parentRunId, sha: receipt.sha }),
  );
  assert.equal(receipt.testSha, run.head_sha);
  assert.match(receipt.testSha, /^[0-9a-f]{40}$/);
  if (expectedTestTreeHash && receipt.testTreeHash) {
    assert.match(expectedTestTreeHash, /^[0-9a-f]{64}$/);
    assert.equal(receipt.testTreeHash, expectedTestTreeHash);
  } else {
    assert.equal(run.head_sha, expectedTestSha);
  }
  assert.equal(receipt.appTreeHash, expectedAppTreeHash);
  assertRequiredJobsSucceeded(receipt, jobs);
  return {
    runId: run.id,
    attempt: run.run_attempt,
    workflowId,
    testSha: run.head_sha,
    requiredJobCount: receipt.requiredJobs.length,
    appTreeHash: expectedAppTreeHash,
    ...(expectedTestTreeHash && receipt.testTreeHash ? { testTreeHash: expectedTestTreeHash } : {}),
    reused: true,
  };
}

async function listCheckJobs(api: Api, runId: number): Promise<CheckJob[]> {
  const jobs: CheckJob[] = [];
  for (let page = 1; ; page++) {
    const response = (await api(
      `actions/runs/${runId}/jobs?filter=all&per_page=50&page=${page}`,
    )) as { jobs: CheckJob[] };
    jobs.push(...response.jobs);
    if (response.jobs.length < 50) break;
  }
  return jobs;
}

export async function findReusablePrivateCheck(
  api: Api,
  parent: ParentCheck,
  workflowId: number,
  workflow: string,
  ref: string,
  appTreeHash: string,
  loadReceipt: ReceiptLoader,
): Promise<{ run: CheckRun; evidence: PrivateEvidence } | undefined> {
  assert.match(appTreeHash, /^[0-9a-f]{64}$/);
  const commit = (await api(`commits/${encodeURIComponent(ref)}`)) as { sha: string };
  assert.match(commit.sha, /^[0-9a-f]{40}$/);
  const expectedTestTreeHash = await computeRemoteTestTreeHash(api, commit.sha);
  const response = (await api(
    `actions/workflows/${workflow}/runs?event=workflow_dispatch&branch=${encodeURIComponent(ref)}&status=completed&per_page=30`,
  )) as { workflow_runs: CheckRun[] };
  const titlePrefix = `Release check ${parent.repository}/`;
  const candidates = response.workflow_runs
    .filter(
      (run) =>
        run.head_branch === ref &&
        (expectedTestTreeHash !== undefined || run.head_sha === commit.sha) &&
        run.status === 'completed' &&
        run.conclusion === 'success' &&
        run.display_title.startsWith(titlePrefix),
    )
    .sort((a, b) => b.id - a.id)
    .slice(0, 15);
  for (const run of candidates) {
    const receipt = await loadReceipt(run);
    if (!receipt || receipt.appTreeHash !== appTreeHash) continue;
    try {
      const jobs = await listCheckJobs(api, run.id);
      const current = (await api(`actions/runs/${run.id}`)) as CheckRun;
      assert.equal(current.run_attempt, run.run_attempt);
      assertCurrentSuccess(current, run);
      const evidence = validateReusablePrivateCheck(
        parent,
        run,
        workflowId,
        receipt,
        jobs,
        appTreeHash,
        commit.sha,
        expectedTestTreeHash,
      );
      return { run, evidence };
    } catch {
      continue;
    }
  }
  return undefined;
}

function isCompletedFailure(run: CheckRun): boolean {
  return run.status === 'completed' && run.conclusion !== 'success';
}

async function findParentRuns(
  api: Api,
  parent: ParentCheck,
  workflow: string,
): Promise<CheckRun[]> {
  const matches: CheckRun[] = [];
  for (let page = 1; ; page++) {
    const response = (await api(
      `actions/workflows/${workflow}/runs?event=workflow_dispatch&per_page=100&page=${page}`,
    )) as { workflow_runs: CheckRun[] };
    matches.push(
      ...response.workflow_runs.filter((run) => run.display_title === checkTitle(parent)),
    );
    if (response.workflow_runs.length < 100) break;
    assert.ok(page < 10, 'Too many closed runs to establish an unambiguous parent link');
  }
  matches.sort((a, b) => a.id - b.id);
  const seenShas = new Set<string>();
  for (let i = 0; i < matches.length; i++) {
    const current = matches[i]!;
    assert.ok(!seenShas.has(current.head_sha), 'Multiple closed runs claim the same parent');
    seenShas.add(current.head_sha);
    if (i < matches.length - 1) {
      assert.ok(isCompletedFailure(current), 'Multiple closed runs claim the same parent');
    }
  }
  return matches;
}

export async function findExistingParentRun(
  api: Api,
  parent: ParentCheck,
  workflow: string,
): Promise<CheckRun | undefined> {
  return (await findParentRuns(api, parent, workflow)).at(-1);
}

// GitHub returns workflow_run_id from POST /dispatches before GET /actions/runs/{id} propagates.
async function waitForDispatchedRun(
  api: Api,
  runId: number,
  options: { sleep?: (_ms: number) => Promise<void>; pollDelaysMs?: readonly number[] } = {},
): Promise<CheckRun> {
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const delays = options.pollDelaysMs ?? DEFAULT_DISPATCH_POLL_DELAYS_MS;
  for (let attempt = 0; ; attempt++) {
    try {
      return (await api(`actions/runs/${runId}`)) as CheckRun;
    } catch (error) {
      if (!(error instanceof ApiHttpError) || error.status !== 404 || attempt >= delays.length) {
        throw error;
      }
      await sleep(delays[attempt]!);
    }
  }
}

export async function findOrDispatch(
  api: Api,
  parent: ParentCheck,
  workflow: string,
  ref: string,
  options: { sleep?: (_ms: number) => Promise<void>; pollDelaysMs?: readonly number[] } = {},
): Promise<CheckRun> {
  const existingRuns = await findParentRuns(api, parent, workflow);
  const latest = existingRuns.at(-1);
  if (latest && !isCompletedFailure(latest)) return latest;
  const commit = (await api(`commits/${encodeURIComponent(ref)}`)) as { sha: string };
  assert.match(commit.sha, /^[0-9a-f]{40}$/);
  // Re-dispatch only when the closed test ref moved past every failed run for this parent.
  if (latest && existingRuns.some((candidate) => candidate.head_sha === commit.sha)) {
    return latest;
  }
  const dispatched = (await api(`actions/workflows/${workflow}/dispatches`, {
    ref,
    inputs: { commit: parent.sha, 'public-repo': parent.repository, 'parent-run-id': parent.runId },
  })) as { workflow_run_id: number };
  assert.ok(
    Number.isSafeInteger(dispatched.workflow_run_id),
    'Dispatch did not return an exact run ID; do not dispatch again blindly',
  );
  const run = await waitForDispatchedRun(api, dispatched.workflow_run_id, options);
  assert.equal(run.head_sha, commit.sha, 'Closed workflow changed during dispatch');
  return run;
}

async function downloadReceipt(
  repository: string,
  run: CheckRun,
  token: string,
): Promise<Receipt | undefined> {
  const directory = await mkdtemp(path.join(tmpdir(), 'release-check-'));
  try {
    execFileSync(
      'gh',
      [
        'run',
        'download',
        String(run.id),
        '--repo',
        repository,
        '--name',
        `release-check-${run.run_attempt}`,
        '--dir',
        directory,
      ],
      {
        env: { ...process.env, GH_TOKEN: token },
        stdio: 'pipe',
        timeout: 60_000,
      },
    );
    return JSON.parse(
      await readFile(path.join(directory, 'release-check.json'), 'utf8'),
    ) as Receipt;
  } catch {
    return undefined;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function runPrivateCheck(
  options: { parent?: ParentCheck; expected?: PrivateEvidence } = {},
) {
  if (options.expected) {
    for (const value of [
      options.expected.runId,
      options.expected.attempt,
      options.expected.workflowId,
    ]) {
      assert.ok(Number.isSafeInteger(value) && value > 0, 'Invalid closed-check identity');
    }
  }
  assert.ok(process.env.PRIVATE_CHECK_TOKEN, 'PRIVATE_CHECK_TOKEN is required');
  const config = JSON.parse(process.env.PRIVATE_CHECK_CONFIG ?? '{}') as {
    repository: string;
    workflow: string;
    ref: string;
  };
  assert.match(config.repository ?? '', /^[\w.-]+\/[\w.-]+$/);
  assert.match(config.workflow ?? '', /^[\w.-]+\.ya?ml$/);
  assert.ok(config.ref);
  const parent = options.parent ?? {
    repository: process.env.GITHUB_REPOSITORY!,
    runId: process.env.GITHUB_RUN_ID!,
    sha: process.env.GITHUB_SHA!,
  };
  assert.match(parent.sha, /^[0-9a-f]{40}$/);
  assert.match(parent.runId, /^[1-9][0-9]*$/);
  const api: Api = async (route, body) => {
    const response = await fetch(`https://api.github.com/repos/${config.repository}/${route}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        Authorization: `Bearer ${process.env.PRIVATE_CHECK_TOKEN}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2026-03-10',
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new ApiHttpError(response.status);
    return response.json();
  };
  const workflow = (await api(`actions/workflows/${config.workflow}`)) as { id: number };
  const token = process.env.PRIVATE_CHECK_TOKEN;

  if (!options.expected) {
    const existing = await findExistingParentRun(api, parent, config.workflow);
    if (!existing) {
      const appTreeHash = computeAppTreeHash({ ref: 'HEAD' });
      const reusable = await findReusablePrivateCheck(
        api,
        parent,
        workflow.id,
        config.workflow,
        config.ref,
        appTreeHash,
        (candidate) => downloadReceipt(config.repository, candidate, token),
      );
      if (reusable) {
        await writeFile('private-check.json', JSON.stringify(reusable.evidence, null, 2));
        await appendFile(
          process.env.GITHUB_STEP_SUMMARY!,
          `Closed checks reused via matching appTreeHash (${appTreeHash.slice(0, 12)}): run ${reusable.run.id}, attempt ${reusable.run.run_attempt}, tests ${reusable.run.head_sha}.\n`,
        );
        return reusable.evidence;
      }
    }
  }

  let run = options.expected
    ? ((await api(`actions/runs/${options.expected.runId}`)) as CheckRun)
    : await findOrDispatch(api, parent, config.workflow, config.ref);
  assert.equal(run.head_branch, config.ref, 'Closed check did not run on the trusted ref');
  const latestAttempt = run.run_attempt;
  if (options.expected) {
    const current = run;
    run = (await api(`actions/runs/${run.id}/attempts/${options.expected.attempt}`)) as CheckRun;
    assert.equal(run.run_attempt, options.expected.attempt);
    assert.equal(run.status, 'completed');
    assertCurrentSuccess(current, run);
  }
  const deadline = Date.now() + 5 * 60 * 60 * 1000;
  while (run.status !== 'completed') {
    assert.ok(Date.now() < deadline, 'Closed check timed out; rerun this waiting job to reconnect');
    await new Promise((resolve) => setTimeout(resolve, 30_000));
    run = (await api(`actions/runs/${run.id}`)) as CheckRun;
  }
  assert.equal(
    run.conclusion,
    'success',
    'Closed check failed; rerun only its failed jobs (or update the closed test ref), then rerun this waiting job',
  );
  const receipt = await downloadReceipt(config.repository, run, token);
  assert.ok(receipt, 'The exact closed-check receipt is missing, expired or unreadable');
  const jobs = await listCheckJobs(api, run.id);
  const current = (await api(`actions/runs/${run.id}`)) as CheckRun;
  assert.equal(
    current.run_attempt,
    options.expected ? latestAttempt : run.run_attempt,
    'Closed check was retried during verification',
  );
  assertCurrentSuccess(current, run);
  const evidence = validatePrivateCheck(parent, run, workflow.id, receipt, jobs);
  if (options.expected) {
    assert.deepEqual(evidence, options.expected);
    return evidence;
  }
  await writeFile('private-check.json', JSON.stringify(evidence, null, 2));
  await appendFile(
    process.env.GITHUB_STEP_SUMMARY!,
    `Closed checks passed: run ${run.id}, attempt ${run.run_attempt}, tests ${run.head_sha}.\n`,
  );
  return evidence;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Private API errors and child logs must not reach the public log.
  try {
    await runPrivateCheck();
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Closed check failed');
    process.exitCode = 1;
  }
}
