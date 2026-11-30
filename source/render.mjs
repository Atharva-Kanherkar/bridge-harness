import { chromium } from '/Users/atharva/node_modules/playwright/index.mjs';
import { readdirSync } from 'node:fs';
const b = await chromium.launch();
const p = await b.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
for (const f of readdirSync('/tmp/redesign/mock').filter(f => f.endsWith('.html')).sort()) {
  await p.goto('file:///tmp/redesign/mock/' + f); await p.evaluate(() => document.fonts.ready); await p.waitForTimeout(200);
  await p.screenshot({ path: '/tmp/redesign/mock/' + f.replace('.html', '.png') });
}
await b.close();
