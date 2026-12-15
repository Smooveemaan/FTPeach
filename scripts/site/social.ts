/* global document */
// Draws the link previews: site/images/og.jpg (1200x630), which the website
// names as its Open Graph image, assets/github-social.jpg (1280x640), uploaded
// by hand in the repository's Settings > Social preview, and
// site/images/search-thumb.jpg (1200x1200), the square search-result thumbnail.
// All use the website's own fonts and dark colours and the app's own dark
// screenshot. `npm run site:social` redraws them after the headline, fonts or
// icon change.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';

const root = path.resolve(import.meta.dirname, '../..');
const site = await readFile(path.join(root, 'site/styles.css'), 'utf8');
let fonts = site.match(/@font-face \{[\s\S]*?\n\}/g)?.join('\n');
if (!fonts) throw new Error('No @font-face rules found in site/styles.css');
for (const match of fonts.matchAll(/url\('([^']+)'\)/g)) {
  const data = await readFile(path.join(root, 'site', match[1]!));
  fonts = fonts.replace(match[0], `url(data:font/woff2;base64,${data.toString('base64')})`);
}
const icon = (await readFile(path.join(root, 'src-tauri/icons/128x128@2x.png'))).toString('base64');
const grain =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='160' height='160'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='.85' numOctaves='3' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)'/%3E%3C/svg%3E";

const shot = (await readFile(path.join(root, 'assets/screenshots/ftpeach-dark.png'))).toString(
  'base64',
);

// The home page's dark theme and first screen: single-line headline above both file panes.
const page = `<!doctype html><html><head><meta charset="utf-8"><style>
${fonts}
* { margin: 0; box-sizing: border-box; }
html, body { width: 100%; height: 100%; }
body {
  background: #12100e; color: #f2efe9; font-family: 'Albert Sans', sans-serif;
  position: relative; overflow: hidden; -webkit-font-smoothing: antialiased;
  padding: 38px 64px 0; display: flex; flex-direction: column;
}
body::after {
  content: ''; position: absolute; inset: 0; opacity: 0.055; mix-blend-mode: screen;
  background-image: url("${grain}"); pointer-events: none;
}
.top {
  display: flex; align-items: center; justify-content: space-between;
}
.brand {
  display: flex; align-items: center; gap: 12px;
  font: 650 28px/1 'Albert Sans', sans-serif; letter-spacing: -0.015em;
}
.brand img { width: 40px; height: 40px; }
.meta {
  font-size: 18px; color: #a8a29a; letter-spacing: -0.01em;
}
h1 {
  margin-top: 22px; font: 650 78px/1 'Albert Sans', sans-serif;
  letter-spacing: -0.048em; white-space: nowrap;
}
.sub {
  margin-top: 12px; font-size: 22px; line-height: 1.35; color: #a8a29a;
}
.stage {
  margin-top: 24px; flex: 1; min-height: 0; position: relative;
  border-radius: 12px 12px 0 0; overflow: hidden; background: #1a1815;
  box-shadow: 0 18px 54px rgba(0, 0, 0, 0.58), 0 0 0 1px rgba(242, 239, 233, 0.09);
}
.stage img {
  display: block; width: 100%; height: auto;
  transform: scale(1.003); transform-origin: top center;
}
</style></head><body>
<div class="top">
  <div class="brand"><img src="data:image/png;base64,${icon}" alt="">FTPeach</div>
  <div class="meta">Free &amp; open source · Apache-2.0</div>
</div>
<h1>A proper FTP client</h1>
<p class="sub">FTP, FTPS, SFTP and WebDAV for Windows, macOS and Linux</p>
<div class="stage"><img src="data:image/png;base64,${shot}" alt=""></div>
</body></html>`;

// Square search-result thumbnail: edge-to-edge dimmed dark UI with the peach centred over it so it stays legible at 92x92.
const searchThumb = `<!doctype html><html><head><meta charset="utf-8"><style>
* { margin: 0; box-sizing: border-box; }
html, body { width: 100%; height: 100%; overflow: hidden; }
body {
  position: relative; background: #12100e; display: grid; place-items: center;
}
.ui-bg {
  position: absolute; top: -102px; left: -4px; width: 176%; height: auto;
  filter: brightness(0.70) contrast(1.08) saturate(0.96);
}
.vignette {
  position: absolute; inset: 0;
  background:
    radial-gradient(circle at 50% 50%, rgba(18, 16, 14, 0.54) 0%, rgba(18, 16, 14, 0.22) 42%, rgba(12, 10, 9, 0.52) 100%),
    radial-gradient(circle at 50% 48%, rgba(255, 150, 102, 0.24) 0%, rgba(255, 150, 102, 0.06) 36%, transparent 62%);
}
.frame {
  position: absolute; inset: 0;
  box-shadow: inset 0 0 0 12px rgba(242, 239, 233, 0.05);
}
.grain {
  position: absolute; inset: 0; opacity: 0.05; mix-blend-mode: screen;
  background-image: url("${grain}");
}
.peach {
  position: relative; z-index: 2; width: 670px; height: 670px; object-fit: contain;
  transform: translateY(-6px);
  filter:
    drop-shadow(0 28px 46px rgba(0, 0, 0, 0.78))
    drop-shadow(0 0 42px rgba(255, 150, 102, 0.24));
}
</style></head><body>
<img class="ui-bg" src="data:image/png;base64,${shot}" alt="">
<div class="vignette"></div>
<div class="frame"></div>
<div class="grain"></div>
<img class="peach" src="data:image/png;base64,${icon}" alt="">
</body></html>`;

const favicon192 = `<!doctype html><html><head><meta charset="utf-8"><style>
* { margin: 0; box-sizing: border-box; }
html, body { width: 100%; height: 100%; background: transparent; display: grid; place-items: center; overflow: hidden; }
img { width: 138px; height: 138px; object-fit: contain; display: block; }
</style></head><body>
<img src="data:image/png;base64,${icon}" alt="">
</body></html>`;

const browser = await chromium.launch();
try {
  for (const [target, width, height, html, quality] of [
    ['site/images/og.jpg', 1200, 630, page, 88],
    ['assets/github-social.jpg', 1280, 640, page, 88],
    ['site/images/search-thumb.jpg', 1200, 1200, searchThumb, 90],
  ] as const) {
    const tab = await browser.newPage({ viewport: { width, height } });
    await tab.setContent(html);
    await tab.evaluate(() => document.fonts.ready);
    await tab.screenshot({
      path: path.join(root, target),
      type: 'jpeg',
      quality,
    });
    console.log(`Wrote ${target}`);
  }
  const favTab = await browser.newPage({ viewport: { width: 192, height: 192 } });
  await favTab.setContent(favicon192);
  await favTab.screenshot({
    path: path.join(root, 'site/images/favicon-192.png'),
    type: 'png',
    omitBackground: true,
  });
  console.log('Wrote site/images/favicon-192.png');
} finally {
  await browser.close();
}
