import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ApiHttpError,
  checkTitle,
  computeRemoteTestTreeHash,
  assertCurrentSuccess,
  findOrDispatch,
  findReusablePrivateCheck,
  validatePrivateCheck,
  validateReusablePrivateCheck,
  type Api,
  type CheckRun,
  type Receipt,
} from '../../../scripts/release/private-check.ts';

const parent = { repository: 'owner/app', runId: '123', sha: 'a'.repeat(40) };
const run: CheckRun = {
  id: 456,
  run_attempt: 2,
  workflow_id: 7,
  head_sha: 'b'.repeat(40),
  head_branch: 'main',
  event: 'workflow_dispatch',
  display_title: checkTitle(parent),
  status: 'completed',
  conclusion: 'success',
};
const receipt: Receipt = {
  schema: 1,
  repository: parent.repository,
  parentRunId: parent.runId,
  sha: parent.sha,
  testSha: run.head_sha,
  requiredJobs: ['suite', 'report'],
};
const jobs = [
  { id: 1, name: 'suite', conclusion: 'failure' },
  { id: 2, name: 'suite', conclusion: 'success' },
  { id: 3, name: 'report', conclusion: 'success' },
];

test('a successful later attempt preserves selected evidence; failures or in-progress retries block it', () => {
  assertCurrentSuccess({ ...run, run_attempt: 3 }, run);
  for (const patch of [
    { run_attempt: 1 },
    { head_sha: 'd'.repeat(40) },
    { status: 'in_progress' },
    { conclusion: 'failure' },
    { conclusion: 'cancelled' },
  ]) {
    assert.throws(() => assertCurrentSuccess({ ...run, ...patch }, run));
  }
});

test('a failed-job retry retains earlier successful results and binds exact identities', () => {
  assert.deepEqual(validatePrivateCheck(parent, run, 7, receipt, jobs), {
    runId: 456,
    attempt: 2,
    workflowId: 7,
    testSha: run.head_sha,
    requiredJobCount: 2,
  });
});
test('a green report cannot replace missing or failed mandatory jobs', () => {
  for (const conclusion of ['failure', 'skipped', 'cancelled', null]) {
    assert.throws(() =>
      validatePrivateCheck(parent, run, 7, receipt, [
        { id: 4, name: 'suite', conclusion },
        jobs[2]!,
      ]),
    );
  }
  assert.throws(() => validatePrivateCheck(parent, run, 7, receipt, [jobs[2]!]));
  assert.throws(() => validatePrivateCheck(parent, run, 7, { ...receipt, requiredJobs: [] }, jobs));
});
test('substituted parent, workflow, commit, tests or unsuccessful run is rejected', () => {
  for (const patch of [
    { workflow_id: 8 },
    { event: 'push' },
    { display_title: 'another parent' },
    { head_sha: 'c'.repeat(40) },
    { status: 'in_progress' },
    { conclusion: 'failure' },
  ]) {
    assert.throws(() => validatePrivateCheck(parent, { ...run, ...patch }, 7, receipt, jobs));
  }
  for (const patch of [
    { sha: 'c'.repeat(40) },
    { parentRunId: '999' },
    { repository: 'another/app' },
  ]) {
    assert.throws(() => validatePrivateCheck(parent, run, 7, { ...receipt, ...patch }, jobs));
  }
});
test('reconnecting after a public retry never dispatches the same private suite twice', async () => {
  const api: Api = async (_route, body) => {
    assert.equal(body, undefined);
    return { workflow_runs: [run] };
  };
  assert.equal((await findOrDispatch(api, parent, 'checks.yml', 'main')).id, run.id);
});
test('first dispatch pins private source and uses the exact returned child ID', async () => {
  const calls: string[] = [];
  const api: Api = async (route, body) => {
    calls.push(route);
    if (route.includes('/runs?')) return { workflow_runs: [] };
    if (route.startsWith('commits/')) return { sha: run.head_sha };
    if (route.endsWith('/dispatches')) {
      assert.deepEqual(body, {
        ref: 'main',
        inputs: { commit: parent.sha, 'public-repo': parent.repository, 'parent-run-id': '123' },
      });
      return { workflow_run_id: 456 };
    }
    assert.equal(route, 'actions/runs/456');
    return run;
  };
  assert.equal((await findOrDispatch(api, parent, 'checks.yml', 'main')).head_sha, run.head_sha);
  assert.equal(calls.length, 4);
});
test('first dispatch waits for a newly created run when GET returns 404 before propagation', async () => {
  let dispatches = 0;
  let runGets = 0;
  const delays: number[] = [];
  const api: Api = async (route) => {
    if (route.includes('/runs?')) return { workflow_runs: [] };
    if (route.startsWith('commits/')) return { sha: run.head_sha };
    if (route.endsWith('/dispatches')) {
      dispatches++;
      return { workflow_run_id: 456 };
    }
    assert.equal(route, 'actions/runs/456');
    runGets++;
    if (runGets <= 2) throw new ApiHttpError(404);
    return run;
  };
  const found = await findOrDispatch(api, parent, 'checks.yml', 'main', {
    pollDelaysMs: [100, 200, 300],
    sleep: async (ms) => {
      delays.push(ms);
    },
  });
  assert.equal(found.id, 456);
  assert.equal(dispatches, 1);
  assert.equal(runGets, 3);
  assert.deepEqual(delays, [100, 200]);
});
test('persistent 404 or non-404 errors after dispatch fail without re-dispatching', async () => {
  const sleptPersistent: number[] = [];
  const always404: Api = async (route) => {
    if (route.includes('/runs?')) return { workflow_runs: [] };
    if (route.startsWith('commits/')) return { sha: run.head_sha };
    if (route.endsWith('/dispatches')) return { workflow_run_id: 456 };
    throw new ApiHttpError(404);
  };
  await assert.rejects(
    findOrDispatch(always404, parent, 'checks.yml', 'main', {
      pollDelaysMs: [100, 200],
      sleep: async (ms) => {
        sleptPersistent.push(ms);
      },
    }),
    (error: unknown) => error instanceof ApiHttpError && error.status === 404,
  );
  assert.deepEqual(sleptPersistent, [100, 200]);

  const slept403: number[] = [];
  const denied: Api = async (route) => {
    if (route.includes('/runs?')) return { workflow_runs: [] };
    if (route.startsWith('commits/')) return { sha: run.head_sha };
    if (route.endsWith('/dispatches')) return { workflow_run_id: 456 };
    throw new ApiHttpError(403);
  };
  await assert.rejects(
    findOrDispatch(denied, parent, 'checks.yml', 'main', {
      pollDelaysMs: [100, 200],
      sleep: async (ms) => {
        slept403.push(ms);
      },
    }),
    (error: unknown) => error instanceof ApiHttpError && error.status === 403,
  );
  assert.deepEqual(slept403, []);
});
test('ambiguous duplicate children and a ref moving during dispatch fail closed', async () => {
  await assert.rejects(
    findOrDispatch(async () => ({ workflow_runs: [run, run] }), parent, 'checks.yml', 'main'),
  );
  const api: Api = async (route) =>
    route.includes('/runs?')
      ? { workflow_runs: [] }
      : route.startsWith('commits/')
        ? { sha: 'c'.repeat(40) }
        : route.endsWith('/dispatches')
          ? { workflow_run_id: 456 }
          : run;
  await assert.rejects(findOrDispatch(api, parent, 'checks.yml', 'main'));
});

test('reusable receipt matches unchanged appTreeHash and current testSha across a new public commit', async () => {
  const appTreeHash = 'e'.repeat(64);
  const newParent = { repository: 'owner/app', runId: '999', sha: 'f'.repeat(40) };
  const olderRun: CheckRun = { ...run, id: 450, display_title: checkTitle(parent) };
  const olderReceipt: Receipt = { ...receipt, appTreeHash };
  const staleTestRun: CheckRun = { ...olderRun, id: 451, head_sha: 'c'.repeat(40) };

  const api: Api = async (route) => {
    if (route === 'commits/main') return { sha: run.head_sha };
    if (route.includes('/runs?')) return { workflow_runs: [staleTestRun, olderRun] };
    if (route === 'actions/runs/450/jobs?filter=all&per_page=50&page=1') return { jobs };
    if (route === 'actions/runs/450') return olderRun;
    throw new Error(`Unexpected route: ${route}`);
  };

  const reused = await findReusablePrivateCheck(
    api,
    newParent,
    7,
    'checks.yml',
    'main',
    appTreeHash,
    async (candidate) => (candidate.id === 450 ? olderReceipt : undefined),
  );
  assert.deepEqual(reused?.evidence, {
    runId: 450,
    attempt: 2,
    workflowId: 7,
    testSha: run.head_sha,
    requiredJobCount: 2,
    appTreeHash,
    reused: true,
  });

  // Changing appTreeHash or advancing private main prevents reuse.
  const changedApp = await findReusablePrivateCheck(
    api,
    newParent,
    7,
    'checks.yml',
    'main',
    '1'.repeat(64),
    async () => olderReceipt,
  );
  assert.equal(changedApp, undefined);

  assert.throws(() =>
    validateReusablePrivateCheck(newParent, olderRun, 7, receipt, jobs, appTreeHash, run.head_sha),
  );
  assert.throws(() =>
    validateReusablePrivateCheck(
      newParent,
      olderRun,
      7,
      olderReceipt,
      [{ id: 5, name: 'suite', conclusion: 'failure' }, jobs[2]!],
      appTreeHash,
      run.head_sha,
    ),
  );
});

test('reusable receipt survives non-test commits in the closed repo when testTreeHash matches', async () => {
  const appTreeHash = 'e'.repeat(64);
  const newMainSha = '9'.repeat(40);
  const newParent = { repository: 'owner/app', runId: '999', sha: 'f'.repeat(40) };
  const manifestContent = Buffer.from(
    JSON.stringify({ prefixes: ['e2e/'], files: ['package.json', 'test-inputs.json'] }),
  ).toString('base64');
  const treeBlobs = [
    { path: 'e2e/app.e2e.ts', mode: '100644', type: 'blob', sha: '1'.repeat(40) },
    { path: 'package.json', mode: '100644', type: 'blob', sha: '2'.repeat(40) },
    { path: 'docs/notes.md', mode: '100644', type: 'blob', sha: '3'.repeat(40) },
  ];

  const makeApi =
    (truncated = false): Api =>
    async (route) => {
      if (route === 'commits/main') return { sha: newMainSha };
      if (route === `contents/test-inputs.json?ref=${newMainSha}`) {
        return { content: manifestContent, encoding: 'base64' };
      }
      if (route === `git/trees/${newMainSha}?recursive=1`) {
        return { tree: treeBlobs, truncated };
      }
      if (route.includes('/runs?')) return { workflow_runs: [{ ...run, id: 450 }] };
      if (route === 'actions/runs/450/jobs?filter=all&per_page=50&page=1') return { jobs };
      if (route === 'actions/runs/450') return { ...run, id: 450 };
      throw new Error(`Unexpected route: ${route}`);
    };

  const expectedTestTreeHash = await computeRemoteTestTreeHash(makeApi(), newMainSha);
  assert.match(expectedTestTreeHash ?? '', /^[0-9a-f]{64}$/);
  const matchingReceipt: Receipt = {
    ...receipt,
    appTreeHash,
    testTreeHash: expectedTestTreeHash!,
  };

  // Private main moved to newMainSha via docs-only commit; receipt from older head_sha is reused.
  const reused = await findReusablePrivateCheck(
    makeApi(),
    newParent,
    7,
    'checks.yml',
    'main',
    appTreeHash,
    async () => matchingReceipt,
  );
  assert.equal(reused?.evidence.reused, true);
  assert.equal(reused?.evidence.testTreeHash, expectedTestTreeHash);
  assert.equal(reused?.evidence.testSha, run.head_sha);

  // Truncated Git tree fails closed back to exact head_sha matching (refusing older head_sha).
  const truncatedResult = await findReusablePrivateCheck(
    makeApi(true),
    newParent,
    7,
    'checks.yml',
    'main',
    appTreeHash,
    async () => matchingReceipt,
  );
  assert.equal(truncatedResult, undefined);

  // Mismatched testTreeHash refuses reuse.
  assert.throws(() =>
    validateReusablePrivateCheck(
      newParent,
      run,
      7,
      { ...matchingReceipt, testTreeHash: '0'.repeat(64) },
      jobs,
      appTreeHash,
      newMainSha,
      expectedTestTreeHash,
    ),
  );
});

test('failed closed check dispatches once when private ref advances, then reconnects to the newer run', async () => {
  const oldSha = '1'.repeat(40);
  const newSha = '2'.repeat(40);
  const failedRun: CheckRun = {
    ...run,
    id: 450,
    head_sha: oldSha,
    status: 'completed',
    conclusion: 'failure',
  };
  const freshRun: CheckRun = {
    ...run,
    id: 457,
    head_sha: newSha,
    status: 'in_progress',
    conclusion: null,
  };

  let dispatches = 0;
  const advanceApi: Api = async (route, body) => {
    if (route.includes('/runs?')) return { workflow_runs: [failedRun] };
    if (route === 'commits/main') return { sha: newSha };
    if (route.endsWith('/dispatches')) {
      dispatches++;
      assert.deepEqual(body, {
        ref: 'main',
        inputs: { commit: parent.sha, 'public-repo': parent.repository, 'parent-run-id': '123' },
      });
      return { workflow_run_id: freshRun.id };
    }
    assert.equal(route, `actions/runs/${freshRun.id}`);
    return freshRun;
  };
  assert.equal((await findOrDispatch(advanceApi, parent, 'checks.yml', 'main')).id, freshRun.id);
  assert.equal(dispatches, 1);

  // Reconnecting after the fresh dispatch returns the newer run regardless of API order.
  const reconnectApi: Api = async (_route, body) => {
    assert.equal(body, undefined);
    return { workflow_runs: [freshRun, failedRun] };
  };
  assert.equal((await findOrDispatch(reconnectApi, parent, 'checks.yml', 'main')).id, freshRun.id);
});

test('failed closed check never re-dispatches an already-tried ref, active run, or ambiguous history', async () => {
  const oldSha = '1'.repeat(40);
  const secondSha = '2'.repeat(40);
  const failedOld: CheckRun = {
    ...run,
    id: 450,
    head_sha: oldSha,
    status: 'completed',
    conclusion: 'failure',
  };
  const failedSecond: CheckRun = {
    ...run,
    id: 451,
    head_sha: secondSha,
    status: 'completed',
    conclusion: 'cancelled',
  };

  // Unchanged ref or revert back to an earlier failed ref returns the latest failed run without dispatching.
  for (const currentSha of [secondSha, oldSha]) {
    const api: Api = async (route, body) => {
      assert.equal(body, undefined);
      if (route.includes('/runs?')) return { workflow_runs: [failedSecond, failedOld] };
      if (route === 'commits/main') return { sha: currentSha };
      throw new Error(`Unexpected route: ${route}`);
    };
    assert.equal((await findOrDispatch(api, parent, 'checks.yml', 'main')).id, failedSecond.id);
  }

  // An in-progress run is awaited even if private main moves ahead.
  const activeRun: CheckRun = { ...failedOld, status: 'in_progress', conclusion: null };
  const activeApi: Api = async (route, body) => {
    assert.equal(body, undefined);
    assert.ok(route.includes('/runs?'));
    return { workflow_runs: [activeRun] };
  };
  assert.equal((await findOrDispatch(activeApi, parent, 'checks.yml', 'main')).id, activeRun.id);

  // Duplicate head_sha or an earlier non-failed run still fails closed.
  const duplicateSha: CheckRun = { ...failedOld, id: 452, conclusion: 'success' };
  const earlierSuccess: CheckRun = { ...failedOld, conclusion: 'success' };
  const earlierActive: CheckRun = { ...failedOld, status: 'in_progress', conclusion: null };
  for (const workflow_runs of [
    [failedOld, duplicateSha],
    [earlierSuccess, failedSecond],
    [earlierActive, failedSecond],
  ]) {
    await assert.rejects(
      findOrDispatch(async () => ({ workflow_runs }), parent, 'checks.yml', 'main'),
      /Multiple closed runs claim the same parent/,
    );
  }
});
