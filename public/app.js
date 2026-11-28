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

function changeEpisode() {
  invalidateFormats();
  const rows = selected.rows.filter(row => row.episode === el('episode').value);
  options('dub', rows, row => row.id, row => row.dub);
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
  const episodes = [...new Set(selected.rows.map(row => row.episode))];
  options('episode', episodes, row => row, row => row);
  el('choose').hidden = !episodes.length;
  el('empty').hidden = !!episodes.length;
  changeEpisode();
  el('selection').hidden = false;
});

el('episode').addEventListener('change', changeEpisode);
el('dub').addEventListener('change', invalidateFormats);
submit('choose', async () => {
  invalidateFormats();
  const current = revision;
  notice('Проверяем форматы в плеере Alloha…');
  try {
    const result = await request('formats', { catalogId: selected.id, videoId: el('dub').value });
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
  const caption = `${selected.title}, серия ${el('episode').value}, ${el('dub').selectedOptions[0].text}`;
  const { id } = await request('download', { streamId: formats.id, index: Number(el('format').value) });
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
        state.textContent = `Сохранено ${Math.floor(job.seconds)} с видео`;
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
});
