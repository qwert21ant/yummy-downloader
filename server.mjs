import { createServer } from 'node:http';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, readdir, writeFile, rename, unlink, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';

const run = promisify(execFile);
const root = fileURLToPath(new URL('.', import.meta.url));
const folder = resolve(root, 'downloads');
const converted = resolve(folder, 'converted');
const port = Number(process.env.PORT || 4173);
const bundled = process.env.BUNDLED_CHROMIUM === '1';
const localPort = Number(process.env.HOST_PORT || port);
const catalog = new Map();
const jobs = new Map();
const image = 'mcr.microsoft.com/playwright:v1.49.0-noble';
await mkdir(converted, { recursive: true });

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
  catalog.set(id, { slug, title: anime.title, rows });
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
  streams.set(id, { options, video, catalogId, slug: entry.slug, title: entry.title });
  const expiry = setTimeout(() => streams.delete(id), 10 * 60 * 1000);
  expiry.unref();
  return { id, options: options.map(({ label }, index) => ({ label, index })) };
}

function makeJob(stream, video = stream.video) {
  const id = randomUUID();
  const episode = video.episode.replace(/[^a-z0-9.-]/gi, '_');
  const filename = `${stream.slug}-e${episode}-${id.slice(0, 6)}.mp4`;
  const file = resolve(folder, filename);
  const metadata = { title: stream.title, episode: video.episode, dub: video.dub, player: video.player };
  const job = { id, filename, file, caption: `${stream.title}, серия ${video.episode}, ${video.dub} (${video.player})`, status: 'queued', seconds: 0, duration: video.duration, kind: 'download', metadata };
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
  const headers = player === 'Alloha'
    ? { referer: 'https://alloha.yani.tv/', origin: 'https://alloha.yani.tv', ...option.headers }
    : option.headers;
  const args = [
    '-rw_timeout', '30000000', '-user_agent', headers['user-agent'] || 'Mozilla/5.0',
    ...(headers.referer ? ['-referer', headers.referer] : []),
    ...(headers.origin ? ['-headers', `Origin: ${headers.origin}\r\n`] : []),
    '-i', option.url, '-map', '0:v:0', '-map', '0:a:0?', '-c', 'copy',
    '-movflags', '+faststart', '-f', 'mp4'
  ];
  return runFfmpeg(job, args);
}

function runFfmpeg(job, args) {
  job.status = 'running';
  const partial = job.file + '.part';
  const command = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-progress', 'pipe:1', '-nostats', ...args, partial];
  const process = spawn('ffmpeg', command, { stdio: ['ignore', 'pipe', 'pipe'] });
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
      await rename(partial, job.file);
      if (job.metadata) {
        await writeFile(job.file + '.json', JSON.stringify(job.metadata)).catch(() => {});
      }
      job.status = 'done';
    } catch {
      await unlink(partial).catch(() => {});
      job.status = 'error';
      job.message = job.kind === 'convert' ? 'Не удалось перекодировать файл. Проверьте исходное видео и настройки.'
        : /403|404/.test(errorText) ? 'Ссылка на поток недоступна. Проверьте форматы ещё раз.' : 'Не удалось сохранить видео. Проверьте ffmpeg и соединение.';
    }
    done();
  }));
}

async function libraryFiles(directory, extensions) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = await Promise.all(entries.filter(entry =>
    entry.isFile() && extensions.some(extension => entry.name.toLowerCase().endsWith(extension))
  ).map(async entry => {
    const file = resolve(directory, entry.name);
    const info = await stat(file).catch(() => null);
    if (!info) return null;
    const metadata = await readFile(file + '.json', 'utf8').then(JSON.parse).catch(() => null);
    return { name: entry.name, size: info.size, modified: info.mtime.toISOString(), metadata };
  }));
  return files.filter(Boolean).sort((a, b) => b.modified.localeCompare(a.modified));
}

function integer(value, min, max, label) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${label}: допустимо от ${min} до ${max}.`);
  }
  return value;
}

let conversionQueue = Promise.resolve();
async function convert({ files, settings }) {
  if (!Array.isArray(files) || !files.length || files.length > 200) {
    throw new Error('Выберите от 1 до 200 исходных файлов.');
  }
  const originals = new Map((await libraryFiles(folder, ['.mp4'])).map(file => [file.name, file]));
  if (!files.every(name => originals.has(name))) throw new Error('Один из исходных файлов недоступен. Обновите библиотеку.');

  const { codec, container, channels, width, height, videoRate, audioRate, sampleRate } = settings || {};
  if (!['mpeg4', 'libx264'].includes(codec) || !['mp4', 'avi'].includes(container) || ![1, 2].includes(channels)
      || ![44100, 48000].includes(sampleRate)) throw new Error('Выберите допустимый формат видео и звука.');
  if (container === 'avi' && codec !== 'mpeg4') throw new Error('Для AVI выберите MPEG-4 Part 2.');
  integer(width, 16, 3840, 'Ширина');
  integer(height, 16, 2160, 'Высота');
  if (width % 2 || height % 2) throw new Error('Ширина и высота должны быть чётными.');
  integer(videoRate, 64, 20000, 'Битрейт видео');
  integer(audioRate, 32, 320, 'Битрейт звука');

  const pending = [...new Set(files)].map(name => {
    const id = randomUUID();
    const base = name.slice(0, -4).replace(/[^a-z0-9_.-]/gi, '_').slice(0, 140);
    const filename = `${base}-${width}x${height}-${channels === 1 ? 'mono' : 'stereo'}-${id.slice(0, 8)}.${container}`;
    const caption = `Перекодирование: ${name}`;
    const job = { id, filename, caption, kind: 'convert', file: resolve(converted, filename), status: 'queued', seconds: 0 };
    jobs.set(id, job);
    return { job, input: resolve(folder, name) };
  });
  conversionQueue = conversionQueue.then(async () => {
    for (const { job, input } of pending) {
      const { stdout } = await run('ffprobe', [
        '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', input
      ], { timeout: 8000 }).catch(() => ({ stdout: '' }));
      job.duration = Number(stdout) || undefined;
      const filter = `scale=${width}:${height}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1`;
      await runFfmpeg(job, [
        '-i', input, '-map', '0:v:0', '-map', '0:a:0?', '-vf', filter,
        '-c:v', codec, '-pix_fmt', 'yuv420p', '-b:v', `${videoRate}k`,
        '-c:a', container === 'avi' ? 'libmp3lame' : 'aac', '-ac', String(channels), '-ar', String(sampleRate), '-b:a', `${audioRate}k`,
        ...(container === 'avi' ? ['-vtag', 'XVID'] : ['-movflags', '+faststart']),
        '-f', container
      ]);
    }
  });
  return { jobs: pending.map(({ job }) => ({ id: job.id, caption: job.caption })) };
}

async function sendFile(res, file, name) {
  const info = await stat(file);
  const type = name.toLowerCase().endsWith('.avi') ? 'video/x-msvideo' : 'video/mp4';
  const encoded = encodeURIComponent(name).replace(/['()*]/g, char => '%' + char.charCodeAt(0).toString(16));
  res.writeHead(200, {
    'Content-Type': type, 'Content-Length': info.size,
    'Content-Disposition': `attachment; filename="episode.${type === 'video/mp4' ? 'mp4' : 'avi'}"; filename*=UTF-8''${encoded}`
  });
  await pipeline(createReadStream(file), res);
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
    if (content.length > 65536) throw new Error('Запрос слишком большой.');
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
    if (req.method === 'GET' && path === '/api/library') {
      return json(res, 200, {
        originals: await libraryFiles(folder, ['.mp4']),
        converted: await libraryFiles(converted, ['.mp4', '.avi'])
      });
    }
    if (req.method === 'GET' && path === '/api/jobs') {
      return json(res, 200, [...jobs.values()].filter(job => !['done', 'error'].includes(job.status))
        .map(({ id, caption }) => ({ id, caption })));
    }
    const libraryMatch = path.match(/^\/api\/library\/(originals|converted)\/([^/]+)$/);
    if (req.method === 'GET' && libraryMatch) {
      const output = libraryMatch[1] === 'converted';
      const directory = output ? converted : folder;
      const name = decodeURIComponent(libraryMatch[2]);
      const files = await libraryFiles(directory, output ? ['.mp4', '.avi'] : ['.mp4']);
      if (!files.some(file => file.name === name)) return json(res, 404, { error: 'Файл не найден.' });
      return await sendFile(res, resolve(directory, name), name);
    }
    if (req.method === 'POST' && req.headers['content-type'] === 'application/json') {
      if (path === '/api/catalog') return json(res, 200, await loadCatalog((await body(req)).url));
      if (path === '/api/formats') return json(res, 200, await inspect(await body(req)));
      if (path === '/api/convert') return json(res, 202, await convert(await body(req)));
      if (path === '/api/download') return json(res, 202, download(await body(req)));
    }
    const match = path.match(/^\/api\/jobs\/([a-f0-9-]+)(\/file)?$/);
    if (req.method === 'GET' && match && jobs.has(match[1])) {
      const { file, ...job } = jobs.get(match[1]);
      if (!match[2]) return json(res, 200, job);
      if (job.status !== 'done') return json(res, 409, { error: 'Файл ещё готовится.' });
      return await sendFile(res, file, job.filename);
    }
    json(res, 404, { error: 'Страница не найдена.' });
  } catch (error) {
    if (!res.headersSent) json(res, 400, { error: error.message });
    else res.destroy();
  }
}).listen(port, bundled ? '0.0.0.0' : '127.0.0.1', () => console.log(`http://localhost:${localPort}`));
