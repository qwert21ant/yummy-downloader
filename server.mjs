import { createServer } from 'node:http';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, rename, unlink, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';

const run = promisify(execFile);
const root = fileURLToPath(new URL('.', import.meta.url));
const folder = resolve(root, 'downloads');
const port = Number(process.env.PORT || 4173);
const bundled = process.env.BUNDLED_CHROMIUM === '1';
const localPort = Number(process.env.HOST_PORT || port);
const catalog = new Map();
const jobs = new Map();
const image = 'mcr.microsoft.com/playwright:v1.49.0-noble';
await mkdir(folder, { recursive: true });

async function api(path) {
  const headers = process.env.YANI_TOKEN ? { 'X-Application': process.env.YANI_TOKEN } : {};
  const response = await fetch('https://api.yani.tv/anime/' + path, { headers, signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error(`YummyAnime вернул HTTP ${response.status}.`);
  const { response: data } = await response.json();
  return data;
}

function slugFrom(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('Вставьте полный URL страницы аниме.'); }
  const match = url.pathname.match(/^\/catalog\/item\/([a-z0-9-]+)\/?$/i);
  if (url.protocol !== 'https:' || !/^(?:ru\.)?(?:yummyani\.me|yani\.tv)$/.test(url.hostname) || !match) {
    throw new Error('Вставьте ссылку на страницу аниме YummyAnime.');
  }
  return match[1];
}

async function loadCatalog(value) {
  const slug = slugFrom(value);
  const anime = await api(slug);
  if (!anime?.anime_id) throw new Error('Аниме не найдено.');
  const videos = await api(`${anime.anime_id}/videos`);
  if (!Array.isArray(videos)) throw new Error('Список серий недоступен.');
  const rows = videos.flatMap(video => {
    try {
      const iframe = new URL(video.iframe_url, 'https://ru.yummyani.me');
      const player = video.data?.player?.replace(/^Плеер /, '') || 'Другой';
      const supported = (player === 'Alloha' && iframe.origin === 'https://alloha.yani.tv')
        || (player === 'CVH' && iframe.origin === 'https://ru.yummyani.me' && iframe.pathname === '/iframeCVH.html');
      return [{ id: String(video.video_id), episode: String(video.number), player, supported, dub: video.data?.dubbing?.replace(/^Озвучка /, '') || 'Без названия', duration: video.duration, iframe: iframe.href }];
    } catch { return []; }
  }).sort((a, b) => String(a.episode).localeCompare(String(b.episode), 'ru', { numeric: true }) || a.dub.localeCompare(b.dub, 'ru'));
  const id = randomUUID();
  catalog.set(id, { slug, rows });
  return {
    id, title: anime.title,
    poster: anime.poster?.medium ? new URL(anime.poster.medium, 'https://static.yani.tv').href : null,
    rows: rows.map(({ id, episode, dub, player, supported }) => ({ id, episode, dub, player, supported }))
  };
}

function streamOptions({ manifest, url, headers, height, label }) {
  if (!manifest) return [{ url, headers, height, label }];
  const rows = manifest.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const options = rows.flatMap((line, index) => {
    if (!line.startsWith('#EXT-X-STREAM-INF:') || !rows[index + 1] || rows[index + 1].startsWith('#')) return [];
    const resolution = line.match(/RESOLUTION=(\d+x\d+)/)?.[1];
    const codecs = line.match(/CODECS="([^"]+)"/)?.[1]?.split(',') || [];
    const names = codecs.map(codec => {
      const prefix = codec.split('.')[0];
      return { avc1: 'H.264', hvc1: 'HEVC', hev1: 'HEVC', av01: 'AV1', vp09: 'VP9', mp4a: 'AAC' }[prefix] || prefix;
    });
    return [{ url: new URL(rows[index + 1], url).href, height: Number(resolution?.split('x')[1]) || 0, headers, label: [resolution, ...names].filter(Boolean).join(' / ') || 'Качество плеера' }];
  });
  if (options.length === 1) options[0].url = url;
  return options.length ? options : [{ url, headers, height: 0, label: 'Качество плеера' }];
}

const streams = new Map();
let queue = Promise.resolve();
async function inspect({ catalogId, videoId }) {
  const entry = catalog.get(catalogId);
  const video = entry?.rows.find(row => row.id === videoId);
  if (!video?.supported) throw new Error('Выберите серию в поддерживаемом плеере.');
  let result;
  try {
    const args = [
      'resolve.mjs', `https://ru.yummyani.me/catalog/item/${entry.slug}`, video.iframe, video.player
    ];
    const options = { cwd: root, timeout: 35000 };
    const { stdout } = bundled
      ? await run(process.execPath, args, options)
      : await run('docker', [
        'run', '--rm', '--init', '--network', 'host', '--ipc', 'host',
        '-v', `${root}:/app:ro`, '-w', '/app', image, 'node', ...args
      ], options);
    result = JSON.parse(stdout);
  } catch (error) {
    throw new Error(error.stderr?.includes('STREAM_UNAVAILABLE')
      ? `${video.player} не вернул поток. Попробуйте другую озвучку или плеер.`
      : bundled ? 'Не удалось запустить Chromium в контейнере.'
        : 'Не удалось запустить Chromium. Проверьте Docker и выполните npm ci.');
  }
  const unique = new Map(result.flatMap(streamOptions).map(option => [option.label, option]));
  const options = [...unique.values()].sort((a, b) => b.height - a.height);
  const id = randomUUID();
  streams.set(id, { options, video, catalogId, slug: entry.slug });
  const expiry = setTimeout(() => streams.delete(id), 10 * 60 * 1000);
  expiry.unref();
  return { id, options: options.map(({ label }, index) => ({ label, index })) };
}

function makeJob(stream, video = stream.video) {
  const id = randomUUID();
  const episode = video.episode.replace(/[^a-z0-9.-]/gi, '_');
  const filename = `${stream.slug}-e${episode}-${id.slice(0, 6)}.mp4`;
  const file = resolve(folder, filename);
  const job = { id, filename, file, status: 'queued', seconds: 0, duration: video.duration };
  jobs.set(id, job);
  return job;
}

function download({ catalogId, streamId, index, lastEpisode }) {
  const stream = streams.get(streamId);
  catalogId ??= stream?.catalogId;
  const option = stream?.options[index];
  const entry = catalog.get(catalogId);
  if (!option || !entry || stream.catalogId !== catalogId) throw new Error('Обновите список доступных форматов.');
  const rows = new Map();
  for (const row of entry.rows) {
    if (row.supported && row.player === stream.video.player && row.dub === stream.video.dub && !rows.has(row.episode)) {
      rows.set(row.episode, row);
    }
  }
  const episodes = [...rows.keys()];
  const first = episodes.indexOf(stream.video.episode);
  const last = lastEpisode === undefined ? first : episodes.indexOf(lastEpisode);
  if (last < first) throw new Error('Выберите корректный диапазон серий.');
  const pending = episodes.slice(first, last + 1).map(episode => {
    const video = episode === stream.video.episode ? stream.video : rows.get(episode);
    return { job: makeJob(stream, video), video };
  });
  queue = queue.then(async () => {
    for (const { job, video } of pending) {
      try {
        job.status = 'checking';
        const fresh = await inspect({ catalogId, videoId: video.id });
        const available = streams.get(fresh.id).options;
        streams.delete(fresh.id);
        const matching = available.find(item => item.label === option.label);
        if (!matching) throw new Error('Выбранный формат недоступен для этой серии.');
        await saveVideo(job, matching, video.player);
      } catch (error) {
        job.status = 'error';
        job.message = error.message;
      }
    }
  });
  return { id: pending[0].job.id, jobs: pending.map(({ job, video }) => ({ id: job.id, episode: video.episode })) };
}

function saveVideo(job, option, player) {
  job.status = 'running';
  const file = job.file;
  const partial = file + '.part';
  const headers = player === 'Alloha'
    ? { referer: 'https://alloha.yani.tv/', origin: 'https://alloha.yani.tv', ...option.headers }
    : option.headers;
  const args = [
    '-nostdin', '-hide_banner', '-loglevel', 'error', '-progress', 'pipe:1', '-nostats',
    '-rw_timeout', '30000000', '-user_agent', headers['user-agent'] || 'Mozilla/5.0',
    ...(headers.referer ? ['-referer', headers.referer] : []),
    ...(headers.origin ? ['-headers', `Origin: ${headers.origin}\r\n`] : []),
    '-i', option.url, '-map', '0:v:0', '-map', '0:a:0?', '-c', 'copy',
    '-movflags', '+faststart', '-f', 'mp4', partial
  ];
  const process = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  let errorText = '';
  process.stdout.on('data', chunk => {
    output += chunk.toString();
    const lines = output.split('\n');
    output = lines.pop();
    for (const line of lines) {
      if (line.startsWith('out_time_us=')) job.seconds = Number(line.slice(12)) / 1e6 || job.seconds;
    }
  });
  process.stderr.on('data', chunk => { errorText = (errorText + chunk).slice(-4096); });
  process.once('error', error => { errorText = error.message; });
  return new Promise(done => process.once('close', async code => {
    try {
      if (code !== 0) throw new Error('ffmpeg');
      await rename(partial, file);
      job.status = 'done';
    } catch {
      await unlink(partial).catch(() => {});
      job.status = 'error';
      job.message = /403|404/.test(errorText) ? 'Ссылка на поток недоступна. Проверьте форматы ещё раз.' : 'Не удалось сохранить видео. Проверьте ffmpeg и соединение.';
    }
    done();
  }));
}

const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/style.css', ['style.css', 'text/css']],
  ['/app.js', ['app.js', 'text/javascript']]
]);

function json(res, code, data) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

async function body(req) {
  let content = '';
  for await (const chunk of req) {
    content += chunk;
    if (content.length > 8192) throw new Error('Запрос слишком большой.');
  }
  return JSON.parse(content);
}

createServer(async (req, res) => {
  const path = req.url.split('?')[0];
  try {
    if (![`127.0.0.1:${localPort}`, `localhost:${localPort}`].includes(req.headers.host)) return json(res, 403, { error: 'Откройте локальный адрес приложения.' });
    if (req.method === 'GET' && assets.has(path)) {
      const [name, type] = assets.get(path);
      const data = await readFile(resolve(root, 'public', name));
      res.writeHead(200, { 'Content-Type': type + '; charset=utf-8' });
      return res.end(data);
    }
    if (req.method === 'POST' && req.headers['content-type'] === 'application/json') {
      if (path === '/api/catalog') return json(res, 200, await loadCatalog((await body(req)).url));
      if (path === '/api/formats') return json(res, 200, await inspect(await body(req)));
      if (path === '/api/download') return json(res, 202, download(await body(req)));
    }
    const match = path.match(/^\/api\/jobs\/([a-f0-9-]+)(\/file)?$/);
    if (req.method === 'GET' && match && jobs.has(match[1])) {
      const { file, ...job } = jobs.get(match[1]);
      if (!match[2]) return json(res, 200, job);
      if (job.status !== 'done') return json(res, 409, { error: 'Файл ещё готовится.' });
      const info = await stat(file);
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': info.size, 'Content-Disposition': `attachment; filename="${job.filename}"` });
      return await pipeline(createReadStream(file), res);
    }
    json(res, 404, { error: 'Страница не найдена.' });
  } catch (error) {
    if (!res.headersSent) json(res, 400, { error: error.message });
    else res.destroy();
  }
}).listen(port, bundled ? '0.0.0.0' : '127.0.0.1', () => console.log(`http://localhost:${localPort}`));
