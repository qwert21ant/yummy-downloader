import { chromium } from 'playwright';

const [pageUrl, iframeUrl] = process.argv.slice(2);
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  await page.route(pageUrl, route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Alloha</title>' }));
  await page.goto(pageUrl);
  const matchesManifest = response => {
    const url = new URL(response.url());
    return response.ok() && url.hostname.endsWith('.userplay.live') && url.pathname.endsWith('/master.m3u8');
  };
  const responses = new Map();
  page.on('response', response => {
    if (matchesManifest(response)) responses.set(response.url(), response);
  });
  const manifest = page.waitForResponse(matchesManifest, { timeout: 25000 });
  await page.evaluate(src => {
    const frame = document.createElement('iframe');
    frame.allow = 'autoplay; fullscreen';
    frame.src = src;
    document.body.append(frame);
  }, iframeUrl);
  await manifest;
  await new Promise(resolve => setTimeout(resolve, 2500));
  const results = await Promise.allSettled([...responses.values()].map(async response => ({
    url: response.url(),
    manifest: await response.text(),
    headers: await response.request().allHeaders()
  })));
  const available = results.flatMap(result => result.status === 'fulfilled' ? [result.value] : []);
  if (!available.length) throw new Error('HLS');
  console.log(JSON.stringify(available));
} catch {
  console.error('Alloha не вернул HLS-плейлист. Попробуйте другую озвучку или повторите запрос.');
  process.exitCode = 1;
} finally {
  await browser.close();
}
