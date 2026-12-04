/**
 * Renders `src-tauri/installer/dmg-volume.icns` (branded macOS mounted-DMG
 * drive icon) and applies it to a built `.dmg` while preserving the Finder
 * layout (`.DS_Store`, `.background`), embedded EULA (`LPic`/`STR#`/`TEXT`),
 * and Developer ID code signature.
 *
 * Tauri v2's `bundle.macOS.dmg` config does not expose `--volicon` separately
 * from the app's `icon.icns`, so the macOS release pipeline replaces
 * `.VolumeIcon.icns` inside the DMG right before notarization.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ICNS_MAGIC = 'icns';

/** High-DPI and standard PNG-backed `.icns` chunks expected in the DMG volume icon. */
export const REQUIRED_DMG_VOLUME_ICON_CHUNKS: ReadonlyArray<{
  readonly type: string;
  readonly size: number;
}> = [
  { type: 'ic11', size: 32 },
  { type: 'ic12', size: 64 },
  { type: 'ic07', size: 128 },
  { type: 'ic13', size: 256 },
  { type: 'ic08', size: 256 },
  { type: 'ic14', size: 512 },
  { type: 'ic09', size: 512 },
  { type: 'ic10', size: 1024 },
];

const ICONSET_FILES: ReadonlyArray<{ readonly size: number; readonly filename: string }> = [
  { size: 16, filename: 'icon_16x16.png' },
  { size: 32, filename: 'icon_16x16@2x.png' },
  { size: 32, filename: 'icon_32x32.png' },
  { size: 64, filename: 'icon_32x32@2x.png' },
  { size: 128, filename: 'icon_128x128.png' },
  { size: 256, filename: 'icon_128x128@2x.png' },
  { size: 256, filename: 'icon_256x256.png' },
  { size: 512, filename: 'icon_256x256@2x.png' },
  { size: 512, filename: 'icon_512x512.png' },
  { size: 1024, filename: 'icon_512x512@2x.png' },
];

const EULA_RESOURCE_KEYS = new Set(['LPic', 'STR#', 'TEXT', 'RTF ', 'TMPL', 'styl']);

export interface IcnsEntry {
  type: string;
  byteLength: number;
  pngWidth?: number;
  pngHeight?: number;
}

/**
 * Parse and validate an Apple `.icns` container, returning its chunk metadata
 * and PNG dimensions for PNG-encoded entries.
 */
export function parseIcnsEntries(buffer: Buffer): IcnsEntry[] {
  if (buffer.length < 8 || buffer.toString('ascii', 0, 4) !== ICNS_MAGIC) {
    throw new Error('Expected a valid .icns file starting with "icns"');
  }
  const declaredLength = buffer.readUInt32BE(4);
  if (declaredLength !== buffer.length) {
    throw new Error(
      `Invalid .icns length header: declared ${declaredLength} bytes, got ${buffer.length}`,
    );
  }
  const entries: IcnsEntry[] = [];
  let offset = 8;
  while (offset < buffer.length) {
    if (offset + 8 > buffer.length) {
      throw new Error(`Truncated .icns chunk header at offset ${offset}`);
    }
    const type = buffer.toString('ascii', offset, offset + 4);
    const chunkLength = buffer.readUInt32BE(offset + 4);
    if (chunkLength < 8 || offset + chunkLength > buffer.length) {
      throw new Error(`Invalid .icns chunk "${type}" length ${chunkLength} at offset ${offset}`);
    }
    const payload = buffer.subarray(offset + 8, offset + chunkLength);
    const entry: IcnsEntry = { type, byteLength: payload.length };
    if (
      payload.length >= 24 &&
      payload.subarray(0, 8).equals(PNG_SIGNATURE) &&
      payload.toString('ascii', 12, 16) === 'IHDR'
    ) {
      entry.pngWidth = payload.readUInt32BE(16);
      entry.pngHeight = payload.readUInt32BE(20);
    }
    entries.push(entry);
    offset += chunkLength;
  }
  return entries;
}

/**
 * Extract only SLA/EULA resource entries (`LPic`, `STR#`, `TEXT`, `RTF `,
 * `TMPL`, `styl`) from `hdiutil udifderez -xml` output, dropping UDIF layout
 * blocks (`blkx`, `plst`, `cSum`, etc.) that belong to the original container.
 */
export function extractEulaResourcePlist(udifXml: string): string | null {
  const dictStart = udifXml.indexOf('<dict>');
  const dictEnd = udifXml.lastIndexOf('</dict>');
  if (dictStart === -1 || dictEnd === -1 || dictEnd <= dictStart) {
    return null;
  }
  const body = udifXml.slice(dictStart + '<dict>'.length, dictEnd);
  const keptBlocks: string[] = [];
  const entryPattern = /<key>([^<]+)<\/key>\s*<array>[\s\S]*?<\/array>/g;
  for (const match of body.matchAll(entryPattern)) {
    const key = match[1];
    if (key && EULA_RESOURCE_KEYS.has(key)) {
      keptBlocks.push(match[0]);
    }
  }
  if (keptBlocks.length === 0) {
    return null;
  }
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    ...keptBlocks.map((block) => `\t${block}`),
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

/**
 * Resolve a single valid codesigning identity hash from `security find-identity
 * -v -p codesigning` output when `APPLE_CERTIFICATE` is set without an explicit
 * `APPLE_SIGNING_IDENTITY`.
 */
export function parseSingleCodesignIdentity(findIdentityOutput: string): string {
  const matches = [...findIdentityOutput.matchAll(/^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"([^"]+)"/gm)];
  if (matches.length !== 1) {
    throw new Error(
      `Expected exactly 1 valid codesigning identity in imported certificate, found ${matches.length}`,
    );
  }
  return matches[0]![1]!;
}

function buildVolumeIconHtml(peachDataUrl: string): string {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 100%;
    height: 100%;
    background: transparent;
    overflow: hidden;
  }
  svg {
    display: block;
    width: 100%;
    height: 100%;
  }
</style>
</head>
<body>
<svg viewBox="0 0 1024 1024" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <!-- Soft macOS-style ambient + contact drop shadow -->
    <filter id="driveShadow" x="-15%" y="-10%" width="130%" height="135%">
      <feDropShadow dx="0" dy="26" stdDeviation="24" flood-color="#000000" flood-opacity="0.34" />
      <feDropShadow dx="0" dy="8" stdDeviation="7" flood-color="#000000" flood-opacity="0.22" />
    </filter>

    <!-- Front vertical aluminum chassis gradient -->
    <linearGradient id="frontFaceHoriz" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="#9ea2a9" />
      <stop offset="6%" stop-color="#bfc4cb" />
      <stop offset="20%" stop-color="#cfd3d9" />
      <stop offset="50%" stop-color="#ccd0d6" />
      <stop offset="80%" stop-color="#cfd3d9" />
      <stop offset="94%" stop-color="#bfc4cb" />
      <stop offset="100%" stop-color="#9ea2a9" />
    </linearGradient>
    <linearGradient id="frontFaceVert" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#ffffff" stop-opacity="0.14" />
      <stop offset="22%" stop-color="#ffffff" stop-opacity="0.0" />
      <stop offset="76%" stop-color="#000000" stop-opacity="0.10" />
      <stop offset="100%" stop-color="#000000" stop-opacity="0.25" />
    </linearGradient>

    <!-- Top aluminum deck gradient (satin anodized silver) -->
    <linearGradient id="topDeck" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#d8dce1" />
      <stop offset="20%" stop-color="#e5e8ec" />
      <stop offset="80%" stop-color="#f1f3f5" />
      <stop offset="96%" stop-color="#eceef1" />
      <stop offset="100%" stop-color="#dfe2e7" />
    </linearGradient>
    <linearGradient id="topDeckSide" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="#000000" stop-opacity="0.06" />
      <stop offset="8%" stop-color="#ffffff" stop-opacity="0.04" />
      <stop offset="50%" stop-color="#ffffff" stop-opacity="0.09" />
      <stop offset="92%" stop-color="#ffffff" stop-opacity="0.04" />
      <stop offset="100%" stop-color="#000000" stop-opacity="0.06" />
    </linearGradient>
    <linearGradient id="topBevelStroke" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#ffffff" stop-opacity="0.62" />
      <stop offset="50%" stop-color="#ffffff" stop-opacity="0.32" />
      <stop offset="100%" stop-color="#ffffff" stop-opacity="0.90" />
    </linearGradient>

    <!-- Branded dark Peach matte-satin top plate (matches dark Peach app & DMG window) -->
    <linearGradient id="plateBase" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#221d1a" />
      <stop offset="55%" stop-color="#191513" />
      <stop offset="100%" stop-color="#12100e" />
    </linearGradient>
    <radialGradient id="plateGlow" cx="50%" cy="48%" r="52%">
      <stop offset="0%" stop-color="#ff9d72" stop-opacity="0.20" />
      <stop offset="52%" stop-color="#ff9d72" stop-opacity="0.06" />
      <stop offset="100%" stop-color="#ff9d72" stop-opacity="0" />
    </radialGradient>
    <linearGradient id="plateRim" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#000000" stop-opacity="0.38" />
      <stop offset="50%" stop-color="#ffffff" stop-opacity="0.08" />
      <stop offset="100%" stop-color="#ffffff" stop-opacity="0.18" />
    </linearGradient>

    <!-- Recessed front drive slot -->
    <linearGradient id="slotFill" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#1d1f23" />
      <stop offset="58%" stop-color="#34373d" />
      <stop offset="100%" stop-color="#4d5159" />
    </linearGradient>

    <!-- Soft grounded shadow behind the peach -->
    <filter id="peachDrop" x="-15%" y="-15%" width="130%" height="135%">
      <feDropShadow dx="0" dy="14" stdDeviation="16" flood-color="#000000" flood-opacity="0.50" />
    </filter>

    <clipPath id="plateClip">
      <path d="
        M 232 108
        L 792 108
        Q 822 108 828 138
        L 869 616
        Q 873 648 841 648
        L 183 648
        Q 151 648 155 616
        L 196 138
        Q 202 108 232 108
        Z
      " />
    </clipPath>
  </defs>

  <g filter="url(#driveShadow)">
    <!-- 1. Front vertical 3D chassis: exact x=116..908 tangency with the top deck front corner -->
    <path d="
      M 116 744
      L 908 744
      L 908 866
      Q 908 924 850 924
      L 174 924
      Q 116 924 116 866
      Z
    " fill="url(#frontFaceHoriz)" />
    <path d="
      M 116 744
      L 908 744
      L 908 866
      Q 908 924 850 924
      L 174 924
      Q 116 924 116 866
      Z
    " fill="url(#frontFaceVert)" />

    <!-- Subtle bottom rim reflection -->
    <path d="
      M 120 866
      Q 120 920 174 920
      L 850 920
      Q 904 920 904 866
    " fill="none" stroke="#ffffff" stroke-opacity="0.18" stroke-width="2" />

    <!-- 2. Top angled aluminum deck: front corners arrive tangentially at x=116 and x=908 -->
    <path d="
      M 222 82
      L 802 82
      Q 844 82 850 124
      L 907 736
      Q 911 794 854 794
      L 170 794
      Q 113 794 117 736
      L 174 124
      Q 180 82 222 82
      Z
    " fill="url(#topDeck)" />
    <path d="
      M 222 82
      L 802 82
      Q 844 82 850 124
      L 907 736
      Q 911 794 854 794
      L 170 794
      Q 113 794 117 736
      L 174 124
      Q 180 82 222 82
      Z
    " fill="url(#topDeckSide)" />
    <!-- Crisp metallic perimeter highlight -->
    <path d="
      M 222 84
      L 802 84
      Q 842 84 848 124
      L 905 736
      Q 908 792 854 792
      L 170 792
      Q 116 792 119 736
      L 176 124
      Q 182 84 222 84
      Z
    " fill="none" stroke="url(#topBevelStroke)" stroke-width="3.5" />

    <!-- Soft shadow crease right beneath the front lip -->
    <path d="M 142 796 L 882 796" stroke="#000000" stroke-opacity="0.15" stroke-width="2.5" stroke-linecap="round" />

    <!-- 3. Front drive slot + lower catch-light -->
    <rect x="276" y="852" width="472" height="22" rx="11" fill="#ffffff" fill-opacity="0.46" />
    <rect x="276" y="849" width="472" height="22" rx="11" fill="url(#slotFill)" />
    <rect x="277" y="850" width="470" height="20" rx="10" fill="none" stroke="#000000" stroke-opacity="0.34" stroke-width="2" />

    <!-- 4. Branded dark Peach matte-satin plate -->
    <path d="
      M 232 110
      L 792 110
      Q 822 110 828 140
      L 869 618
      Q 873 650 841 650
      L 183 650
      Q 151 650 155 618
      L 196 140
      Q 202 110 232 110
      Z
    " fill="#ffffff" fill-opacity="0.72" />

    <g clip-path="url(#plateClip)">
      <rect x="140" y="100" width="744" height="560" fill="url(#plateBase)" />
      <rect x="140" y="100" width="744" height="560" fill="url(#plateGlow)" />
      <!-- Foreshorten slightly to match the top deck perspective -->
      <g transform="translate(512, 376) scale(1, 0.94) translate(-512, -376)" filter="url(#peachDrop)">
        <image href="${peachDataUrl}" x="288" y="152" width="448" height="448" />
      </g>
    </g>

    <!-- Subtle inner border around plate -->
    <path d="
      M 232 108
      L 792 108
      Q 822 108 828 138
      L 869 616
      Q 873 648 841 648
      L 183 648
      Q 151 648 155 616
      L 196 138
      Q 202 108 232 108
      Z
    " fill="none" stroke="url(#plateRim)" stroke-width="2.5" />
  </g>
</svg>
</body>
</html>`;
}

/**
 * Render all macOS iconset resolutions with Playwright Chromium and compile
 * `src-tauri/installer/dmg-volume.icns` via `iconutil`.
 */
export async function generateDmgVolumeIcon(peachPath: string, outputPath: string): Promise<void> {
  if (process.platform !== 'darwin') {
    throw new Error('Generating dmg-volume.icns requires macOS iconutil');
  }
  const peachBytes = await readFile(peachPath);
  const mimeType = peachPath.toLowerCase().endsWith('.svg') ? 'image/svg+xml' : 'image/png';
  const html = buildVolumeIconHtml(`data:${mimeType};base64,${peachBytes.toString('base64')}`);

  const workDir = await mkdtemp(path.join(tmpdir(), 'ftpeach-dmg-volicon-gen-'));
  let browser: { close: () => Promise<void> } | undefined;
  try {
    const iconsetDir = path.join(workDir, 'dmg-volume.iconset');
    await mkdir(iconsetDir, { recursive: true });

    const { chromium } = await import('playwright');
    const launched = await chromium.launch();
    browser = launched;

    const renderedBySize = new Map<number, Buffer>();
    const uniqueSizes = [...new Set(ICONSET_FILES.map((item) => item.size))];
    const page = await launched.newPage({
      viewport: { width: 1024, height: 1024 },
      deviceScaleFactor: 1,
    });
    await page.setContent(html);
    for (const size of uniqueSizes) {
      await page.setViewportSize({ width: size, height: size });
      const png = await page.screenshot({ type: 'png', omitBackground: true });
      renderedBySize.set(size, png);
    }
    for (const { size, filename } of ICONSET_FILES) {
      await writeFile(path.join(iconsetDir, filename), renderedBySize.get(size)!);
    }
    execFileSync('iconutil', ['-c', 'icns', iconsetDir, '-o', outputPath], { stdio: 'pipe' });
    const compiled = await readFile(outputPath);
    parseIcnsEntries(compiled);
    console.log(`Wrote ${outputPath} (${compiled.length} bytes)`);
  } finally {
    await browser?.close();
    await rm(workDir, { recursive: true, force: true });
  }
}

function runCommand(
  command: string,
  args: string[],
  options?: { input?: string; errorLabel?: string },
): string {
  // Use spawnSync so non-zero exits never embed secret CLI args into Node's thrown message.
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    stdio: 'pipe',
    input: options?.input,
    env: { ...process.env, PAGER: 'cat' },
  });
  if (result.error) {
    throw new Error(`${options?.errorLabel ?? command} failed to start`, { cause: result.error });
  }
  if (result.status !== 0) {
    const stderr = result.stderr?.trim() ?? '';
    const detail = stderr ? `: ${stderr}` : '';
    throw new Error(`${options?.errorLabel ?? command} failed${detail}`);
  }
  return result.stdout ?? '';
}

async function codesignDmg(
  dmgPath: string,
  identity: string,
  certificateBase64: string,
  certificatePassword: string,
): Promise<void> {
  if (!certificateBase64) {
    runCommand('codesign', ['--force', '--timestamp', '--sign', identity, dmgPath], {
      errorLabel: 'codesign DMG',
    });
    runCommand('codesign', ['--verify', '--deep', '--strict', '--verbose=2', dmgPath], {
      errorLabel: 'codesign verify DMG',
    });
    return;
  }

  // Tauri deletes its temporary keychain when `tauri build` exits, so CI re-signs
  // the rewritten DMG with a short-lived keychain and removes it unconditionally.
  const workDir = await mkdtemp(path.join(tmpdir(), 'ftpeach-dmg-sign-'));
  const keychainPath = path.join(workDir, 'dmg-sign.keychain-db');
  const p12Path = path.join(workDir, 'cert.p12');
  const keychainPassword = randomBytes(24).toString('hex');
  let previousKeychains: string[] = [];
  let keychainListUpdated = false;
  let keychainCreated = false;

  try {
    await chmod(workDir, 0o700);
    const certBytes = Buffer.from(certificateBase64.replace(/\s+/g, ''), 'base64');
    await writeFile(p12Path, certBytes, { mode: 0o600 });

    const listOutput = runCommand('security', ['list-keychains', '-d', 'user'], {
      errorLabel: 'security list-keychains',
    });
    previousKeychains = listOutput
      .split(/\r?\n/)
      .map((line) => line.trim().replace(/^"|"$/g, ''))
      .filter(Boolean);

    runCommand('security', ['create-keychain', '-p', keychainPassword, keychainPath], {
      errorLabel: 'security create-keychain',
    });
    keychainCreated = true;
    runCommand('security', ['set-keychain-settings', '-t', '3600', '-u', keychainPath], {
      errorLabel: 'security set-keychain-settings',
    });
    runCommand('security', ['unlock-keychain', '-p', keychainPassword, keychainPath], {
      errorLabel: 'security unlock-keychain',
    });
    runCommand(
      'security',
      ['list-keychains', '-d', 'user', '-s', keychainPath, ...previousKeychains],
      { errorLabel: 'security list-keychains update' },
    );
    keychainListUpdated = true;
    runCommand(
      'security',
      [
        'import',
        p12Path,
        '-f',
        'pkcs12',
        '-k',
        keychainPath,
        '-P',
        certificatePassword,
        '-T',
        '/usr/bin/codesign',
      ],
      { errorLabel: 'security import certificate' },
    );
    await rm(p12Path, { force: true });
    runCommand(
      'security',
      [
        'set-key-partition-list',
        '-S',
        'apple-tool:,apple:,codesign:',
        '-s',
        '-k',
        keychainPassword,
        keychainPath,
      ],
      { errorLabel: 'security set-key-partition-list' },
    );

    const resolvedIdentity =
      identity ||
      parseSingleCodesignIdentity(
        runCommand('security', ['find-identity', '-v', '-p', 'codesigning', keychainPath], {
          errorLabel: 'security find-identity',
        }),
      );

    runCommand(
      'codesign',
      ['--force', '--timestamp', '--sign', resolvedIdentity, '--keychain', keychainPath, dmgPath],
      { errorLabel: 'codesign DMG' },
    );
    runCommand('codesign', ['--verify', '--deep', '--strict', '--verbose=2', dmgPath], {
      errorLabel: 'codesign verify DMG',
    });
  } finally {
    if (keychainListUpdated) {
      try {
        execFileSync('security', ['list-keychains', '-d', 'user', '-s', ...previousKeychains], {
          stdio: 'pipe',
        });
      } catch {
        // Best-effort restore before deleting the temporary keychain.
      }
    }
    if (keychainCreated) {
      try {
        execFileSync('security', ['delete-keychain', keychainPath], { stdio: 'pipe' });
      } catch {
        // Temp dir cleanup below also removes the keychain file.
      }
    }
    await rm(workDir, { recursive: true, force: true });
  }
}

export interface ApplyDmgVolumeIconOptions {
  requireEula?: boolean;
}

/**
 * Replace `.VolumeIcon.icns` inside an existing macOS `.dmg` while preserving
 * `.DS_Store`, `.background`, embedded EULA resources, and code signing.
 *
 * The rewritten image is signed and verified before atomically replacing
 * `dmgPath`, so a signing or conversion failure never leaves an unsigned DMG
 * at the destination path.
 */
export async function applyDmgVolumeIcon(
  dmgPath: string,
  iconPath: string,
  options: ApplyDmgVolumeIconOptions = {},
): Promise<void> {
  if (process.platform !== 'darwin') {
    throw new Error('Applying a DMG volume icon requires macOS hdiutil and SetFile');
  }
  const resolvedDmg = path.resolve(dmgPath);
  const resolvedIcon = path.resolve(iconPath);
  parseIcnsEntries(await readFile(resolvedIcon));

  const signingIdentity = process.env.APPLE_SIGNING_IDENTITY?.trim() ?? '';
  const certificateBase64 = process.env.APPLE_CERTIFICATE?.trim() ?? '';

  const workDir = await mkdtemp(path.join(tmpdir(), 'ftpeach-dmg-volicon-'));
  const rwDmgPath = path.join(workDir, 'rw.dmg');
  // Preserve the original DMG basename so codesign records the expected Code Directory Identifier.
  const outDir = path.join(workDir, 'out');
  const outDmgPath = path.join(outDir, path.basename(resolvedDmg));
  const mountPoint = path.join(workDir, 'mnt');
  const stagedDmgPath = `${resolvedDmg}.volicon-${process.pid}.tmp`;
  let mounted = false;

  try {
    await mkdir(mountPoint, { recursive: true });
    await mkdir(outDir, { recursive: true });

    const udifXml = runCommand('hdiutil', ['udifderez', '-xml', resolvedDmg], {
      errorLabel: 'hdiutil udifderez',
    });
    const eulaPlist = extractEulaResourcePlist(udifXml);
    if (options.requireEula && !eulaPlist) {
      throw new Error(`Expected embedded EULA resources in ${resolvedDmg}, found none`);
    }

    runCommand('hdiutil', ['convert', resolvedDmg, '-format', 'UDRW', '-o', rwDmgPath], {
      input: 'Y\n',
      errorLabel: 'hdiutil convert UDRW',
    });

    runCommand(
      'hdiutil',
      [
        'attach',
        rwDmgPath,
        '-readwrite',
        '-noverify',
        '-noautoopen',
        '-nobrowse',
        '-mountpoint',
        mountPoint,
      ],
      { errorLabel: 'hdiutil attach UDRW' },
    );
    mounted = true;

    const targetVolumeIcon = path.join(mountPoint, '.VolumeIcon.icns');
    await copyFile(resolvedIcon, targetVolumeIcon);
    await chmod(targetVolumeIcon, 0o644);
    runCommand('SetFile', ['-c', 'icnC', targetVolumeIcon], {
      errorLabel: 'SetFile creator icnC',
    });
    runCommand('SetFile', ['-a', 'C', mountPoint], {
      errorLabel: 'SetFile custom icon attribute',
    });
    await rm(path.join(mountPoint, '.fseventsd'), { recursive: true, force: true });

    runCommand('hdiutil', ['detach', mountPoint], { errorLabel: 'hdiutil detach' });
    mounted = false;

    runCommand(
      'hdiutil',
      ['convert', rwDmgPath, '-format', 'UDZO', '-imagekey', 'zlib-level=9', '-o', outDmgPath],
      { errorLabel: 'hdiutil convert UDZO' },
    );

    if (eulaPlist) {
      const eulaPath = path.join(workDir, 'eula.xml');
      await writeFile(eulaPath, eulaPlist, 'utf8');
      // Apple's `hdiutil udifrez -xml` expects an empty placeholder argument before `-quiet` (create-dmg#109).
      runCommand('hdiutil', ['udifrez', '-xml', eulaPath, '', '-quiet', outDmgPath], {
        errorLabel: 'hdiutil udifrez EULA',
      });
    }

    if (signingIdentity || certificateBase64) {
      await codesignDmg(
        outDmgPath,
        signingIdentity,
        certificateBase64,
        process.env.APPLE_CERTIFICATE_PASSWORD ?? '',
      );
    }

    await copyFile(outDmgPath, stagedDmgPath);
    await rename(stagedDmgPath, resolvedDmg);
  } finally {
    if (mounted) {
      try {
        execFileSync('hdiutil', ['detach', mountPoint, '-force'], { stdio: 'pipe' });
      } catch {
        // Ignore cleanup detach error if already unmounted.
      }
    }
    await rm(stagedDmgPath, { force: true });
    await rm(workDir, { recursive: true, force: true });
  }
  console.log(`Applied branded volume icon to ${resolvedDmg}`);
}

async function main(): Promise<void> {
  const root = path.resolve(import.meta.dirname, '../..');
  const defaultIconPath = path.join(root, 'src-tauri/installer/dmg-volume.icns');
  const args = process.argv.slice(2);

  if (args[0] === '--generate') {
    let peachPath = path.join(root, 'src-tauri/icons/128x128@2x.png');
    let outPath = defaultIconPath;
    for (let i = 1; i < args.length; i++) {
      if (args[i] === '--peach' && args[i + 1]) {
        peachPath = path.resolve(args[++i]!);
      } else if (args[i] === '--out' && args[i + 1]) {
        outPath = path.resolve(args[++i]!);
      } else {
        throw new Error(`Unknown argument: ${args[i]}`);
      }
    }
    await generateDmgVolumeIcon(peachPath, outPath);
    return;
  }

  if (args[0] === '--apply') {
    const dmgPath = args[1];
    if (!dmgPath) {
      throw new Error(
        'Usage: dmg-volume-icon.ts --apply <dmg-path> [--icon <icns-path>] [--require-eula]',
      );
    }
    let iconPath = defaultIconPath;
    let requireEula = false;
    for (let i = 2; i < args.length; i++) {
      if (args[i] === '--icon' && args[i + 1]) {
        iconPath = path.resolve(args[++i]!);
      } else if (args[i] === '--require-eula') {
        requireEula = true;
      } else {
        throw new Error(`Unknown argument: ${args[i]}`);
      }
    }
    await applyDmgVolumeIcon(dmgPath, iconPath, { requireEula });
    return;
  }

  throw new Error(
    'Usage: dmg-volume-icon.ts --generate [--peach <png|svg>] [--out <icns>] | --apply <dmg> [--icon <icns>] [--require-eula]',
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
