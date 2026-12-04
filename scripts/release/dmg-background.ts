/* global document */
/**
 * Renders `src-tauri/installer/dmg-background.png` for the macOS DMG Finder
 * window using FTPeach's dark Peach palette and bundled Albert Sans typeface.
 *
 * macOS Finder draws icon labels in black whenever a custom DMG background is
 * present (including in Dark Mode), so wide warm-stone label plates sit under
 * both icon slots to preserve WCAG AAA contrast across locales and extensions
 * while keeping the window in FTPeach's dark theme.
 *
 * The image is exported at 2x Retina pixels with a PNG `pHYs` chunk of
 * 5670 px/m (144.018 DPI): slightly above 144.000 DPI so Finder computes a
 * logical point size fractionally inside the window bounds and never adds a
 * 1px phantom scrollbar.
 */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

/** Hidden-toolbar Finder window titlebar height on macOS 11+ (points). */
export const MACOS_TITLEBAR_HEIGHT = 28;
/** 5670 px/m = 144.018 DPI -> crisp 2x Retina without rounding overflow. */
export const RETINA_PHYS_PIXELS_PER_METER = 5670;
const RETINA_SCALE = 2;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

interface MacDmgConfig {
  background?: string;
  windowSize: { width: number; height: number };
  appPosition: { x: number; y: number };
  applicationFolderPosition: { x: number; y: number };
}

function crc32(buffer: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildPhysChunk(pixelsPerMeter: number): Buffer {
  const typeAndData = Buffer.alloc(13);
  typeAndData.write('pHYs', 0, 'ascii');
  typeAndData.writeUInt32BE(pixelsPerMeter, 4);
  typeAndData.writeUInt32BE(pixelsPerMeter, 8);
  typeAndData.writeUInt8(1, 12); // meter

  const chunk = Buffer.alloc(21);
  chunk.writeUInt32BE(9, 0);
  typeAndData.copy(chunk, 4);
  chunk.writeUInt32BE(crc32(typeAndData), 17);
  return chunk;
}

/**
 * Insert or replace the PNG `pHYs` chunk immediately after `IHDR`.
 */
export function setPngPhysPixelsPerMeter(png: Buffer, pixelsPerMeter: number): Buffer {
  if (png.length < 33 || !png.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('Expected a valid PNG buffer');
  }
  const chunks: Buffer[] = [png.subarray(0, 8)];
  const physChunk = buildPhysChunk(pixelsPerMeter);
  let inserted = false;
  let offset = 8;

  while (offset < png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.toString('ascii', offset + 4, offset + 8);
    const chunkEnd = offset + 12 + length;
    if (type !== 'pHYs') {
      chunks.push(png.subarray(offset, chunkEnd));
      if (type === 'IHDR' && !inserted) {
        chunks.push(physChunk);
        inserted = true;
      }
    }
    offset = chunkEnd;
  }

  return Buffer.concat(chunks);
}

/**
 * Read the PNG `pHYs` chunk (pixels per unit and unit specifier), if present.
 */
export function readPngPhys(
  png: Buffer,
): { xPixelsPerUnit: number; yPixelsPerUnit: number; unit: number } | null {
  if (png.length < 33 || !png.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return null;
  }
  let offset = 8;
  while (offset + 12 <= png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.toString('ascii', offset + 4, offset + 8);
    if (type === 'pHYs' && length === 9 && offset + 21 <= png.length) {
      return {
        xPixelsPerUnit: png.readUInt32BE(offset + 8),
        yPixelsPerUnit: png.readUInt32BE(offset + 12),
        unit: png.readUInt8(offset + 16),
      };
    }
    offset += 12 + length;
  }
  return null;
}

async function generateDmgBackground(): Promise<void> {
  const root = path.resolve(import.meta.dirname, '../..');
  const macConfigRaw = await readFile(path.join(root, 'src-tauri/tauri.macos.conf.json'), 'utf8');
  const macConfig = JSON.parse(macConfigRaw) as {
    bundle?: { macOS?: { dmg?: MacDmgConfig } };
  };
  const dmg = macConfig.bundle?.macOS?.dmg;
  if (!dmg) {
    throw new Error('Missing bundle.macOS.dmg in src-tauri/tauri.macos.conf.json');
  }

  const width = dmg.windowSize.width;
  const contentHeight = dmg.windowSize.height - MACOS_TITLEBAR_HEIGHT;
  const seamX = Math.round((dmg.appPosition.x + dmg.applicationFolderPosition.x) / 2);
  const arrowY = Math.round((dmg.appPosition.y + dmg.applicationFolderPosition.y) / 2);
  // Finder places 16pt icon labels ~68..94pt below the 128pt icon center.
  const appLabelPlateTop = dmg.appPosition.y + 66;
  const appsLabelPlateTop = dmg.applicationFolderPosition.y + 66;
  const footerHeight = 52;
  const stageHeight = contentHeight - footerHeight;

  const siteCss = await readFile(path.join(root, 'site/styles.css'), 'utf8');
  let fonts = siteCss.match(/@font-face \{[\s\S]*?\n\}/g)?.join('\n');
  if (!fonts) {
    throw new Error('No @font-face rules found in site/styles.css');
  }
  for (const match of fonts.matchAll(/url\('([^']+)'\)/g)) {
    const fontData = await readFile(path.join(root, 'site', match[1]!));
    fonts = fonts.replace(match[0], `url(data:font/woff2;base64,${fontData.toString('base64')})`);
  }

  const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
${fonts}
* {
  margin: 0;
  padding: 0;
  box-sizing: border-box;
}
html, body {
  width: ${width}px;
  height: ${contentHeight}px;
  overflow: hidden;
  background: #141312;
  font-family: 'Albert Sans', -apple-system, BlinkMacSystemFont, sans-serif;
  -webkit-font-smoothing: antialiased;
}
.canvas {
  position: relative;
  width: ${width}px;
  height: ${contentHeight}px;
  display: flex;
  flex-direction: column;
}
.stage {
  position: relative;
  width: ${width}px;
  height: ${stageHeight}px;
  display: flex;
}
.pane-source {
  width: ${seamX}px;
  height: 100%;
  background: #141312;
}
.pane-dest {
  flex: 1;
  height: 100%;
  background: #1b1917;
  border-left: 1px solid #2b2723;
}
.transfer-disc {
  position: absolute;
  left: ${seamX + 0.5}px;
  top: ${arrowY}px;
  transform: translate(-50%, -50%);
  width: 54px;
  height: 54px;
  border-radius: 50%;
  background: #2e211b;
  border: 1px solid #6b4636;
  display: flex;
  align-items: center;
  justify-content: center;
}
.transfer-disc svg {
  width: 24px;
  height: 24px;
  display: block;
}
.label-plate {
  position: absolute;
  transform: translateX(-50%);
  width: 180px;
  height: 34px;
  border-radius: 7px;
  background: #d8d2c9;
}
.footer {
  height: ${footerHeight}px;
  width: 100%;
  background: #1c1a17;
  border-top: 1px solid #2b2723;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0 28px;
}
.instruction {
  font-size: 14px;
  line-height: 1;
  font-weight: 500;
  letter-spacing: -0.005em;
  color: #a8a29a;
}
.instruction strong {
  font-weight: 600;
  color: #f3eee7;
}
</style>
</head>
<body>
  <div class="canvas">
    <div class="stage">
      <div class="pane-source"></div>
      <div class="pane-dest"></div>
      <div class="transfer-disc">
        <svg viewBox="0 0 24 24" fill="none" stroke="#ff9d72" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M4.5 12h15" />
          <path d="M13.5 6l6 6-6 6" />
        </svg>
      </div>
      <div class="label-plate" style="left: ${dmg.appPosition.x}px; top: ${appLabelPlateTop}px;"></div>
      <div class="label-plate" style="left: ${dmg.applicationFolderPosition.x}px; top: ${appsLabelPlateTop}px;"></div>
    </div>
    <div class="footer">
      <p class="instruction">Drag <strong>FTPeach</strong> into <strong>Applications</strong> to install</p>
    </div>
  </div>
</body>
</html>`;

  const outputPath = path.join(root, 'src-tauri', dmg.background ?? 'installer/dmg-background.png');

  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({
      viewport: { width, height: contentHeight },
      deviceScaleFactor: RETINA_SCALE,
    });
    await page.setContent(html);
    await page.evaluate(() => document.fonts.ready);
    const rawPng = await page.screenshot({ type: 'png' });
    const retinaPng = setPngPhysPixelsPerMeter(rawPng, RETINA_PHYS_PIXELS_PER_METER);
    await writeFile(outputPath, retinaPng);
    console.log(
      `Wrote ${path.relative(root, outputPath)} (${width * RETINA_SCALE}x${contentHeight * RETINA_SCALE} px, ${RETINA_PHYS_PIXELS_PER_METER} px/m)`,
    );
  } finally {
    await browser.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await generateDmgBackground();
}
