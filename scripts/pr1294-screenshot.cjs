const { chromium } = require(process.argv[2]);
(async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, colorScheme: 'dark' });
    await page.addInitScript(() => localStorage.setItem('bridge.theme', 'dark'));
    await page.goto('http://127.0.0.1:1420/', { waitUntil: 'domcontentloaded' });
    const chats = page.locator('button[data-tip*=" — "]');
    await chats.first().waitFor({ timeout: 90000 });
    const review = page.getByRole('button', { name: /^Review this chat's changes in \d+ files?$/ });
    for (let index = 0; index < await chats.count(); index++) {
      await chats.nth(index).click();
      if (await review.first().isVisible({ timeout: 600 }).catch(() => false)) break;
    }
    await review.first().click();
    const push = page.getByRole('button', { name: 'Push', exact: true });
    if (await push.isEnabled()) {
      await push.click();
      await page.getByRole('button', { name: 'Confirm push', exact: true }).waitFor();
    } else {
      await page.getByRole('button', { name: 'All uncommitted', exact: true }).click();
      await page.getByRole('button', { name: 'All uncommitted', exact: true }).waitFor();
    }
    await page.screenshot({ path: process.argv[3], animations: 'disabled' });
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
