'use strict';

const { execFile } = require('child_process');
const util = require('util');
const execFilePromise = util.promisify(execFile);

const VIDEO_ID_RE = /^[a-zA-Z0-9_-]{11}$/;
const MAX_QUERY_CHARS = 100;
const MAX_DURATION_SEC = 60 * 60; // ตัดวิดีโอยาวเกิน 1 ชั่วโมง (มิกซ์/สตรีมยาว)
const MIN_DURATION_SEC = 45; // ตัดคลิปสั้นมาก (Shorts/ตัวอย่าง) ที่ไม่ใช่เพลง
const MAX_YTDLP_CONCURRENCY = Number(process.env.YTDLP_CONCURRENCY) || 3;
const MAX_YTDLP_QUEUE = 20; // คิวรอเกินนี้ให้ปฏิเสธทันที กันเครื่องบวม
const STREAM_URL_MAX_TTL_MS = 3 * 60 * 60 * 1000;
const STREAM_URL_SAFETY_MS = 5 * 60 * 1000;
const SEARCH_CACHE_TTL_MS = 15 * 60 * 1000;
const RELATED_CACHE_TTL_MS = 30 * 60 * 1000;
const CACHE_MAX_ENTRIES = 500;
const RELATED_MAX_ENTRIES = 15; // ดึงจาก Radio Mix แค่นี้พอ (ยังเหลือหลังกรองซ้ำ)
const PREFETCH_ENABLED = process.env.YTDLP_PREFETCH !== '0'; // ตั้ง YTDLP_PREFETCH=0 เพื่อปิดการเตรียมสตรีมล่วงหน้า
const AUDIO_FORMAT = 'ba[ext=m4a]/ba[acodec^=mp4a]/ba/b'; // m4a ก่อน เพราะ iOS WebView เล่น webm/opus ไม่ได้

/* ---------- yt-dlp runner: จำกัดจำนวนที่รันพร้อมกัน + จัดลำดับความสำคัญ ---------- */
// USER     = งานที่ผู้ใช้กำลังรอ (ค้นหา, ลิงก์เสียงของเพลงที่กดเล่น)
// RELATED  = ดึงรายการเพลงถัดไป (มีเวลาเหลือเฟือก่อนเพลงจบ จึงรอคิวหลังงาน USER ได้)
// PREFETCH = เตรียมลิงก์เสียงของเพลงถัดไปล่วงหน้า ไม่เข้าคิว: รันเฉพาะตอนมีช่องว่างจริง ๆ
const PRIORITY = { USER: 0, RELATED: 1, PREFETCH: 2 };

let active = 0;
const waiting = [[], []]; // คิวของ USER และ RELATED

function queuedCount() {
  return waiting[0].length + waiting[1].length;
}

function acquireSlot(priority) {
  if (priority === PRIORITY.PREFETCH) {
    // เหลือช่องว่างให้งานผู้ใช้อย่างน้อย 1 ช่องเสมอ และต้องไม่มีใครรอคิวอยู่
    if (active < MAX_YTDLP_CONCURRENCY - 1 && queuedCount() === 0) {
      active += 1;
      return Promise.resolve();
    }
    return Promise.reject(new Error('yt-dlp busy'));
  }
  if (active < MAX_YTDLP_CONCURRENCY) {
    active += 1;
    return Promise.resolve();
  }
  if (queuedCount() >= MAX_YTDLP_QUEUE) {
    return Promise.reject(new Error('yt-dlp queue full'));
  }
  return new Promise((resolve) => waiting[priority].push(resolve));
}

function releaseSlot() {
  const next = waiting[0].shift() || waiting[1].shift();
  if (next) next(); // ส่งต่อ slot ให้คิวถัดไปโดยไม่ลด active (งาน USER ก่อน RELATED)
  else active -= 1;
}

function baseArgs() {
  const args = ['--no-warnings', '--force-ipv4'];
  if (process.env.YTDLP_COOKIES) args.push('--cookies', process.env.YTDLP_COOKIES);
  if (process.env.YTDLP_PROXY) args.push('--proxy', process.env.YTDLP_PROXY);
  return args;
}

async function runYtDlp(args, { timeout = 15000, maxBuffer = 10 * 1024 * 1024, priority = PRIORITY.USER } = {}) {
  await acquireSlot(priority);
  try {
    const { stdout } = await execFilePromise('yt-dlp', [...baseArgs(), ...args], { timeout, maxBuffer });
    return stdout;
  } finally {
    releaseSlot();
  }
}

async function checkYtDlp() {
  try {
    const { stdout } = await execFilePromise('yt-dlp', ['--version'], { timeout: 10000 });
    return { ok: true, version: stdout.trim() };
  } catch (err) {
    return { ok: false, error: err?.code === 'ENOENT' ? 'ไม่พบคำสั่ง yt-dlp ในเครื่อง' : err?.message || String(err) };
  }
}

/* ---------- cache แบบมี TTL + จำกัดขนาด ---------- */
function createTtlCache(maxEntries) {
  const map = new Map();
  return {
    get(key) {
      const hit = map.get(key);
      if (!hit) return undefined;
      if (hit.expireAt <= Date.now()) {
        map.delete(key);
        return undefined;
      }
      return hit.value;
    },
    set(key, value, ttlMs) {
      if (map.size >= maxEntries) map.delete(map.keys().next().value); // ตัดตัวเก่าสุด
      map.set(key, { value, expireAt: Date.now() + ttlMs });
    },
    delete(key) {
      map.delete(key);
    },
    sweep() {
      const now = Date.now();
      for (const [k, v] of map) if (v.expireAt <= now) map.delete(k);
    },
  };
}

const searchCache = createTtlCache(CACHE_MAX_ENTRIES); // key: คำค้นที่ normalize แล้ว -> { limit, results }
const relatedCache = createTtlCache(CACHE_MAX_ENTRIES);
const streamCache = createTtlCache(CACHE_MAX_ENTRIES);
const searchInflight = new Map(); // กันค้นซ้ำเมื่อหลายคนค้นคำเดียวกันพร้อมกัน
const relatedInflight = new Map();
const streamInflight = new Map(); // videoId -> Promise (กัน yt-dlp ซ้ำเมื่อกดเพลงเดียวกันพร้อมกัน)

const sweeper = setInterval(() => {
  searchCache.sweep();
  relatedCache.sweep();
  streamCache.sweep();
}, 10 * 60 * 1000);
if (sweeper.unref) sweeper.unref();

/* ---------- แปลงผลลัพธ์ ---------- */
function isPlayable(item) {
  if (!item || !VIDEO_ID_RE.test(item.id || '')) return false;
  if (item.is_live || ['is_live', 'is_upcoming', 'post_live'].includes(item.live_status)) return false;
  if (typeof item.url === 'string' && item.url.includes('/shorts/')) return false;
  if (Number.isFinite(item.duration)) {
    if (item.duration > MAX_DURATION_SEC) return false;
    if (item.duration < MIN_DURATION_SEC) return false;
  }
  return true;
}

function toSong(item, fallbackTitle) {
  return {
    videoId: item.id,
    title: item.title || fallbackTitle,
    channelTitle: item.uploader || item.channel || 'YouTube',
    thumbnail: `https://i.ytimg.com/vi/${item.id}/hqdefault.jpg`,
    duration: Number.isFinite(item.duration) ? Math.round(item.duration) : 0, // วินาที (ความยาวจริงจาก YouTube)
  };
}

function sanitizeQuery(query) {
  return String(query || '').replace(/\s+/g, ' ').trim().slice(0, MAX_QUERY_CHARS);
}

// ใช้เป็น key ของ cache เท่านั้น (คำค้นที่ต่างกันแค่ตัวพิมพ์/ช่องว่างจะใช้ผลเดียวกัน)
// ไม่ normalize ตัวอักษรไทย เพื่อไม่ให้กระทบคำค้นที่ส่งให้ YouTube จริง
function searchKey(cleanQuery) {
  return cleanQuery.toLowerCase();
}

// เทียบว่าเป็น "เพลงเดียวกัน" แม้อัปโหลดโดยคนละช่อง: ตัดวงเล็บ เครื่องหมาย และตัวพิมพ์ใหญ่เล็กออก
function titleKey(title) {
  const key = String(title || '')
    .toLowerCase()
    .replace(/\(.*?\)|\[.*?\]|【.*?】/g, ' ')
    .replace(/[^a-z0-9\u0e00-\u0e7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return key || String(title || '').toLowerCase().trim();
}

async function searchYoutube(query) {
  const results = await searchYoutubeMulti(query, 1);
  return results[0];
}

async function searchYoutubeMulti(query, limit = 5, { priority = PRIORITY.USER } = {}) {
  const cleanQuery = sanitizeQuery(query);
  if (!cleanQuery) return [];

  const key = searchKey(cleanQuery);
  const cached = searchCache.get(key);
  if (cached && cached.limit >= limit) return cached.results.slice(0, limit);

  const inflightKey = `${limit}:${key}`;
  const pending = searchInflight.get(inflightKey);
  if (pending) return pending;

  const job = (async () => {
    try {
      // ขอเกินมาเล็กน้อย เผื่อถูกกรอง live/วิดีโอยาว/คลิปสั้นออก
      const stdout = await runYtDlp(
        [`ytsearch${limit + 3}:${cleanQuery}`, '--dump-single-json', '--flat-playlist'],
        { priority }
      );

      const info = JSON.parse(stdout);
      const entries = Array.isArray(info.entries) ? info.entries : [];
      const results = entries.filter(isPlayable).slice(0, limit).map((item) => toSong(item, cleanQuery));

      if (results.length > 0) searchCache.set(key, { limit, results }, SEARCH_CACHE_TTL_MS);
      return results;
    } catch (err) {
      console.error('[ytService] search error:', err?.message || err);
      return [];
    }
  })();

  searchInflight.set(inflightKey, job);
  try {
    return await job;
  } finally {
    searchInflight.delete(inflightKey);
  }
}

// คัดรายการเพลงถัดไป: ตัดเพลงปัจจุบัน และตัดเพลงชื่อซ้ำ (อัปโหลดซ้ำคนละช่อง) ออก
function finalizeRelated(songs, currentVideoId, currentTitle) {
  const seenIds = new Set([currentVideoId]);
  const seenTitles = new Set();
  const currentKey = titleKey(currentTitle);
  if (currentKey) seenTitles.add(currentKey);

  const out = [];
  for (const song of songs) {
    if (seenIds.has(song.videoId)) continue;
    const key = titleKey(song.title);
    if (key && seenTitles.has(key)) continue;
    seenIds.add(song.videoId);
    if (key) seenTitles.add(key);
    out.push(song);
  }
  return out;
}

/**
 * ดึงคิวเพลงถัดไปแบบ Radio Mode โดยใช้ YouTube Radio Mix (list=RD[VIDEO_ID])
 * พอได้รายการแล้ว จะเตรียมลิงก์เสียงของเพลงแรกไว้ล่วงหน้า เพื่อให้เพลงถัดไปเริ่มเล่นทันที
 */
async function getRelatedSongs(title, currentVideoId) {
  if (!VIDEO_ID_RE.test(currentVideoId || '')) return [];

  const cached = relatedCache.get(currentVideoId);
  if (cached) {
    prefetchStream(cached[0]?.videoId);
    return cached;
  }

  const pending = relatedInflight.get(currentVideoId);
  if (pending) return pending;

  const job = loadRelated(title, currentVideoId);
  relatedInflight.set(currentVideoId, job);
  try {
    const list = await job;
    prefetchStream(list[0]?.videoId);
    return list;
  } finally {
    relatedInflight.delete(currentVideoId);
  }
}

async function loadRelated(title, currentVideoId) {
  try {
    const stdout = await runYtDlp(
      [
        `https://www.youtube.com/watch?v=${currentVideoId}&list=RD${currentVideoId}`,
        '--dump-single-json',
        '--flat-playlist',
        '--playlist-end', String(RELATED_MAX_ENTRIES),
      ],
      { priority: PRIORITY.RELATED }
    );

    const info = JSON.parse(stdout);
    const entries = Array.isArray(info.entries) ? info.entries : [];
    const songs = entries.filter(isPlayable).map((item) => toSong(item, 'YouTube Music'));
    const filtered = finalizeRelated(songs, currentVideoId, title);

    if (filtered.length > 0) {
      relatedCache.set(currentVideoId, filtered, RELATED_CACHE_TTL_MS);
      return filtered;
    }
  } catch (err) {
    console.warn('[ytService] RD mix fetch failed, fallback to search:', err?.message || err);
  }

  // สำรองกรณีไม่มี RD Playlist หรือดึงไม่สำเร็จ
  const cleanTitle = String(title || '')
    .replace(/\(.*?\)|\[.*?\]/g, '')
    .replace(/[^\w\s\u0e00-\u0e7f]/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleanTitle) return [];
  const fallbackResults = await searchYoutubeMulti(`เพลง ${cleanTitle}`, 10, { priority: PRIORITY.RELATED });
  return finalizeRelated(fallbackResults, currentVideoId, title);
}

/* ---------- ข้อมูลสตรีมเสียง ---------- */
function streamTtl(url) {
  try {
    const expire = Number(new URL(url).searchParams.get('expire'));
    if (Number.isFinite(expire) && expire > 0) {
      return Math.max(0, Math.min(STREAM_URL_MAX_TTL_MS, expire * 1000 - Date.now() - STREAM_URL_SAFETY_MS));
    }
  } catch (_) { /* ใช้ค่า default */ }
  return STREAM_URL_MAX_TTL_MS;
}

// คืน { url, headers, ext, size } ของไฟล์เสียงที่ yt-dlp เลือก (ผูกกับ IP ของเซิร์ฟเวอร์ ดังนั้นต้อง proxy ผ่านเซิร์ฟเวอร์)
async function getStreamInfo(videoId, { priority = PRIORITY.USER } = {}) {
  if (!VIDEO_ID_RE.test(videoId || '')) throw new Error('Invalid video id');

  const cached = streamCache.get(videoId);
  if (cached) return cached;

  const pending = streamInflight.get(videoId);
  if (pending) return pending;

  const job = (async () => {
    const stdout = await runYtDlp(
      ['--no-playlist', '-f', AUDIO_FORMAT, '--dump-json', `https://www.youtube.com/watch?v=${videoId}`],
      { timeout: 25000, priority }
    );
    const data = JSON.parse(stdout.trim().split('\n')[0]);
    if (!data.url) throw new Error('Stream URL not found');
    if (data.is_live || data.live_status === 'is_live') throw new Error('Live stream not supported');
    if (data.protocol && !/^https?$/.test(data.protocol)) throw new Error(`Unsupported protocol ${data.protocol}`);

    const info = {
      url: data.url,
      headers: data.http_headers || {},
      ext: data.ext || '',
      size: Number(data.filesize || data.filesize_approx) || 0,
      duration: Math.round(Number(data.duration)) || 0,
    };
    const ttl = streamTtl(info.url);
    if (ttl > 0) streamCache.set(videoId, info, ttl);
    return info;
  })();

  streamInflight.set(videoId, job);
  try {
    return await job;
  } finally {
    streamInflight.delete(videoId);
  }
}

// เตรียมลิงก์เสียงของเพลงที่น่าจะเล่นต่อไว้ล่วงหน้า (ทำเบื้องหลัง ไม่รบกวนงานของผู้ใช้)
function prefetchStream(videoId) {
  if (!PREFETCH_ENABLED || !VIDEO_ID_RE.test(videoId || '')) return;
  if (streamCache.get(videoId) || streamInflight.has(videoId)) return;
  // ไม่มีช่องว่างจริงก็ข้ามเงียบ ๆ (เช็กก่อนสร้างงาน เพื่อไม่ให้ผู้ใช้ที่มาขอเพลงเดียวกันไปติดงานที่ล้มเหลว)
  if (active >= MAX_YTDLP_CONCURRENCY - 1 || queuedCount() > 0) return;
  getStreamInfo(videoId, { priority: PRIORITY.PREFETCH }).catch(() => { /* เตรียมไม่สำเร็จก็ไม่เป็นไร */ });
}

function invalidateStream(videoId) {
  streamCache.delete(videoId);
}

module.exports = {
  VIDEO_ID_RE,
  MAX_QUERY_CHARS,
  searchYoutube,
  searchYoutubeMulti,
  getRelatedSongs,
  getStreamInfo,
  invalidateStream,
  checkYtDlp,
};