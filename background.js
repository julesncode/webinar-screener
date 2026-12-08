/**
 * Service worker: управляет офскрин-документом, который и делает снимки.
 * Сам SW не имеет доступа к DOM/video, поэтому вся работа с кадром — там.
 */

const OFFSCREEN_URL = 'offscreen.html';
const MESSAGE_TIMEOUT = 8000;

/* ---------- состояние ---------- */

async function getRec() {
  const { rec } = await chrome.storage.session.get('rec');
  return rec || { recording: false, last: null };
}

async function setRec(patch) {
  const next = { ...(await getRec()), ...patch };
  await chrome.storage.session.set({ rec: next });
  return next;
}

async function setBadge(text, color) {
  try {
    await chrome.action.setBadgeText({ text });
    if (color) await chrome.action.setBadgeBackgroundColor({ color });
  } catch (_) {
    /* вкладка могла закрыться — не критично */
  }
}

/* ---------- офскрин-документ ---------- */

async function hasOffscreen() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)],
  });
  return contexts.length > 0;
}

async function ensureOffscreen() {
  if (await hasOffscreen()) return;
  try {
    await chrome.offscreen.createDocument({
      url: OFFSCREEN_URL,
      reasons: ['USER_MEDIA'],
      justification: 'Покадровый захват видео вкладки для сборки PDF',
    });
  } catch (err) {
    const msg = String(err && err.message);
    if (!/single offscreen|already exists/i.test(msg)) throw err;
  }
}

function sendToOffscreen(message) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(
      () => finish({ error: 'Обработчик захвата не отвечает. Попробуйте ещё раз.' }),
      MESSAGE_TIMEOUT
    );
    chrome.runtime.sendMessage(message).then(
      (res) => finish(res || {}),
      (err) => finish({ error: String((err && err.message) || err) })
    );
  });
}

/* ---------- команды ---------- */

async function handleStart({ tabId, options, title }) {
  const rec = await getRec();
  if (rec.recording) throw new Error('Запись уже идёт — сначала остановите её.');
  if (!tabId) throw new Error('Не удалось определить активную вкладку.');

  let tab = null;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch (_) {
    throw new Error('Вкладка недоступна.');
  }

  await ensureOffscreen();

  let streamId;
  try {
    streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
  } catch (err) {
    throw new Error(
      'Chrome не разрешил захват вкладки: ' +
        ((err && err.message) || err) +
        '. Откройте вкладку с вебинаром, нажмите на иконку расширения именно на ней и попробуйте снова.'
    );
  }

  const result = await sendToOffscreen({
    type: 'offscreen:start',
    streamId,
    options: { ...(options || {}), title: title || (options && options.title) || '' },
  });
  if (result.error) throw new Error(result.error);

  await setRec({
    recording: true,
    tabId,
    startedAt: Date.now(),
    options,
    title: title || (tab && tab.title) || '',
  });
  await setBadge('REC', '#c62828');

  return { ok: true };
}

async function handleStop() {
  const rec = await getRec();
  const result = await sendToOffscreen({ type: 'offscreen:stop', exportPdf: true });

  await setBadge('', '#000000');

  if (result.error) {
    await setRec({ recording: false });
    if (!rec.recording) return { ok: true, pages: 0 };
    throw new Error(result.error);
  }

  const filename = result.filename || 'webinar.pdf';
  const downloadId = await chrome.downloads.download({
    url: result.url,
    filename,
    saveAs: false,
  });

  await setRec({
    recording: false,
    last: {
      pages: result.pages,
      bytes: result.bytes,
      filename,
      at: Date.now(),
    },
  });

  return { ok: true, pages: result.pages, bytes: result.bytes, filename, downloadId };
}

async function handleAutoExport(payload) {
  await setBadge('', '#000000');

  if (!payload || payload.error || !payload.url) {
    const error = (payload && (payload.error || payload.reason)) || 'Автосохранение не удалось.';
    await setRec({ recording: false, last: { error, at: Date.now() } });
    return { ok: false, error };
  }

  const filename = payload.filename || 'webinar.pdf';
  const downloadId = await chrome.downloads.download({
    url: payload.url,
    filename,
    saveAs: false,
  });

  await setRec({
    recording: false,
    last: {
      pages: payload.pages,
      bytes: payload.bytes,
      filename,
      at: Date.now(),
      auto: true,
      reason: payload.reason || '',
    },
  });

  return { ok: true, downloadId, pages: payload.pages, filename };
}

async function handleStatus() {
  const rec = await getRec();
  if (!rec.recording) return { recording: false, last: rec.last || null };

  const stats = await sendToOffscreen({ type: 'offscreen:stats' });
  if (stats.error) {
    await setRec({ recording: false });
    await setBadge('', '#000000');
    return { recording: false, last: rec.last || null, warning: stats.error };
  }
  return { recording: true, startedAt: rec.startedAt, tabId: rec.tabId, ...stats };
}

/* ---------- маршрутизация ---------- */

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const type = message && message.type;

  // Служебные сообщения от офскрин-документа — только обновляем значок.
  if (type === 'offscreen:stats') {
    const frames = Number(message.stats && message.stats.frames) || 0;
    setBadge(frames ? String(frames) : 'REC', '#c62828');
    return false;
  }
  if (typeof type !== 'string' || type.startsWith('offscreen:')) return false;

  (async () => {
    switch (type) {
      case 'start':
        return handleStart(message);
      case 'stop':
        return handleStop();
      case 'status':
        return handleStatus();
      case 'auto-export':
        return handleAutoExport(message.payload);
      default:
        return { error: 'Неизвестная команда: ' + type };
    }
  })().then(
    (value) => sendResponse(value),
    (err) => sendResponse({ error: String((err && err.message) || err) })
  );

  return true;
});
