import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  REQUIRED_DMG_VOLUME_ICON_CHUNKS,
  extractEulaResourcePlist,
  parseIcnsEntries,
  parseSingleCodesignIdentity,
} from '../../../scripts/release/dmg-volume-icon.ts';

function buildMinimalPng(width: number, height: number): Buffer {
  const buf = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

function buildIcns(chunks: Array<{ type: string; payload: Buffer }>): Buffer {
  const encoded = chunks.map(({ type, payload }) => {
    const header = Buffer.alloc(8);
    header.write(type, 0, 'ascii');
    header.writeUInt32BE(payload.length + 8, 4);
    return Buffer.concat([header, payload]);
  });
  const total = 8 + encoded.reduce((sum, chunk) => sum + chunk.length, 0);
  const root = Buffer.alloc(8);
  root.write('icns', 0, 'ascii');
  root.writeUInt32BE(total, 4);
  return Buffer.concat([root, ...encoded]);
}

test('parseIcnsEntries parses PNG dimensions and non-PNG chunks', () => {
  const icns = buildIcns([
    { type: 'ic10', payload: buildMinimalPng(1024, 1024) },
    { type: 'info', payload: Buffer.from('bplist00') },
  ]);
  const entries = parseIcnsEntries(icns);
  assert.deepEqual(entries, [
    { type: 'ic10', byteLength: 24, pngWidth: 1024, pngHeight: 1024 },
    { type: 'info', byteLength: 8 },
  ]);
});

test('parseIcnsEntries rejects malformed magic, header length and chunk bounds', () => {
  assert.throws(() => parseIcnsEntries(Buffer.from('PNG!1234')), /icns/);

  const badTotal = buildIcns([{ type: 'ic10', payload: buildMinimalPng(1024, 1024) }]);
  badTotal.writeUInt32BE(badTotal.length + 4, 4);
  assert.throws(() => parseIcnsEntries(badTotal), /length header/);

  const badChunk = buildIcns([{ type: 'ic10', payload: buildMinimalPng(1024, 1024) }]);
  badChunk.writeUInt32BE(4, 12);
  assert.throws(() => parseIcnsEntries(badChunk), /chunk "ic10"/);
});

test('committed src-tauri/installer/dmg-volume.icns contains all required Retina sizes', async () => {
  const bytes = await readFile(
    new URL('../../../src-tauri/installer/dmg-volume.icns', import.meta.url),
  );
  const byType = new Map(parseIcnsEntries(bytes).map((entry) => [entry.type, entry]));
  for (const { type, size } of REQUIRED_DMG_VOLUME_ICON_CHUNKS) {
    const entry = byType.get(type);
    assert.ok(entry, `Missing .icns chunk ${type}`);
    assert.equal(entry.pngWidth, size);
    assert.equal(entry.pngHeight, size);
  }
});

test('extractEulaResourcePlist keeps only SLA keys and strips UDIF layout blocks', () => {
  const sample = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
	<key>LPic</key>
	<array><dict><key>ID</key><string>5000</string></dict></array>
	<key>STR#</key>
	<array><dict><key>ID</key><string>5002</string></dict></array>
	<key>TEXT</key>
	<array><dict><key>ID</key><string>5002</string></dict></array>
	<key>TMPL</key>
	<array><dict><key>ID</key><string>128</string></dict></array>
	<key>blkx</key>
	<array><dict><key>ID</key><string>0</string></dict></array>
	<key>plst</key>
	<array><dict><key>ID</key><string>0</string></dict></array>
</dict>
</plist>`;

  const extracted = extractEulaResourcePlist(sample);
  assert.ok(extracted);
  assert.match(extracted, /<key>LPic<\/key>/);
  assert.match(extracted, /<key>STR#<\/key>/);
  assert.match(extracted, /<key>TEXT<\/key>/);
  assert.match(extracted, /<key>TMPL<\/key>/);
  assert.doesNotMatch(extracted, /<key>blkx<\/key>/);
  assert.doesNotMatch(extracted, /<key>plst<\/key>/);
});

test('extractEulaResourcePlist returns null when no SLA resources are present', () => {
  const noEula = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
	<key>blkx</key>
	<array><dict><key>ID</key><string>0</string></dict></array>
</dict>
</plist>`;
  assert.equal(extractEulaResourcePlist(noEula), null);
});

test('parseSingleCodesignIdentity extracts a single SHA-1 identity and rejects ambiguity', () => {
  const one = `  1) 0123456789ABCDEF0123456789ABCDEF01234567 "Developer ID Application: Example (TEAMID1234)"\n     1 valid identities found\n`;
  assert.equal(parseSingleCodesignIdentity(one), '0123456789ABCDEF0123456789ABCDEF01234567');

  assert.throws(() => parseSingleCodesignIdentity('     0 valid identities found\n'), /found 0/);

  const two =
    `  1) 0123456789ABCDEF0123456789ABCDEF01234567 "Developer ID Application: One"\n` +
    `  2) FEDCBA9876543210FEDCBA9876543210FEDCBA98 "Developer ID Application: Two"\n`;
  assert.throws(() => parseSingleCodesignIdentity(two), /found 2/);
});
