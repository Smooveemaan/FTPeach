import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  PORTABLE_TARGET,
  portableZipName,
  withPortablePlatform,
} from '../../../scripts/release/portable.ts';

const latest = {
  version: '0.4.0',
  notes: 'notes',
  platforms: {
    'windows-x86_64': {
      signature: 'installer-signature',
      url: 'https://api.github.com/repos/Smooveemaan/FTPeach/releases/assets/655797214',
    },
  },
};

const zipUrl = 'https://api.github.com/repos/Smooveemaan/FTPeach/releases/assets/655810593';
const downloadUrl =
  'https://github.com/Smooveemaan/FTPeach/releases/download/v0.7.2/FTPeach_0.7.2_x64-portable.zip';

test('the portable zip joins the feed beside the installer and leaves it alone', () => {
  for (const url of [zipUrl, downloadUrl]) {
    const patched = withPortablePlatform(latest, url, 'zip-signature\n');
    assert.deepEqual(patched.platforms?.[PORTABLE_TARGET], {
      signature: 'zip-signature',
      url,
    });
    assert.deepEqual(patched.platforms?.['windows-x86_64'], latest.platforms['windows-x86_64']);
    assert.equal(patched.version, '0.4.0');
    assert.equal(patched.notes, 'notes');
  }
});

test('a zip address that is not a valid release asset or a zip without a signature is refused', () => {
  // The 0.4.0 and 0.5.0 feeds pointed here: the API takes only an id, so it was a 404.
  const byName = `https://api.github.com/repos/Smooveemaan/FTPeach/releases/assets/${portableZipName('0.5.0')}`;
  const draftUntagged =
    'https://github.com/Smooveemaan/FTPeach/releases/download/untagged-abc123/FTPeach_0.7.2_x64-portable.zip';
  assert.throws(() => withPortablePlatform(latest, byName, 'signature'));
  assert.throws(() => withPortablePlatform(latest, draftUntagged, 'signature'));
  assert.throws(() => withPortablePlatform(latest, '', 'signature'));
  assert.throws(() => withPortablePlatform(latest, zipUrl, ' \n'));
});

test('the script and the updater name the same feed entry', () => {
  const updater = readFileSync('src-tauri/src/runtime/updater.rs', 'utf8');
  assert.ok(updater.includes(`const PORTABLE_TARGET: &str = "${PORTABLE_TARGET}";`));
});
