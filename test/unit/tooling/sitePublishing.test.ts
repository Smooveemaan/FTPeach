import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

test('Pages checks the website before building and uploading the deployment artifact', async () => {
  const workflow = await readFile(
    new URL('../../../.github/workflows/pages.yml', import.meta.url),
    'utf8',
  );
  const deployStart = workflow.indexOf('  deploy:');
  assert.ok(deployStart > 0);
  const preDeploy = workflow.slice(0, deployStart);
  const deploy = workflow.slice(deployStart);
  const checks = preDeploy.indexOf('run: npm run site:test');
  const build = preDeploy.indexOf('run: node --experimental-strip-types scripts/site/build.ts');
  const upload = preDeploy.indexOf('uses: actions/upload-pages-artifact@');
  assert.ok(checks >= 0 && checks < build && build < upload);
  assert.match(preDeploy, /ref: master/);
  assert.doesNotMatch(preDeploy, /continue-on-error: true/);
  assert.match(deploy, /needs: build/);
  assert.match(deploy, /timeout-minutes: 10/);
  const retryStart = deploy.indexOf('- id: deployment-retry');
  assert.ok(retryStart > 0, 'deploy must retry once on transient Pages errors');
  assert.doesNotMatch(deploy.slice(retryStart), /continue-on-error: true/);
  assert.match(
    workflow,
    /build:\r?\n\s+needs: changes\r?\n\s+if: github.event_name != 'push' \|\| needs.changes.outputs.site == 'true'/,
  );
  assert.match(workflow, /scripts\/checks\/classify-changes.ts --source=github/);
});
