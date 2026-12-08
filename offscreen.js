/**
 * Офскрин-документ: получает поток вкладки, снимает кадры по таймеру
 * и собирает из них PDF.
 */

import { buildPdf } from './lib/pdf.js';

const video = document.getElementById('source');
const canvas = document.getElementById('frame');
const ctx = canvas.getContext('2d', { alpha: false });

const sigCanvas = document.createElement('canvas');
sigCanvas.width = 32;
sigCanvas.height = 18;
const sigCtx = sigCanvas.getContext('2d', { willReadFrequently: true });

const thumbCanvas = document.createElement('canvas');
thumbCanvas.width = 240;
thumbCanvas.height = 135;
const thumbCtx = thumbCanvas.getContext('2d');

const DEFAULTS = {
  intervalSec: 5,
  quality: 0.82,
  maxWidth: 1600,
  dedupe: true,
  maxFrames: 600,
};

let session = null;
let lastPdfUrl = null;

/* ---------- вспомогательное ---------- */

function normalizeOptions(raw) {
  const o = { ...DEFAULTS, ...(raw || {}) };
  return {
    intervalMs: Math.max(1000, Math.round((Number(o.intervalSec) || 5) * 1000)),
    quality: Math.min(0.95, Math.max(0.4, Number(o.quality) || 0.82)),
    maxWidth: Math.max(480, Math.min(3840, Math.round(Number(o.maxWidth) || 1600))),
    dedupe: o.dedupe !== false,
    maxFrames: Math.max(1, Math.min(5000, Math.round(Number(o.maxFrames) || 600))),
  };
}

function makeFilename(title, date) {
  const p = (n) => String(n).padStart(2, '0');
  const stamp =
    `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())} ` +
    `${p(date.getHours())}-${p(date.getMinutes())}`;
  let base = String(title || 'Вебинар')
    .replace(/[\\/:*?"<>|\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '')
    .slice(0, 60);
  if (!base) base = 'Вебинар';
  return `${base} ${stamp}.pdf`;
}

function waitForVideo(maxMs = 4000) {
  return new Promise((resolve) => {
    const started = Date.now();
    const check = () => {
      if (video.videoWidth > 0 && video.videoHeight > 0) return resolve(true);
      if (Date.now() - started > maxMs) return resolve(false);
      setTimeout(check, 100);
    };
    check();
  });
}

function meanDiff(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
  return sum / a.length;
}

function teardown(s) {
  if (!s) return;
  if (s.rvfc && typeof video.cancelVideoFrameCallback === 'function') {
    try {
      video.cancelVideoFrameCallback(s.rvfc);
    } catch (_) {}
  }
  if (s.raf) cancelAnimationFrame(s.raf);
  if (s.watchdog) clearInterval(s.watchdog);
  try {
    s.stream.getTracks().forEach((t) => t.stop());
  } catch (_) {}
  if (video.srcObject === s.stream) video.srcObject = null;
}

/* ---------- запись ---------- */

async function start(streamId, rawOptions) {
  if (session) throw new Error('Запись уже идёт.');

  const options = normalizeOptions(rawOptions);
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        mandatory: {
          chromeMediaSource: 'tab',
          chromeMediaSourceId: streamId,
        },
      },
    });
  } catch (err) {
    throw new Error('Не удалось получить поток вкладки: ' + ((err && err.message) || err));
  }

  video.srcObject = stream;
  video.muted = true;
  try {
    await video.play();
  } catch (_) {
    /* автоплей в офскрине обычно разрешён, ошибку обработаем ниже */
  }

  const ready = await waitForVideo();
  if (!ready) {
    stream.getTracks().forEach((t) => t.stop());
    video.srcObject = null;
    throw new Error('Вкладка не отдаёт видео. Убедитесь, что на ней идёт воспроизведение.');
  }

  session = {
    stream,
    options,
    frames: [],
    skipped: 0,
    bytes: 0,
    startedAt: Date.now(),
    startedDate: new Date(),
    lastTs: 0,
    busy: false,
    stopped: false,
    sig: null,
    thumb: null,
    lastError: null,
    rvfc: 0,
    raf: 0,
    watchdog: 0,
    lastBroadcast: 0,
    filename: makeFilename(rawOptions && rawOptions.title, new Date()),
  };
  const s = session;

  stream.getVideoTracks()[0].addEventListener('ended', () => {
    if (session === s) finishAutomatically(s, 'Захват вкладки прерван.');
  });

  s.watchdog = setInterval(() => {
    if (!session || session !== s || s.busy) return;
    if (Date.now() - s.lastTs >= s.options.intervalMs) {
      s.lastTs = Date.now();
      grab(s);
    }
  }, 700);

  s.lastTs = Date.now();
  grab(s);
  schedule(s);
  return { ok: true, filename: s.filename };
}

function schedule(s) {
  if (session !== s) return;
  if (typeof video.requestVideoFrameCallback === 'function') {
    s.rvfc = video.requestVideoFrameCallback(() => {
      if (session !== s || s.stopped) return;
      if (Date.now() - s.lastTs >= s.options.intervalMs && !s.busy) {
        s.lastTs = Date.now();
        grab(s);
      }
      schedule(s);
    });
  } else {
    s.raf = requestAnimationFrame(() => {
      if (session !== s || s.stopped) return;
      if (Date.now() - s.lastTs >= s.options.intervalMs && !s.busy) {
        s.lastTs = Date.now();
        grab(s);
      }
      schedule(s);
    });
  }
}

async function grab(s) {
  if (!s || s.stopped || s.busy) return;
  if (!video.videoWidth || !video.videoHeight) return;
  s.busy = true;

  try {
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    const scale = Math.min(1, s.options.maxWidth / vw);
    const w = Math.max(2, Math.round(vw * scale));
    const h = Math.max(2, Math.round(vh * scale));

    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    ctx.drawImage(video, 0, 0, w, h);

    if (s.options.dedupe) {
      sigCtx.drawImage(canvas, 0, 0, sigCanvas.width, sigCanvas.height);
      const data = sigCtx.getImageData(0, 0, sigCanvas.width, sigCanvas.height).data;
      const sig = new Uint8Array(sigCanvas.width * sigCanvas.height);
      for (let i = 0, p = 0; i < data.length; i += 4, p++) {
        sig[p] = (data[i] * 299 + data[i + 1] * 587 + data[i + 2] * 114) / 1000;
      }
      if (s.sig && meanDiff(s.sig, sig) < 2.5) {
        s.skipped++;
        return;
      }
      s.sig = sig;
    }

    const blob = await new Promise((resolve) =>
      canvas.toBlob(resolve, 'image/jpeg', s.options.quality)
    );
    if (s.stopped) return;
    if (!blob) throw new Error('Не удалось закодировать кадр.');

    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (s.stopped) return;

    s.frames.push({ bytes, width: w, height: h });
    s.bytes += bytes.length;
    s.lastError = null;

    updateThumb(s);
    broadcast(s);

    if (s.frames.length >= s.options.maxFrames) {
      await finishAutomatically(s, `Достигнут лимит кадров (${s.options.maxFrames}).`);
    }
  } catch (err) {
    s.lastError = String((err && err.message) || err);
  } finally {
    s.busy = false;
  }
}

function updateThumb(s) {
  try {
    const ratio = 240 / canvas.width;
    const th = Math.max(1, Math.round(canvas.height * ratio));
    if (thumbCanvas.height !== th) thumbCanvas.height = th;
    thumbCtx.drawImage(canvas, 0, 0, thumbCanvas.width, th);
    s.thumb = thumbCanvas.toDataURL('image/jpeg', 0.5);
  } catch (_) {
    s.thumb = null;
  }
}

function broadcast(s) {
  const now = Date.now();
  if (now - s.lastBroadcast < 2000) return;
  s.lastBroadcast = now;
  try {
    chrome.runtime
      .sendMessage({ type: 'offscreen:stats', stats: publicStats(s) })
      .catch(() => {});
  } catch (_) {}
}

function publicStats(s) {
  return {
    frames: s.frames.length,
    skipped: s.skipped,
    bytes: s.bytes,
    elapsedMs: Date.now() - s.startedAt,
    thumb: s.thumb,
    maxFrames: s.options.maxFrames,
    lastError: s.lastError,
  };
}

/* ---------- экспорт ---------- */

function exportPdf(s) {
  if (!s.frames.length) throw new Error('Не удалось снять ни одного кадра.');
  const pdf = buildPdf(s.frames, { pageWidth: 842 });
  const blob = new Blob([pdf], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);
  if (lastPdfUrl) {
    setTimeout(() => URL.revokeObjectURL(lastPdfUrl), 60000);
  }
  lastPdfUrl = url;
  const result = { url, pages: s.frames.length, bytes: pdf.length, filename: s.filename };
  s.frames = [];
  return result;
}

async function finishAutomatically(s, reason) {
  if (!s || s.stopped) return;
  s.stopped = true;
  if (session === s) session = null;
  teardown(s);

  let payload = null;
  try {
    payload = exportPdf(s);
  } catch (err) {
    payload = { error: String((err && err.message) || err) };
  }
  payload.reason = reason;
  try {
    await chrome.runtime.sendMessage({ type: 'auto-export', payload });
  } catch (_) {}
}

function stopAndExport() {
  const s = session;
  if (!s) return { error: 'Запись не запущена.' };
  s.stopped = true;
  session = null;
  teardown(s);
  if (!s.frames.length) {
    return { error: 'Не удалось снять ни одного кадра: вкладка не отдавала видео.' };
  }
  return exportPdf(s);
}

/* ---------- сообщения ---------- */

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const type = message && message.type;
  if (typeof type !== 'string' || !type.startsWith('offscreen:')) return false;

  (async () => {
    switch (type) {
      case 'offscreen:start':
        return start(message.streamId, message.options);
      case 'offscreen:stop':
        return stopAndExport();
      case 'offscreen:stats':
        return session ? publicStats(session) : { error: 'Запись не запущена.' };
      default:
        return { error: 'Неизвестная команда.' };
    }
  })().then(
    (value) => sendResponse(value),
    (err) => sendResponse({ error: String((err && err.message) || err) })
  );

  return true;
});
