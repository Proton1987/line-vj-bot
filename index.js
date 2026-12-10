'use strict';

const express = require('express');
const line = require('@line/bot-sdk');
const path = require('path');
const { Readable, pipeline } = require('stream');

const { cfg, validateConfig } = require('./src/config');
const { createStore } = require('./src/store');
const { createQrService } = require('./src/qr');
const { createSlipImageService } = require('./src/slipImage');
const { createHandlers } = require('./src/handlers');
const {
  VIDEO_ID_RE,
  MAX_QUERY_CHARS,
  searchYoutubeMulti,
  getRelatedSongs,
  getStreamInfo,
  invalidateStream,
  checkYtDlp,
} = require('./src/ytService');

const STREAM_CHUNK_BYTES = 4 * 1024 * 1024; // ขอไฟล์จาก googlevideo ทีละ 4MB กันโดน throttle และไม่เปลืองเมื่อผู้ใช้ข้ามเพลง
const MAX_ACTIVE_STREAMS = Number(process.env.MAX_ACTIVE_STREAMS) || 60;
let activeStreams = 0;

const AUDIO_MIME = { m4a: 'audio/mp4', mp4: 'audio/mp4', webm: 'audio/webm', opus: 'audio/ogg', ogg: 'audio/ogg', mp3: 'audio/mpeg' };

const ALLOWED_ORIGINS = new Set([
  'https://line-vj-bot-xi.vercel.app',
  ...(process.env.CORS_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean),
]);

function corsMiddleware(req, res, next) {
  const origin = req.headers.origin;
  if (origin && (ALLOWED_ORIGINS.has(origin) || /^https:\/\/[a-z0-9-]+\.vercel\.app$/i.test(origin))) {
    res.set('Access-Control-Allow-Origin', origin);
    res.set('Vary', 'Origin');
    res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.set('Access-Control-Allow-Headers', 'Content-Type, Range');
  }
  if (req.method === 'OPTIONS') return res.status(204).end();
  return next();
}

// จำกัดจำนวนครั้งต่อ IP ต่อหน้าต่างเวลา (in-memory พอสำหรับเครื่องเดียว)
function createIpLimiter({ windowMs, max }) {
  const hits = new Map(); // ip -> { count, resetAt }
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [ip, h] of hits) if (h.resetAt <= now) hits.delete(ip);
  }, windowMs);
  if (timer.unref) timer.unref();

  return (req, res, next) => {
    const now = Date.now();
    let h = hits.get(req.ip);
    if (!h || h.resetAt <= now) {
      h = { count: 0, resetAt: now + windowMs };
      hits.set(req.ip, h);
    }
    h.count += 1;
    if (h.count > max) {
      res.set('Retry-After', String(Math.ceil((h.resetAt - now) / 1000)));
      return res.status(429).json({ ok: false, error: 'Too many requests' });
    }
    return next();
  };
}

function queryString(value, maxChars) {
  return typeof value === 'string' ? value.trim().slice(0, maxChars) : '';
}

async function proxyAudio(req, res, videoId, canRetry = true) {
  const info = await getStreamInfo(videoId);

  // แปลง Range ของเบราว์เซอร์ให้เป็นช่วงที่จำกัดขนาด (เบราว์เซอร์ส่ง bytes=0- มาก่อนเสมอ)
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  let upstreamRange;
  if (m && m[1] === '' && m[2] !== '') {
    upstreamRange = `bytes=-${m[2]}`; // suffix range ส่งต่อตามเดิม
  } else {
    const start = m && m[1] !== '' ? Number(m[1]) : 0;
    if (info.size && start >= info.size) {
      res.status(416).set('Content-Range', `bytes */${info.size}`).end();
      return;
    }
    const wantedEnd = m && m[2] !== '' ? Number(m[2]) : Infinity;
    upstreamRange = `bytes=${start}-${Math.min(wantedEnd, start + STREAM_CHUNK_BYTES - 1)}`;
  }

  const headers = { ...info.headers };
  for (const k of Object.keys(headers)) {
    if (['range', 'accept-encoding', 'host'].includes(k.toLowerCase())) delete headers[k];
  }
  headers.Range = upstreamRange;

  const abort = new AbortController();
  const onClose = () => abort.abort();
  res.on('close', onClose);

  let upstream;
  try {
    upstream = await fetch(info.url, { headers, signal: abort.signal });
  } catch (err) {
    res.off('close', onClose);
    if (abort.signal.aborted) return; // ผู้ใช้ปิด/ข้ามเพลงไปแล้ว
    throw err;
  }

  if (upstream.status === 403 || upstream.status === 404 || upstream.status === 410) {
    // ลิงก์หมดอายุหรือถูกปฏิเสธ: ล้าง cache แล้วลองดึงลิงก์ใหม่ครั้งเดียว
    res.off('close', onClose);
    upstream.body?.cancel().catch(() => {});
    invalidateStream(videoId);
    if (canRetry) return proxyAudio(req, res, videoId, false);
    res.status(502).send('Upstream rejected the stream');
    return;
  }
  if (upstream.status !== 200 && upstream.status !== 206) {
    res.off('close', onClose);
    upstream.body?.cancel().catch(() => {});
    res.status(502).send(`Upstream error ${upstream.status}`);
    return;
  }

  res.status(upstream.status);
  res.set('Accept-Ranges', 'bytes');
  res.set('Content-Type', AUDIO_MIME[info.ext] || upstream.headers.get('content-type') || 'application/octet-stream');
  res.set('Cache-Control', 'private, max-age=3600');
  const contentRange = upstream.headers.get('content-range');
  const contentLength = upstream.headers.get('content-length');
  if (contentRange) res.set('Content-Range', contentRange);
  if (contentLength) res.set('Content-Length', contentLength);

  activeStreams += 1;
  pipeline(Readable.fromWeb(upstream.body), res, (err) => {
    activeStreams -= 1;
    res.off('close', onClose);
    if (err && err.code !== 'ERR_STREAM_PREMATURE_CLOSE' && err.name !== 'AbortError') {
      console.error('[stream pipe error]', err?.message || err);
    }
  });
}

async function main() {
  const { errors, warnings } = validateConfig(cfg);
  warnings.forEach((w) => console.warn('[config] ⚠', w));
  if (errors.length) {
    errors.forEach((e) => console.error('[config] ✖', e));
    console.error('แก้ค่า environment ให้ครบแล้วรันใหม่');
    process.exit(1);
  }

  const client = new line.messagingApi.MessagingApiClient({
    channelAccessToken: cfg.line.channelAccessToken,
  });

  const store = await createStore(cfg);
  const qr = createQrService(cfg);
  const slipImages = createSlipImageService(cfg);
  const { handleEvent } = createHandlers({ client, store, cfg, qr, slipImages });

  console.log(
    `[boot] QR mode=${cfg.qrMode} (local ${qr.localAvailable() ? 'พร้อม' : 'ไม่พร้อม'}) | ต้องอนุมัติลูกค้า=${cfg.requireApproval} | แอดมิน ${cfg.adminUserIds.length} คน | ส่งรูปสลิปให้แอดมิน=${slipImages.enabled() ? 'พร้อม' : 'ไม่พร้อม (ขาด PUBLIC_BASE_URL)'}`
  );

  if (!cfg.line.liffId) console.warn('[boot] ⚠ ไม่ได้ตั้งค่า LIFF ID (cfg.line.liffId) ปุ่มเครื่องเล่นเพลงจะใช้งานไม่ได้');
  const yt = await checkYtDlp();
  if (yt.ok) console.log(`[boot] yt-dlp ${yt.version}`);
  else console.warn(`[boot] ⚠ ระบบเพลงใช้งานไม่ได้: ${yt.error} (ติดตั้ง/อัปเดต: pip install -U yt-dlp)`);

  const app = express();
  app.set('trust proxy', process.env.TRUST_PROXY ? (Number(process.env.TRUST_PROXY) || process.env.TRUST_PROXY) : 1);
  app.use(corsMiddleware);

  // ดักบล็อก favicon.ico เพื่อไม่ให้ขึ้น Error 404 ใน Console
  app.get('/favicon.ico', (req, res) => res.status(204).end());

  app.get('/', (req, res) => res.send('LINE Bot Server is running!'));

  app.get('/health', (req, res) => {
    if (req.query.deep) qr.pingApiInBackground();
    res.json({ ok: true, uptime: Math.round(process.uptime()) });
  });

  qr.registerRoutes(app);
  slipImages.registerRoutes(app);

  // เสิร์ฟไฟล์ static และหน้าเว็บ LIFF Player
  app.use(express.static(path.join(__dirname, 'public')));
  app.get('/liff', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'liff.html'));
  });

  // ---------- ระบบเพลง ----------
  const searchLimiter = createIpLimiter({ windowMs: 60 * 1000, max: Number(process.env.MUSIC_API_PER_MIN) || 30 });
  const streamLimiter = createIpLimiter({ windowMs: 60 * 1000, max: Number(process.env.MUSIC_STREAM_PER_MIN) || 240 });

  // ส่ง liffId ให้หน้า player เรียก liff.init() (ลิงก์ liff.line.me/{id} ไม่ได้พก liffId มาใน query)
  app.get('/api/config', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, liffId: cfg.line.liffId || '' });
  });

  // 1. API ค้นหาเพลง
  app.get('/api/search', searchLimiter, async (req, res) => {
    const q = queryString(req.query.q, MAX_QUERY_CHARS);
    if (!q) return res.status(400).json({ ok: false, error: 'Missing query' });

    try {
      const results = await searchYoutubeMulti(q, 6);
      res.set('Cache-Control', 'no-store');
      return res.json({ ok: true, results });
    } catch (err) {
      console.error('[api/search error]', err?.message || err);
      return res.status(500).json({ ok: false, error: 'Search failed' });
    }
  });

  // 2. API ดึงเพลงถัดไปอัตโนมัติ (Autoplay)
  app.get('/api/related', searchLimiter, async (req, res) => {
    const title = queryString(req.query.title, 200);
    const v = typeof req.query.v === 'string' ? req.query.v : '';
    if (!VIDEO_ID_RE.test(v)) return res.status(400).json({ ok: false, error: 'Invalid video id' });

    try {
      const results = await getRelatedSongs(title, v);
      res.set('Cache-Control', 'no-store');
      return res.json({ ok: true, results });
    } catch (err) {
      console.error('[api/related error]', err?.message || err);
      return res.status(500).json({ ok: false, error: 'Failed to fetch related' });
    }
  });

  // ความยาวเพลงจริง (วินาที) ใช้ตอนเปิดจากลิงก์ ?v= ที่ไม่มีข้อมูลความยาวมาด้วย
  app.get('/api/duration', searchLimiter, async (req, res) => {
    const v = typeof req.query.v === 'string' ? req.query.v : '';
    if (!VIDEO_ID_RE.test(v)) return res.status(400).json({ ok: false, error: 'Invalid video id' });
    try {
      const info = await getStreamInfo(v);
      res.set('Cache-Control', 'no-store');
      return res.json({ ok: true, duration: info.duration || 0 });
    } catch (err) {
      console.error('[api/duration error]', err?.message || err);
      return res.status(502).json({ ok: false, error: 'Duration unavailable' });
    }
  });

  // 3. API สตรีมเสียง: proxy ผ่านเซิร์ฟเวอร์ (ลิงก์ googlevideo ผูกกับ IP ของเครื่องที่ yt-dlp รัน)
  app.get('/api/stream', streamLimiter, async (req, res) => {
    const videoId = typeof req.query.v === 'string' ? req.query.v : '';
    if (!VIDEO_ID_RE.test(videoId)) return res.status(400).send('Invalid Video ID');
    if (activeStreams >= MAX_ACTIVE_STREAMS) {
      res.set('Retry-After', '5');
      return res.status(503).send('Server busy');
    }

    try {
      await proxyAudio(req, res, videoId);
    } catch (err) {
      const msg = err?.message || String(err);
      console.error('[stream error]', msg);
      if (res.headersSent) return res.destroy();
      return res.status(/queue full/i.test(msg) ? 503 : 502).send('Failed to fetch audio stream');
    }
  });

  // ตอบ 200 ให้ LINE ทันที
  app.post('/webhook', line.middleware({
    channelAccessToken: cfg.line.channelAccessToken,
    channelSecret: cfg.line.channelSecret,
  }), (req, res) => {
    res.sendStatus(200);
    const events = Array.isArray(req.body?.events) ? req.body.events : [];
    Promise.allSettled(events.map(handleEvent)).then((results) => {
      results.forEach((r) => {
        if (r.status === 'rejected') console.error('[webhook] event ผิดพลาด:', r.reason);
      });
    });
  });

  app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    if (line.SignatureValidationFailed && err instanceof line.SignatureValidationFailed) {
      return res.status(401).send('Invalid signature');
    }
    if (line.JSONParseError && err instanceof line.JSONParseError) {
      return res.status(400).send('Bad request');
    }
    console.error('[express] error:', err);
    return res.status(500).end();
  });

  const server = app.listen(cfg.port, () => console.log(`Server running on port ${cfg.port}`));

  const shutdown = async (signal) => {
    console.log(`[boot] ได้รับ ${signal} กำลังบันทึกข้อมูลก่อนปิด...`);
    server.close();
    try { await store.flush(); } catch (_) { /* ignore */ }
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

process.on('unhandledRejection', (err) => console.error('[unhandledRejection]', err));

main().catch((err) => {
  console.error('[boot] เริ่มระบบไม่สำเร็จ:', err?.message || err);
  process.exit(1);
});