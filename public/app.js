const el = id => document.getElementById(id);
let selected;
let formats;
let revision = 0;

async function request(path, data) {
  const options = data === undefined ? {} : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data)
  };
  const response = await fetch('/api/' + path, options);
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}

function notice(message = '', error = false) {
  el('notice').textContent = message;
  el('notice').hidden = !message;
  el('notice').classList.toggle('error', error);
}

function options(id, rows, value, label) {
  el(id).replaceChildren(...rows.map(row => new Option(label(row), value(row))));
}

function invalidateFormats() {
  revision++;
  formats = undefined;
  el('download').hidden = true;
  notice();
}

function groupBy(rows, key) {
  const groups = new Map();
  for (const row of rows) {
    const name = row[key];
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(row);
  }
  return groups;
}

const countEpisodes = rows => new Set(rows.map(row => row.episode)).size;
let players = new Map();
let voices = new Map();
let episodes = [];

function renderCoverage() {
  el('coverage').replaceChildren();
  for (const [player, rows] of players) {
    const title = document.createElement('h3');
    const supported = rows.some(row => row.supported);
    title.textContent = `${player} · ${countEpisodes(rows)} сер. ${supported ? '' : ' · скачивание недоступно'}`;
    const list = document.createElement('ul');
    for (const [dub, entries] of groupBy(rows, 'dub')) {
      const item = document.createElement('li');
      item.textContent = `${dub} · ${countEpisodes(entries)} сер.`;
      list.append(item);
    }
    el('coverage').append(title, list);
  }
  el('availability').hidden = !players.size;
}

function changePlayer() {
  voices = groupBy((players.get(el('player').value) || []).filter(row => row.supported), 'dub');
  options('dub', [...voices], ([name]) => name, ([name, rows]) => `${name} · ${countEpisodes(rows)} сер.`);
  changeDub();
}

function changeDub() {
  episodes = [...new Set((voices.get(el('dub').value) || []).map(row => row.episode))];
  options('episode', episodes, episode => episode, episode => episode);
  changeMode();
}

function changeMode() {
  const mode = el('mode').value;
  el('first-label').hidden = mode === 'all';
  el('last-label').hidden = mode !== 'range';
  el('first-caption').textContent = mode === 'range' ? 'С серии' : 'Серия';
  changeEpisode();
}

function changeEpisode() {
  const last = el('last').value;
  const available = episodes.slice(el('episode').selectedIndex);
  options('last', available, episode => episode, episode => episode);
  el('last').value = available.includes(last) ? last : available.at(-1) || '';
  updateCount();
}

function selection() {
  const mode = el('mode').value;
  const first = mode === 'all' ? episodes[0] : el('episode').value;
  const last = mode === 'all' ? episodes.at(-1) : mode === 'range' ? el('last').value : first;
  return { first, last, count: episodes.indexOf(last) - episodes.indexOf(first) + 1 };
}

function updateCount() {
  invalidateFormats();
  const { count } = selection();
  el('episode-count').textContent = `К загрузке: ${count} из ${episodes.length} доступных серий`;
  el('download-button').textContent = count === 1 ? 'Скачать MP4' : `Поставить в очередь (${count})`;
}

function submit(id, action) {
  el(id).addEventListener('submit', async event => {
    event.preventDefault();
    const button = el(id).querySelector('button');
    button.disabled = true;
    try { await action(); } catch (error) { notice(error.message, true); }
    finally { button.disabled = false; }
  });
}

submit('lookup', async () => {
  invalidateFormats();
  el('selection').hidden = true;
  notice('Загружаем список серий…');
  selected = await request('catalog', { url: el('url').value.trim() });
  el('title').textContent = selected.title;
  el('poster').hidden = !selected.poster;
  if (selected.poster) el('poster').src = selected.poster;
  players = groupBy(selected.rows, 'player');
  renderCoverage();
  const supported = [...players].filter(([, rows]) => rows.some(row => row.supported));
  options('player', supported, ([name]) => name, ([name, rows]) => `${name} · ${countEpisodes(rows)} сер.`);
  el('choose').hidden = !supported.length;
  el('empty').hidden = !!supported.length;
  if (supported.length) changePlayer();
  notice();
  el('selection').hidden = false;
});

el('player').addEventListener('change', changePlayer);
el('dub').addEventListener('change', changeDub);
el('mode').addEventListener('change', changeMode);
el('episode').addEventListener('change', changeEpisode);
el('last').addEventListener('change', updateCount);
submit('choose', async () => {
  invalidateFormats();
  const current = revision;
  const { first } = selection();
  const video = voices.get(el('dub').value).find(row => row.episode === first);
  notice(`Проверяем форматы серии ${first} в плеере ${video.player}…`);
  try {
    const result = await request('formats', { catalogId: selected.id, videoId: video.id });
    if (current !== revision) return;
    formats = result;
    options('format', formats.options, row => row.index, row => row.label);
    el('download').hidden = false;
    notice();
  } catch (error) {
    if (current === revision) throw error;
  }
});

submit('download', async () => {
  const { last } = selection();
  const anime = selected.title;
  const dub = el('dub').value;
  const player = el('player').value;
  const result = await request('download', {
    catalogId: selected.id, streamId: formats.id, index: Number(el('format').value), lastEpisode: last
  });
  for (const { id, episode } of result.jobs.toReversed()) {
    trackJob(id, `${anime}, серия ${episode}, ${dub} (${player})`);
  }
});

function trackJob(id, caption) {
  const item = document.createElement('li');
  const title = document.createElement('strong');
  title.textContent = caption;
  const state = document.createElement('div');
  const progress = document.createElement('progress');
  progress.setAttribute('aria-label', caption);
  item.append(title, state, progress);
  el('jobs').prepend(item);
  el('queue').hidden = false;
  async function refresh() {
    try {
      const job = await request('jobs/' + id);
      if (job.status === 'done') {
        progress.remove();
        const link = document.createElement('a');
        link.href = '/api/jobs/' + id + '/file';
        link.textContent = 'Сохранить файл';
        state.replaceChildren(link);
      } else if (job.status === 'error') {
        progress.remove();
        state.textContent = job.message;
      } else {
        state.textContent = job.status === 'queued' ? 'В очереди'
          : job.status === 'checking' ? 'Получаем ссылку на поток…'
            : `Сохранено ${Math.floor(job.seconds)} с видео`;
        if (job.duration && job.seconds > 0) {
          progress.max = job.duration;
          progress.value = Math.min(job.seconds, job.duration);
        }
        setTimeout(refresh, 1500);
      }
    } catch (error) {
      state.textContent = error.message;
      setTimeout(refresh, 4000);
    }
  }
  refresh();
}
