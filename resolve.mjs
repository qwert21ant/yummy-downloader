import { chromium } from 'playwright';

const [pageUrl, iframeUrl, player] = process.argv.slice(2);
const browser = await chromium.launch();

async function cvhSources(response) {
  const { sources } = await response.json();
  const requestHeaders = await response.request().allHeaders();
  const headers = { 'user-agent': requestHeaders['user-agent'], referer: 'https://player.cdnvideohub.com/' };
  const qualities = {
    mpeg4kUrl: 2160, mpeg2kUrl: 1440, mpegQhdUrl: 1440,
    mpegFullHdUrl: 1080, mpegHighUrl: 720, mpegMediumUrl: 480,
    mpegLowUrl: 360, mpegLowestUrl: 240, mpegTinyUrl: 144
  };
  const options = Object.entries(qualities).flatMap(([key, height]) => {
    if (!sources?.[key]) return [];
    const url = new URL(sources[key], response.url());
    if (url.protocol !== 'https:' || !url.hostname.endsWith('.okcdn.ru')) return [];
    return [{ url: url.href, height, headers, label: `${height}p / MP4` }];
  });
  const checked = await Promise.allSettled(options.map(async option => {
    const result = await fetch(option.url, {
      headers: { ...headers, Range: 'bytes=0-31' },
      signal: AbortSignal.timeout(5000)
    });
    await result.body?.cancel();
    return result.ok && result.headers.get('content-type')?.startsWith('video/') ? option : null;
  }));
  return checked.flatMap(result => result.status === 'fulfilled' && result.value ? [result.value] : []);
}

try {
  const page = await browser.newPage();
  await page.route(pageUrl, route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Плеер</title>' }));
  await page.goto(pageUrl);
  const matches = response => {
    const url = new URL(response.url());
    if (!response.ok() || response.request().method() === 'OPTIONS') return false;
    if (player === 'CVH') return url.hostname === 'plapi.cdnvideohub.com' && url.pathname.startsWith('/api/v1/player/sv/video/');
    return url.hostname.endsWith('.userplay.live') && url.pathname.endsWith('/master.m3u8');
  };
  const responses = new Map();
  page.on('response', response => {
    if (matches(response)) responses.set(response.url(), response);
  });
  const first = page.waitForResponse(matches, { timeout: 24000 });
  await page.evaluate(src => {
    const frame = document.createElement('iframe');
    frame.allow = 'autoplay; fullscreen';
    frame.width = 900;
    frame.height = 600;
    frame.src = src;
    document.body.append(frame);
  }, iframeUrl);
  const response = await first;
  let available;
  if (player === 'CVH') {
    available = await cvhSources(response);
  } else {
    await new Promise(resolve => setTimeout(resolve, 2500));
    const results = await Promise.allSettled([...responses.values()].map(async item => ({
      url: item.url(),
      manifest: await item.text(),
      headers: await item.request().allHeaders()
    })));
    available = results.flatMap(result => result.status === 'fulfilled' ? [result.value] : []);
  }
  if (!available.length) throw new Error('Нет форматов');
  console.log(JSON.stringify(available));
} catch {
  console.error('STREAM_UNAVAILABLE');
  process.exitCode = 1;
} finally {
  await browser.close();
}
