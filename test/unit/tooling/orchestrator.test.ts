import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { candidateNames, sha256, type Candidate } from '../../../scripts/release/candidate.ts';
import {
  assertDisposableVm,
  HyperVAdapter,
  runAcceptance,
  type AcceptanceAdapter,
  type ScenarioResult,
  type VmMetadata,
} from '../../../scripts/release/acceptance/orchestrator.ts';

test('workflow guest mode refuses a missing disposable marker', async (t) => {
  const previous = process.env.FTPEACH_DISPOSABLE_VM;
  delete process.env.FTPEACH_DISPOSABLE_VM;
  t.after(() => {
    if (previous === undefined) delete process.env.FTPEACH_DISPOSABLE_VM;
    else process.env.FTPEACH_DISPOSABLE_VM = previous;
  });
  const metadata = await new HyperVAdapter(undefined, undefined, true).metadata();
  assert.throws(() => assertDisposableVm(metadata), /disposable VM/);
});

test(
  'guest PowerShell preserves a scalar manifest hash argument',
  { skip: process.platform !== 'win32' },
  () => {
    const source = path
      .resolve(import.meta.dirname, '../../../scripts/release/acceptance/run-vm.ps1')
      .replaceAll("'", "''");
    const output = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `
    $tokens=$null; $errors=$null
    $ast=[System.Management.Automation.Language.Parser]::ParseFile('${source}', [ref]$tokens, [ref]$errors)
    if ($errors) { throw 'Invalid PowerShell' }
    $function=$ast.Find({param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Invoke-InVM'}, $true)
    Invoke-Expression $function.Extent.Text
    $Guest=$true
    Invoke-InVM {param($value) $value} -ArgumentList '${'a'.repeat(64)}'
  `,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(output.trim(), 'a'.repeat(64));
  },
);

test(
  'acceptance PowerShell scripts silence disk stdout and avoid Settings UIA clicks',
  { skip: process.platform !== 'win32' },
  () => {
    const dir = path
      .resolve(import.meta.dirname, '../../../scripts/release/acceptance')
      .replaceAll("'", "''");
    const output = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `
    function Parse-Script([string]$file) {
      $tokens=$null; $errors=$null
      $ast=[System.Management.Automation.Language.Parser]::ParseFile($file, [ref]$tokens, [ref]$errors)
      if ($errors) { throw "Invalid PowerShell in $file" }
      return $ast
    }
    $runVm = Parse-Script '${dir}\\run-vm.ps1'
    $childPipes = $runVm.FindAll({
      param($n)
      $n -is [System.Management.Automation.Language.PipelineAst] -and
        $n.PipelineElements[0] -is [System.Management.Automation.Language.CommandAst] -and
        $n.PipelineElements[0].GetCommandName() -eq 'powershell.exe' -and
        $n.Extent.Text -match 'Scenario-vm\\.ps1'
    }, $true)
    if ($childPipes.Count -ne 1 -or $childPipes[0].PipelineElements[-1].GetCommandName() -ne 'Out-Null') {
      throw 'run-vm.ps1 must pipe guest scenario stdout to Out-Null'
    }
    foreach ($name in @('portable-vm.ps1', 'shell-vm.ps1')) {
      $ast = Parse-Script "${dir}\\$name"
      foreach ($cmd in @('Initialize-Disk', 'Dismount-DiskImage')) {
        $pipes = $ast.FindAll({
          param($n)
          $n -is [System.Management.Automation.Language.PipelineAst] -and
            ($n.PipelineElements | Where-Object { $_ -is [System.Management.Automation.Language.CommandAst] -and $_.GetCommandName() -eq $cmd })
        }, $true)
        if ($pipes.Count -eq 0) { throw "Expected $cmd in $name" }
        foreach ($p in $pipes) {
          if ($p.PipelineElements[-1].GetCommandName() -ne 'Out-Null') {
            throw "$cmd in $name must pipe to Out-Null"
          }
        }
      }
    }
    $notifAst = Parse-Script '${dir}\\notification-vm.ps1'
    if ($notifAst.Extent.Text -match 'ms-settings:notifications|Set-NotificationToggle') {
      throw 'notification-vm.ps1 must manage policy via registry without Settings UIA clicks'
    }
    'ok'
  `,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(output.trim(), 'ok');
  },
);

test(
  'notification diagnostics retain every line of a failing native command',
  { skip: process.platform !== 'win32' },
  () => {
    const source = path
      .resolve(import.meta.dirname, '../../../scripts/release/acceptance/notification-vm.ps1')
      .replaceAll("'", "''");
    const output = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `
    $ErrorActionPreference = 'Stop'
    $ast = [System.Management.Automation.Language.Parser]::ParseFile('${source}', [ref]$null, [ref]$null)
    $function = $ast.Find({param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Invoke-Native'}, $true)
    Invoke-Expression $function.Extent.Text
    $native = (Get-Command powershell.exe).Source
    try {
      Invoke-Native @('-NoProfile', '-Command', "[Console]::Error.WriteLine('first failure'); [Console]::Error.WriteLine('UIA details'); exit 7")
      throw 'Expected a native failure'
    } catch {
      if (-not $_.Exception.Message.Contains('failed (7)') -or
          $_.Exception.Message -notmatch 'first failure' -or
          $_.Exception.Message -notmatch 'UIA details') { throw }
    }
    'ok'
  `,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(output.trim(), 'ok');
  },
);

test(
  'notification lookup includes unnamed shell hosts and excludes unrelated windows',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const source = path
      .resolve(import.meta.dirname, '../../../scripts/release/acceptance/native.cs')
      .replaceAll("'", "''");
    const directory = await mkdtemp(path.join(tmpdir(), 'ftpeach-notification-uia-'));
    const exe = path.join(directory, 'native.exe');
    t.after(async () => {
      await rm(exe, { force: true });
      await rmdir(directory);
    });
    const output = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `
    $ErrorActionPreference = 'Stop'
    $framework = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319'
    $exe = '${exe.replaceAll("'", "''")}'
    & "$framework\\csc.exe" /nologo /target:exe /platform:x64 "/out:$exe" \`
      "/r:$framework\\WPF\\UIAutomationClient.dll" "/r:$framework\\WPF\\UIAutomationTypes.dll" \`
      "/r:$framework\\WPF\\WindowsBase.dll" /r:Microsoft.CSharp.dll /r:System.Core.dll \`
      /r:System.Drawing.dll /r:System.Windows.Forms.dll '${source}'
    if ($LASTEXITCODE -ne 0) { throw 'Could not compile the notification adapter' }
    $type = [Reflection.Assembly]::Load([IO.File]::ReadAllBytes($exe)).GetType('Native')
    $method = $type.GetMethod('IsNotificationCenterWindow', [Reflection.BindingFlags]'NonPublic,Static')
    if (-not $method.Invoke($null, @('Windows.UI.Composition.DesktopWindowContentBridge', '', $true))) {
      throw 'An unnamed shell window must be searched'
    }
    if (-not $method.Invoke($null, @('ControlCenterWindow', '', $false))) {
      throw 'The legacy notification center window must still be searched'
    }
    if ($method.Invoke($null, @('Notepad', 'Untitled', $false))) {
      throw 'An unrelated window must not be searched'
    }
    $matches = $type.GetMethod('MatchesToast', [Reflection.BindingFlags]'NonPublic,Static')
    if (-not $matches.Invoke($null, @('FTPeach, Transfer Complete, 3 files transferred', '3 files transferred'))) {
      throw 'The focused FTPeach notification must match'
    }
    if ($matches.Invoke($null, @('Transfer Complete, 3 files transferred', '3 files transferred'))) {
      throw 'An unidentified notification must not match'
    }
    'ok'
  `,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(output.trim(), 'ok');
  },
);

const metadata: VmMetadata = {
  vmName: 'test-vm',
  checkpoint: 'clean',
  image: 'test-image',
  disposable: true,
  webView2: 'test',
};

async function fixture(): Promise<{ directory: string; candidate: Candidate }> {
  const directory = await mkdtemp(path.join(tmpdir(), 'ftpeach-acceptance-'));
  const files: Record<string, string> = {};
  for (const name of candidateNames('1.2.3')) {
    await writeFile(path.join(directory, name), name);
    files[name] = sha256(name);
  }
  const candidate: Candidate = {
    schema: 1,
    readiness: { sha: 'a'.repeat(40), version: '1.2.3' } as Candidate['readiness'],
    build: { runId: '123', attempt: '2', workflowSha: 'b'.repeat(40), tools: {} },
    files,
  };
  await writeFile(path.join(directory, 'candidate.json'), JSON.stringify(candidate));
  return { directory, candidate };
}

function passed(): ScenarioResult {
  return {
    scenario: 'candidate-smoke',
    status: 'passed',
    startedAt: new Date().toISOString(),
    endedAt: new Date().toISOString(),
    exitCode: 0,
    logs: [],
  };
}

function adapter(run: AcceptanceAdapter['run'] = async () => passed()) {
  let stops = 0;
  return {
    adapter: {
      metadata: async () => metadata,
      run,
      stop: async () => {
        stops++;
      },
    } satisfies AcceptanceAdapter,
    stops: () => stops,
  };
}

const options = (directory: string, controller: AcceptanceAdapter) => ({
  candidateId: '123:2',
  candidateDirectory: directory,
  resultsDirectory: path.join(directory, 'results'),
  toolsSha: 'c'.repeat(40),
  adapter: controller,
});

test('candidate smoke records identity and stops the VM after success', async () => {
  const { directory } = await fixture();
  const controller = adapter();
  const { report, failed } = await runAcceptance(options(directory, controller.adapter));
  assert.equal(failed, false);
  assert.equal(controller.stops(), 1);
  const result = JSON.parse(await readFile(report, 'utf8'));
  assert.equal(result.candidateId, '123:2');
  assert.equal(result.applicationSha, 'a'.repeat(40));
  assert.match(result.manifestHash, /^[0-9a-f]{64}$/);
  assert.equal(result.results[0].status, 'passed');
});

test('changed package hash and candidate ID are rejected before VM startup', async () => {
  const { directory } = await fixture();
  const controller = adapter();
  await writeFile(path.join(directory, candidateNames('1.2.3')[0]!), 'changed');
  await assert.rejects(
    runAcceptance(options(directory, controller.adapter)),
    /Candidate file changed/,
  );
  assert.equal(controller.stops(), 0);

  const fresh = await fixture();
  await assert.rejects(
    runAcceptance({ ...options(fresh.directory, controller.adapter), candidateId: '123:3' }),
    /Candidate ID/,
  );
  assert.equal(controller.stops(), 0);
});

test('a non-disposable VM is blocked and cleaned up', async () => {
  const { directory } = await fixture();
  const controller = adapter();
  controller.adapter.metadata = async () => ({ ...metadata, disposable: false });
  const { failed } = await runAcceptance(options(directory, controller.adapter));
  assert.equal(failed, true);
  assert.equal(controller.stops(), 1);
  assert.throws(() => assertDisposableVm({ ...metadata, disposable: false }), /disposable VM/);
});

for (const [name, run] of [
  ['assertion failure', async () => ({ ...passed(), exitCode: 1 })],
  [
    'timeout',
    async () => {
      throw new Error('timed out');
    },
  ],
  [
    'forced process termination',
    async () => {
      throw new Error('killed');
    },
  ],
] as const) {
  test(`cleanup and failed result after ${name}`, async () => {
    const { directory } = await fixture();
    const controller = adapter(run);
    const { report, failed } = await runAcceptance(options(directory, controller.adapter));
    assert.equal(failed, true);
    assert.equal(controller.stops(), 1);
    const result = JSON.parse(await readFile(report, 'utf8'));
    assert.equal(result.results[0].status, 'failed');
  });
}

test('failure copies VM screenshot and log into the results directory', async () => {
  const { directory } = await fixture();
  const controller = adapter(async (candidateDir, _hash, scenario, runId) => {
    await writeFile(path.join(candidateDir, `${scenario}-${runId}.png`), 'png-bytes');
    await writeFile(path.join(candidateDir, 'acceptance-vm.log'), 'Stage: explorer-selection');
    throw new Error('shell failed');
  });
  const { report, failed } = await runAcceptance({
    ...options(directory, controller.adapter),
    scenario: 'shell',
  });
  assert.equal(failed, true);
  const runDir = path.dirname(report);
  const result = JSON.parse(await readFile(report, 'utf8'));
  const screenshot = path.join(runDir, `shell-${result.runId}.png`);
  const vmLog = path.join(runDir, 'acceptance-vm.log');
  assert.equal(await readFile(screenshot, 'utf8'), 'png-bytes');
  assert.equal(await readFile(vmLog, 'utf8'), 'Stage: explorer-selection');
  assert.deepEqual(result.results[0].logs, [screenshot, vmLog]);
});

test('cleanup failure cannot leave a passed result', async () => {
  const { directory } = await fixture();
  const controller = adapter();
  controller.adapter.stop = async () => {
    throw new Error('VM is still running');
  };
  const { report, failed } = await runAcceptance(options(directory, controller.adapter));
  assert.equal(failed, true);
  const result = JSON.parse(await readFile(report, 'utf8'));
  assert.equal(result.results[0].status, 'failed');
});

test('shell requires every native observation', async () => {
  const facts = {
    shell: {
      dragSha256: 'e'.repeat(64),
      dragCancelled: true,
      openedWith: 'notepad',
      explorerFileSelected: true,
      explorerFolderSelected: true,
      explorerMultipleSelection: true,
      slowDoubleClickOpened: true,
      fastDoubleClickSelectedOnly: true,
      noRecycleBin: true,
      permanentDeleteCancelled: true,
      permanentDeleteConfirmed: true,
    },
  };
  const { directory } = await fixture();
  const valid = adapter(async () => ({ ...passed(), scenario: 'shell', facts }));
  const success = await runAcceptance({ ...options(directory, valid.adapter), scenario: 'shell' });
  assert.equal(success.failed, false);

  for (const field of Object.keys(facts.shell)) {
    const brokenFacts = structuredClone(facts);
    delete brokenFacts.shell[field as keyof typeof brokenFacts.shell];
    const broken = adapter(async () => ({ ...passed(), scenario: 'shell', facts: brokenFacts }));
    const outcome = await runAcceptance({
      ...options(directory, broken.adapter),
      scenario: 'shell',
    });
    assert.equal(outcome.failed, true, field);
    assert.equal(broken.stops(), 1);
  }
});

test('notification verifies FTPeach AUMID, toast content, tray hide and window restore without narrator suffixes', async () => {
  const toast = {
    text: '3 files transferred',
    name: 'Notification from FTPeach: Transfer Complete, 3 files transferred',
    history: 'Transfer Complete\n3 files transferred',
    hiddenWindow: { visible: false, minimized: true },
    foreground: { handle: 123 },
    restored: true,
    trayRemoved: true,
  };
  const facts = {
    notification: {
      registryEnabled: true,
      aumidDisplayName: 'FTPeach',
      aumidIconUri: 'C:\\app\\icon.ico',
      trayToast: toast,
      minimizedToast: toast,
    },
  };
  const { directory } = await fixture();
  const valid = adapter(async () => ({ ...passed(), scenario: 'notification', facts }));
  const success = await runAcceptance({
    ...options(directory, valid.adapter),
    scenario: 'notification',
  });
  assert.equal(success.failed, false);

  const brokenValues = [
    ['registryEnabled', false],
    ['aumidDisplayName', 'OtherApp'],
    ['aumidIconUri', ''],
    ['trayToast', undefined],
    ['minimizedToast', undefined],
    ['trayToast', { ...toast, text: '2 files transferred' }],
    [
      'trayToast',
      {
        ...toast,
        name: 'New notification from another application, Transfer Complete, 3 files transferred',
      },
    ],
    ['minimizedToast', { ...toast, restored: false }],
    ['trayToast', { ...toast, trayRemoved: false }],
    ['trayToast', { ...toast, hiddenWindow: { visible: true, minimized: false } }],
    ['minimizedToast', { ...toast, hiddenWindow: { visible: true, minimized: false } }],
    ['trayToast', { ...toast, foreground: { handle: 0 } }],
    ['trayToast', { ...toast, history: 'Another application\n3 files transferred' }],
    ['trayToast', { ...toast, history: 'Transfer Complete13 files transferred' }],
  ] as const;
  for (const [field, value] of brokenValues) {
    const brokenFacts = { notification: { ...facts.notification, [field]: value } };
    const broken = adapter(async () => ({
      ...passed(),
      scenario: 'notification',
      facts: brokenFacts,
    }));
    const outcome = await runAcceptance({
      ...options(directory, broken.adapter),
      scenario: 'notification',
    });
    assert.equal(outcome.failed, true, field);
    assert.equal(broken.stops(), 1);
  }
});

test('portable requires all observed facts', async () => {
  const facts = {
    portable: {
      uploadedSha256: 'd'.repeat(64),
      notification: 'Transfer Complete | 1 file transferred',
      notificationName: 'FTPeach',
      notificationIcon: 'C:\\icon.ico',
      profileIsolated: true,
      readOnlyRejected: true,
    },
  };
  const { directory } = await fixture();
  const valid = adapter(async () => ({ ...passed(), scenario: 'portable', facts }));
  const success = await runAcceptance({
    ...options(directory, valid.adapter),
    scenario: 'portable',
  });
  assert.equal(success.failed, false);

  for (const field of [
    'notification',
    'notificationIcon',
    'profileIsolated',
    'readOnlyRejected',
  ] as const) {
    const brokenFacts = structuredClone(facts);
    delete brokenFacts.portable[field];
    const broken = adapter(async () => ({ ...passed(), scenario: 'portable', facts: brokenFacts }));
    const outcome = await runAcceptance({
      ...options(directory, broken.adapter),
      scenario: 'portable',
    });
    assert.equal(outcome.failed, true, field);
    assert.equal(broken.stops(), 1);
  }
});
