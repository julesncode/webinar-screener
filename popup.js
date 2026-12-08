const DEFAULTS = {
  intervalSec: 5,
  maxWidth: 1600,
  quality: 0.82,
  maxFrames: 600,
  dedupe: true,
};

const el = (id) => document.getElementById(id);

const state = {
  recording: false,
  startedAt: 0,
  busy: false,
  activeTab: null,
  tickTimer: null,
  pollTimer: null,
};

/* ---------- утилиты ---------- */

const pad = (n) => String(n).padStart(2, '0');

function formatElapsed(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function formatSize(bytes) {
  const mb = (Number(bytes) || 0) / (1024 * 1024);
  if (mb < 0.1) return mb.toFixed(2).replace('.', ',') + ' МБ';
  if (mb < 10) return mb.toFixed(1).replace('.', ',') + ' МБ';
  return Math.round(mb) + ' МБ';
}

function showMessage(text, kind) {
  const box = el('message');
  if (!text) {
    box.hidden = true;
    box.textContent = '';
    return;
  }
  box.hidden = false;
  box.className = 'message' + (kind === 'ok' ? ' ok' : '');
  box.textContent = text;
}

function send(message) {
  return chrome.runtime.sendMessage(message).catch((err) => ({
    error: 'Связь с расширением потеряна. Перезагрузите его на странице chrome://extensions. ' +
      ((err && err.message) || ''),
  }));
}

/* ---------- настройки ---------- */

function readSettings() {
  const intervalSec = Number(el('intervalSec').value) || DEFAULTS.intervalSec;
  const maxWidth = Number(el('maxWidth').value) || DEFAULTS.maxWidth;
  const quality = Number(el('quality').value) || DEFAULTS.quality;
  const maxFrames = Math.min(2000, Math.max(10, Number(el('maxFrames').value) || DEFAULTS.maxFrames));
  const dedupe = el('dedupe').checked;
  return { intervalSec, maxWidth, quality, maxFrames, dedupe };
}

function applySettings(s) {
  el('intervalSec').value = String(s.intervalSec);
  el('maxWidth').value = String(s.maxWidth);
  el('quality').value = String(s.quality);
  el('maxFrames').value = String(s.maxFrames);
  el('dedupe').checked = Boolean(s.dedupe);
}

async function saveSettings() {
  const settings = readSettings();
  await chrome.storage.local.set({ settings });
  return settings;
}

function lockSettings(locked) {
  for (const id of ['intervalSec', 'maxWidth', 'quality', 'maxFrames', 'dedupe']) {
    el(id).disabled = locked;
  }
}

/* ---------- отрисовка ---------- */

function renderRecording(on, stats) {
  state.recording = on;
  document.body.dataset.recording = on ? 'true' : 'false';

  const btn = el('toggle');
  btn.classList.toggle('stop', on);
  btn.textContent = on ? 'Остановить и собрать PDF' : 'Начать запись';
  btn.disabled = state.busy;
  lockSettings(on);

  if (on && stats) {
    state.startedAt = stats.startedAt || Date.now();
    el('frames').textContent = String(stats.frames ?? 0);
    el('size').textContent = formatSize(stats.bytes);
    el('skipped').textContent = String(stats.skipped ?? 0);

    const wrap = el('thumbWrap');
    if (stats.thumb) {
      el('thumb').src = stats.thumb;
      wrap.hidden = false;
    } else {
      wrap.hidden = true;
    }
    updateTimer();
  } else {
    el('timer').textContent = '00:00';
    if (!on) {
      el('frames').textContent = '0';
      el('size').textContent = '0,0 МБ';
      el('skipped').textContent = '0';
      el('thumbWrap').hidden = true;
    }
  }
}

function updateTimer() {
  if (!state.recording) return;
  el('timer').textContent = formatElapsed(Date.now() - state.startedAt);
}

/* ---------- опрос состояния ---------- */

async function refresh() {
  const res = await send({ type: 'status' });
  if (!res || res.error) {
    if (res && res.error) showMessage(res.error);
    return;
  }

  if (res.recording) {
    showMessage('');
    renderRecording(true, res);
    if (res.lastError) showMessage('Кадр не снят: ' + res.lastError);
    return;
  }

  renderRecording(false);
  if (res.last && res.last.pages) {
    const size = formatSize(res.last.bytes);
    const pages = res.last.pages;
    showMessage(
      `Готово: ${pages} ${plural(pages, 'страница', 'страницы', 'страниц')}, ${size}. Файл «${res.last.filename}» в «Загрузках».`,
      'ok'
    );
  } else if (res.last && res.last.error) {
    showMessage(res.last.error);
  }
}

function plural(n, one, few, many) {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
  return many;
}

/* ---------- команды ---------- */

async function startRecording() {
  if (state.busy) return;
  if (!state.activeTab || !state.activeTab.id) {
    showMessage('Не вижу активную вкладку. Откройте вкладку с вебинаром и нажмите иконку расширения на ней.');
    return;
  }

  state.busy = true;
  el('toggle').disabled = true;
  el('toggle').textContent = 'Запускаю захват…';
  showMessage('');

  const settings = await saveSettings();
  const options = { ...settings, title: state.activeTab.title || '' };
  const res = await send({ type: 'start', tabId: state.activeTab.id, options, title: options.title });

  state.busy = false;

  if (res && res.error) {
    renderRecording(false);
    showMessage(res.error);
    return;
  }
  await refresh();
}

async function stopRecording() {
  if (state.busy) return;
  state.busy = true;
  el('toggle').disabled = true;
  el('toggle').textContent = 'Собираю PDF…';
  showMessage('');

  const res = await send({ type: 'stop' });

  state.busy = false;

  if (res && res.error) {
    renderRecording(true, null);
    await refresh();
    showMessage(res.error);
    return;
  }

  renderRecording(false);
  if (res && res.pages) {
    showMessage(
      `PDF готов: ${res.pages} ${plural(res.pages, 'страница', 'страницы', 'страниц')}, ${formatSize(res.bytes)}. Файл «${res.filename}» сохранён в «Загрузки».`,
      'ok'
    );
  }
  await refresh();
}

/* ---------- запуск ---------- */

async function init() {
  const [{ settings }, tabs] = await Promise.all([
    chrome.storage.local.get('settings'),
    chrome.tabs.query({ active: true, currentWindow: true }),
  ]);

  applySettings({ ...DEFAULTS, ...(settings || {}) });

  state.activeTab = (tabs && tabs[0]) || null;
  el('tabTitle').textContent = (state.activeTab && state.activeTab.title) || 'Вебинарная вкладка';

  el('toggle').addEventListener('click', () => {
    if (state.recording) stopRecording();
    else startRecording();
  });

  for (const id of ['intervalSec', 'maxWidth', 'quality', 'maxFrames', 'dedupe']) {
    el(id).addEventListener('change', saveSettings);
  }

  await refresh();
  state.tickTimer = setInterval(updateTimer, 500);
  state.pollTimer = setInterval(refresh, 1500);

  window.addEventListener('unload', () => {
    clearInterval(state.tickTimer);
    clearInterval(state.pollTimer);
  });
}

init();
