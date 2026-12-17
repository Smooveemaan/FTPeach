import assert from 'node:assert/strict';
import test from 'node:test';
import {
  analyzeRustCoverageImpact,
  buildPreflightPlan,
} from '../../../scripts/checks/preflight.ts';

const allExist = () => true;

test('preflight targets Prettier to existing changed files and falls back on config edits', () => {
  const targeted = buildPreflightPlan(['src/shared/contentZoom.ts', 'src/deleted.ts'], {
    fileExists: (file) => file !== 'src/deleted.ts',
  });
  const fmt = targeted.parallelSteps.find((step) => step.name.startsWith('format:check'));
  assert.ok(fmt, 'targeted format:check step should be scheduled');
  assert.equal(fmt.command, process.execPath);
  assert.ok(fmt.args.includes('--check'));
  assert.ok(fmt.args.includes('src/shared/contentZoom.ts'));
  assert.ok(!fmt.args.includes('src/deleted.ts'));

  for (const configFiles of [['.prettierrc', 'src/shared/contentZoom.ts'], ['.gitignore']]) {
    const onConfig = buildPreflightPlan(configFiles, { fileExists: allExist });
    const fullFmt = onConfig.parallelSteps.find((step) => step.name === 'format:check');
    assert.ok(fullFmt, configFiles.join(', '));
    assert.equal(fullFmt.command, 'npm');
    assert.deepEqual(fullFmt.args, ['run', 'format:check']);
  }
});

test('preflight schedules vitest related for frontend changes and tooling tests for tooling-only edits', () => {
  const frontend = buildPreflightPlan(['src/features/settings/useSettings.ts'], {
    fileExists: allExist,
  });
  assert.ok(frontend.parallelSteps.some((step) => step.name === 'check:release-config'));
  const related = frontend.parallelSteps.find((step) => step.name === 'test:components (related)');
  assert.ok(related, 'vitest related should run for src/ edits');
  assert.equal(related.command, process.execPath);
  assert.ok(related.args.includes('related'));
  assert.ok(related.args.includes('--passWithNoTests'));
  assert.ok(related.args.includes('src/features/settings/useSettings.ts'));

  const onVitestConfig = buildPreflightPlan(['vitest.config.ts'], { fileExists: allExist });
  assert.ok(onVitestConfig.parallelSteps.some((step) => step.name === 'test:components'));

  const toolingOnly = buildPreflightPlan(['scripts/checks/preflight.ts'], {
    fileExists: allExist,
  });
  assert.ok(toolingOnly.parallelSteps.some((step) => step.name === 'check:ci-parity'));
  assert.ok(toolingOnly.parallelSteps.some((step) => step.name === 'check:release-config'));
  assert.ok(!toolingOnly.parallelSteps.some((step) => step.name.startsWith('test:components')));
  assert.ok(!toolingOnly.parallelSteps.some((step) => step.name === 'test:unit'));
  const toolingTests = toolingOnly.parallelSteps.find((step) => step.name === 'test:tooling');
  assert.ok(toolingTests, 'tooling-only changes should run non-site tooling tests');
  assert.equal(toolingTests.command, process.execPath);
  assert.ok(toolingTests.args.includes('test/unit/tooling/classifyChanges.test.ts'));
  assert.ok(!toolingTests.args.some((arg) => arg.startsWith('test/unit/tooling/site')));
});

test('preflight schedules check:duplicates only when classified as required', () => {
  for (const file of [
    'src/shared/contentZoom.ts',
    'src/styles/layout.css',
    'src-tauri/src/lib.rs',
  ]) {
    const plan = buildPreflightPlan([file], { fileExists: allExist });
    assert.ok(
      plan.parallelSteps.some((step) => step.name === 'check:duplicates'),
      file,
    );
  }
  const docsOnly = buildPreflightPlan(['docs/security.md'], { fileExists: allExist });
  assert.ok(!docsOnly.parallelSteps.some((step) => step.name === 'check:duplicates'));
});

test('preflight isolates Rust checks into the serial rustSteps lane', () => {
  const plan = buildPreflightPlan(['src-tauri/src/protocol/ftp.rs', 'src/platform/tauriApi.ts'], {
    fileExists: allExist,
  });
  assert.deepEqual(
    plan.rustSteps.map((step) => step.name),
    ['cargo fmt check', 'rust:check', 'test:parser-regressions'],
  );
  assert.ok(plan.parallelSteps.some((step) => step.name === 'lint'));
  assert.ok(plan.parallelSteps.some((step) => step.name === 'check:command-acl'));
});

test('analyzeRustCoverageImpact flags changed floored Rust files and validates os-wrapper markers', () => {
  const files: Record<string, string> = {
    'scripts/coverage/coverage-floors.json': JSON.stringify({
      rust: { 'src-tauri/src/commands/fs.rs': 46 },
    }),
    'src-tauri/src/commands/fs.rs':
      '// coverage: os-wrapper (calls Win32 ShellExecuteW)\nfn open() {}\n',
    'src-tauri/src/runtime/bad.rs': '// coverage: os-wrapper\nfn missing_reason() {}\n',
  };
  const ok = analyzeRustCoverageImpact(['src-tauri/src/commands/fs.rs', 'src/App.tsx'], {
    fileExists: (file) => file in files,
    readText: (file) => files[file]!,
  });
  assert.deepEqual(ok.flooredRustFiles, ['src-tauri/src/commands/fs.rs']);
  assert.deepEqual(ok.markerErrors, []);

  const bad = analyzeRustCoverageImpact(['src-tauri/src/runtime/bad.rs'], {
    fileExists: (file) => file in files,
    readText: (file) => files[file]!,
  });
  assert.deepEqual(bad.flooredRustFiles, []);
  assert.equal(bad.markerErrors.length, 1);
  assert.match(bad.markerErrors[0]!, /src-tauri\/src\/runtime\/bad\.rs:1:.*reason in parentheses/);
});

test('preflight runs frontend coverage on floored frontend edits or Release-Check commits', () => {
  const onFloored = buildPreflightPlan(['src/features/open-with/useOpenWithLifecycle.ts'], {
    fileExists: allExist,
  });
  assert.ok(onFloored.parallelSteps.some((step) => step.name === 'coverage'));
  assert.ok(!onFloored.parallelSteps.some((step) => step.name === 'test:unit'));
  assert.ok(!onFloored.parallelSteps.some((step) => step.name.startsWith('test:components')));

  const onRelease = buildPreflightPlan(['CHANGELOG.md'], {
    fileExists: allExist,
    releaseCheck: true,
  });
  assert.ok(onRelease.parallelSteps.some((step) => step.name === 'coverage'));

  const onOrdinary = buildPreflightPlan(['src/features/settings/useSettings.ts'], {
    fileExists: allExist,
  });
  assert.ok(!onOrdinary.parallelSteps.some((step) => step.name === 'coverage'));
});
