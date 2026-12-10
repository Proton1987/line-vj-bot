'use strict';

const crypto = require('crypto');
const jimpLib = require('jimp');

// รองรับทั้ง jimp v0.x และ v1.x
const Jimp = jimpLib.Jimp || jimpLib;

const TTL_MS = 60 * 60 * 1000; // เก็บรูป 1 ชั่วโมง
const MAX_ITEMS = 200;
const PREVIEW_WIDTH = 240;

const sign = (secret, text) =>
  crypto.createHmac('sha256', secret).update(text).digest('hex').slice(0, 20);

async function makePreview(buffer) {
  const image = await Jimp.read(buffer);
  if (typeof image.getBufferAsync === 'function') {
    // jimp v0.x
    return image.resize(PREVIEW_WIDTH, Jimp.AUTO).quality(70).getBufferAsync(Jimp.MIME_JPEG);
  }
  // jimp v1.x
  return image.resize({ w: PREVIEW_WIDTH }).getBuffer('image/jpeg', { quality: 70 });
}

function createSlipImageService(cfg, logger = console) {
  const items = new Map(); // id -> { original, preview, ts }

  const cleaner = setInterval(() => {
    const now = Date.now();
    for (const [id, v] of items) if (now - v.ts > TTL_MS) items.delete(id);
  }, 10 * 60 * 1000);
  if (cleaner.unref) cleaner.unref();

  const enabled = () => Boolean(cfg.publicBaseUrl && cfg.qrSecret);

  // เก็บรูป แล้วคืนข้อความ image สำหรับ pushMessage (หรือ null ถ้าทำไม่ได้)
  async function save(imageBuffer) {
    if (!enabled() || !imageBuffer) return null;
    try {
      let preview;
      try {
        preview = await makePreview(imageBuffer);
      } catch (err) {
        logger.warn('[slipImage] ย่อรูปพรีวิวไม่ได้ ใช้รูปเดิมแทน:', err.message);
        preview = imageBuffer;
      }
      if (preview.length > 1024 * 1024) return null; // LINE จำกัดพรีวิว 1MB

      while (items.size >= MAX_ITEMS) items.delete(items.keys().next().value);
      const id = crypto.randomBytes(8).toString('hex');
      items.set(id, { original: imageBuffer, preview, ts: Date.now() });

      const sig = sign(cfg.qrSecret, id);
      const base = `${cfg.publicBaseUrl}/slip/${id}`;
      return {
        type: 'image',
        originalContentUrl: `${base}/${sig}.jpg`,
        previewImageUrl: `${base}/${sig}-p.jpg`,
      };
    } catch (err) {
      logger.error('[slipImage] เก็บรูปสลิปไม่สำเร็จ:', err?.message || err);
      return null;
    }
  }

  function registerRoutes(app) {
    app.get('/slip/:id/:file', (req, res) => {
      const { id } = req.params;
      const m = /^([0-9a-f]{20})(-p)?\.jpg$/.exec(req.params.file);
      if (!/^[0-9a-f]{16}$/.test(id) || !m) return res.status(400).end();

      const expected = sign(cfg.qrSecret, id);
      const ok = crypto.timingSafeEqual(Buffer.from(m[1]), Buffer.from(expected));
      if (!ok) return res.status(403).end();

      const item = items.get(id);
      if (!item || Date.now() - item.ts > TTL_MS) return res.status(404).end();

      res.set({ 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=3600' });
      return res.send(m[2] ? item.preview : item.original);
    });
  }

  return { save, registerRoutes, enabled };
}

module.exports = { createSlipImageService };