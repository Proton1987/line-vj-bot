import type { Song } from '../types';
import { DEFAULT_FAVICON, VIDEO_ID_RE, fmtTime, thumbUrl } from '../utils';
import { apiUrl } from '../api';
import {
  autoQueue, bufferedPct, currentSong, curText, durText, historyLen, isLoading, isPlaying,
  rememberSong, repeatOne, seekDisabled, seekValue, setStatus, showToast, userQueue,
} from '../state/store';

/* =====================================================================
   Audio engine: ย้ายตรรกะเสียงเดิมจาก liff.js มาแทบทุกบรรทัด
   (reattach, MediaSession, playToken, ข้ามเพลงเมื่อ error, คิวอัตโนมัติ)
   UI อ่านสถานะผ่าน signals ใน state/store.ts เท่านั้น
   ===================================================================== */

const MAX_SKIP_ON_ERROR = 5;
const FALLBACK_QUERY = 'เพลงฮิต';

// เล่นต่อเนื่องไปเรื่อยๆ:
// - จำเพลงที่เล่นไปแล้วแค่ช่วงหลัง (ไม่งั้นฟังนานๆ จะไม่เหลือเพลงใหม่ให้เล่น แล้วเงียบ)
// - ถ้าไม่เหลือเพลงใหม่จริงๆ ยอมเล่นเพลงเก่าวนซ้ำ ดีกว่าหยุด (แต่ไม่ซ้ำ 10 เพลงล่าสุด)
const MAX_PLAYED_MEMORY = 60;
const RECENT_BLOCK = 10;

// กู้เสียงหลังหยุดจากนอกหน้าเว็บ (บับเบิลที่ย่อ / แถบแจ้งเตือน / หูฟังเสียบ-ถอด)
// WebView มักค้างสถานะ "กำลังเล่น" แต่ไม่มีเสียงออก ต้องปลด src แล้วต่อใหม่ที่ตำแหน่งเดิม
const IN_PAGE_GESTURE_MS = 1500;
const SRC_SWITCH_IGNORE_MS = 600;

let current: Song | null = null;
let history: Song[] = [];
const playedHistory = new Set<string>();
let playToken = 0; // เพิ่มทุกครั้งที่เปลี่ยนเพลง ใช้ทิ้งผลของ request เก่าที่ตอบช้า
let consecutiveErrors = 0;
let needsReattach = false;
let reattaching = false;
let lastPageAudioTouch = 0;
let lastSrcChange = 0;
let advancingToken = -1; // กันสั่งเล่นเพลงถัดไปซ้ำจาก timeupdate + ended
let seeking = false;
let lastRepeatAt = 0;
let started = false;

const audio = document.createElement('audio');
audio.preload = 'auto';
audio.setAttribute('playsinline', '');
audio.style.display = 'none';

const hasSrc = () => !!audio.getAttribute('src');

/* ---------- MediaSession: ควบคุมเพลงบน Notification Bar / Lock Screen ---------- */
function updateMediaSession(song: Song): void {
  if (!('mediaSession' in navigator) || typeof MediaMetadata === 'undefined') return;
  const art = thumbUrl(song);
  navigator.mediaSession.metadata = new MediaMetadata({
    title: song.title,
    artist: song.channelTitle || 'LINE Music Player',
    album: 'LINE OA Music',
    artwork: art ? [
      { src: art, sizes: '512x512', type: 'image/jpeg' },
      { src: art, sizes: '192x192', type: 'image/jpeg' },
    ] : [],
  });
}

function setupMediaSession(): void {
  if (!('mediaSession' in navigator)) return;
  const handlers: Array<[MediaSessionAction, () => unknown]> = [
    ['play', () => (needsReattach ? reattachPlayback(true) : audio.play())],
    ['pause', () => { needsReattach = true; audio.pause(); }],
    ['nexttrack', () => playNext()],
    ['previoustrack', () => playPrev()],
  ];
  for (const [action, fn] of handlers) {
    try {
      navigator.mediaSession.setActionHandler(action, fn as MediaSessionActionHandler);
    } catch { /* บาง WebView ไม่รองรับบาง action */ }
  }
}

/* ---------- คิว / เปลี่ยนเพลง ---------- */
function isFreshSong(s: Song): boolean {
  return !playedHistory.has(s.videoId) && !userQueue.value.some((u) => u.videoId === s.videoId);
}

function shiftUserQueue(): Song | undefined {
  const [first, ...rest] = userQueue.value;
  if (first) userQueue.value = rest;
  return first;
}

function shiftAutoQueue(): Song | undefined {
  const [first, ...rest] = autoQueue.value;
  if (first) autoQueue.value = rest;
  return first;
}

export async function playNext(): Promise<void> {
  const mine = shiftUserQueue();
  if (mine) return playSong(mine);
  const auto = shiftAutoQueue();
  if (auto) return playSong(auto);
  if (!current) return;
  const token = playToken;
  setStatus('📻 กำลังหาเพลงถัดไป...');
  await fetchAutoQueue(current, token);
  if (token !== playToken) return;
  const fetched = shiftAutoQueue();
  if (fetched) return playSong(fetched);
  setStatus('ไม่พบเพลงถัดไป ลองค้นหาเพลงใหม่', true);
}

export async function playPrev(): Promise<void> {
  const prev = history.pop();
  historyLen.value = history.length;
  if (!prev) return;
  if (current) autoQueue.value = [current, ...autoQueue.value];
  await playSong(prev, { fromHistory: true });
}

function advance(): void {
  if (repeatOne.value && current) { restartCurrent(); return; }
  if (advancingToken === playToken) return;
  advancingToken = playToken;
  void playNext();
}

function restartCurrent(): void {
  const now = Date.now();
  if (now - lastRepeatAt < 1500) return; // timeupdate กับ ended อาจยิงซ้อนกัน
  lastRepeatAt = now;
  try { audio.currentTime = 0; } catch { /* seek ไม่ได้ */ }
  audio.play().catch(() => {});
}

export function toggleRepeat(): void {
  repeatOne.value = !repeatOne.value;
  showToast(repeatOne.value ? 'วนซ้ำเพลงนี้' : 'ปิดการวนซ้ำ');
}

/* ---------- เวลา/แถบเลื่อน: ใช้ความยาวจริงจาก yt-dlp ไม่เชื่อ audio.duration ---------- */
// เบราว์เซอร์บางตัวเดาความยาวไฟล์ DASH m4a จากขนาดไฟล์ ทำให้เพี้ยนเป็นเกือบเท่าตัว
function trackDuration(): number {
  if (current && current.duration > 0) return current.duration;
  return Number.isFinite(audio.duration) ? audio.duration : 0;
}

function renderTime(): void {
  const dur = trackDuration();
  const raw = audio.currentTime || 0;
  const cur = dur ? Math.min(raw, dur) : raw;
  curText.value = fmtTime(cur);
  durText.value = dur ? fmtTime(dur) : '--:--';
  seekDisabled.value = !dur;
  if (!seeking) seekValue.value = dur ? Math.round((cur / dur) * 1000) : 0;
  renderBuffered();
  if (dur && 'mediaSession' in navigator && navigator.mediaSession.setPositionState) {
    try {
      navigator.mediaSession.setPositionState({ duration: dur, position: cur, playbackRate: audio.playbackRate || 1 });
    } catch { /* บาง WebView ไม่รองรับ */ }
  }
}

// ส่วนที่โหลดล่วงหน้าแล้ว: หาช่วงใน audio.buffered ที่ครอบตำแหน่งปัจจุบันอยู่ แล้วเทียบกับความยาวจริง
function renderBuffered(): void {
  const dur = trackDuration();
  if (!dur) { bufferedPct.value = 0; return; }
  const t = audio.currentTime || 0;
  const ranges = audio.buffered;
  let end = 0;
  for (let i = 0; i < ranges.length; i += 1) {
    if (ranges.start(i) <= t + 0.5 && ranges.end(i) >= t) { end = ranges.end(i); break; }
  }
  bufferedPct.value = Math.min(100, Math.round((end / dur) * 1000) / 10);
}

function syncPlayBtn(): void {
  isPlaying.value = !audio.paused;
}

export function seekInput(value: number): void {
  seeking = true;
  seekValue.value = value;
  const dur = trackDuration();
  if (dur) curText.value = fmtTime((value / 1000) * dur);
}

export function seekCommit(value: number): void {
  const dur = trackDuration();
  seeking = false;
  if (!dur) return;
  try { audio.currentTime = (value / 1000) * dur; } catch { /* seek ไม่ได้ */ }
}

// เก็บเวลาที่ผู้ใช้แตะตัวเล่นในหน้านี้ เพื่อแยก "กดหยุดในหน้า" ออกจาก "ระบบสั่งหยุด"
export function touchPage(): void {
  lastPageAudioTouch = Date.now();
}

export function togglePlay(): void {
  touchPage();
  if (!hasSrc()) return;
  if (audio.paused) audio.play().catch(() => {});
  else audio.pause();
}

export function pauseAudio(): void {
  try { audio.pause(); } catch { /* ข้าม */ }
}

/* ---------- ความยาวเพลง / reattach ---------- */
// ลิงก์ ?v= ไม่มีข้อมูลความยาวมาด้วย ขอจากเซิร์ฟเวอร์
async function fetchDuration(song: Song, token: number): Promise<void> {
  try {
    const res = await fetch(apiUrl(`/api/duration?v=${encodeURIComponent(song.videoId)}`));
    if (!res.ok) return;
    const data = await res.json();
    if (data.ok && data.duration > 0 && token === playToken && current) {
      current = { ...current, duration: data.duration };
      currentSong.value = current;
      renderTime();
    }
  } catch { /* ใช้ค่าจากเบราว์เซอร์แทน */ }
}

async function reattachPlayback(autoplay = true): Promise<void> {
  const src = audio.getAttribute('src');
  if (!src || reattaching) return;
  reattaching = true;
  needsReattach = false;
  const token = playToken;
  const resumeAt = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
  setStatus('🔄 กำลังเชื่อมต่อเสียงใหม่...');

  audio.pause();
  audio.removeAttribute('src');
  audio.load(); // ปล่อย audio sink เดิมทิ้งจริง ๆ
  lastSrcChange = Date.now();

  const restorePosition = () => {
    audio.removeEventListener('loadedmetadata', restorePosition);
    try {
      const limit = Number.isFinite(audio.duration) ? audio.duration - 1 : Infinity;
      if (resumeAt > 0 && resumeAt < limit) audio.currentTime = resumeAt;
    } catch { /* seek ไม่ได้ก็เริ่มจากต้นเพลง */ }
  };
  audio.addEventListener('loadedmetadata', restorePosition);

  audio.src = src;
  audio.load();
  try {
    if (autoplay) await audio.play();
  } catch (err) {
    if ((err as Error)?.name !== 'AbortError' && token === playToken) setStatus('▶️ กดปุ่มเล่นเพื่อฟังเสียง');
  } finally {
    reattaching = false;
  }
}

export function fixAudio(): void {
  void reattachPlayback(true);
}

/* ---------- เล่นเพลง ---------- */
export async function playSong(song: Song, { fromHistory = false } = {}): Promise<void> {
  if (current && !fromHistory) history.push(current);
  if (history.length > 30) history.shift();
  historyLen.value = history.length;

  current = song;
  currentSong.value = song;
  playedHistory.delete(song.videoId); // ลบแล้วเพิ่มใหม่ เพื่อให้เป็น "ล่าสุด" ตามลำดับ
  playedHistory.add(song.videoId);
  if (playedHistory.size > MAX_PLAYED_MEMORY) {
    playedHistory.delete(playedHistory.values().next().value as string);
  }
  rememberSong(song);
  const token = ++playToken;
  const thumb = thumbUrl(song);

  setStatus('⚡ กำลังโหลดสตรีมเสียง...');

  // เปลี่ยนรูป Favicon บนปุ่มย่อวงกลมลอยของ LINE เป็นรูปปกเพลงที่กำลังเล่น
  const favicon = document.getElementById('favicon') as HTMLLinkElement | null;
  if (favicon) favicon.href = thumb || DEFAULT_FAVICON;

  updateMediaSession(song);

  lastSrcChange = Date.now();
  needsReattach = false;
  audio.src = apiUrl(`/api/stream?v=${encodeURIComponent(song.videoId)}`);
  audio.load();
  renderTime();
  syncPlayBtn();
  isLoading.value = true;
  if (!song.duration) void fetchDuration(song, token);

  const playPromise = audio.play();
  if (playPromise !== undefined) {
    playPromise.catch((err) => {
      if (err && err.name === 'AbortError') return; // ถูกสั่งเปลี่ยนเพลงทับ
      if (token === playToken) setStatus('▶️ กดปุ่มเล่นเพื่อฟังเสียง');
    });
  }

  void fetchAutoQueue(song, token);
}

async function fetchRelated(song: Song): Promise<Song[]> {
  const res = await fetch(apiUrl(`/api/related?title=${encodeURIComponent(song.title)}&v=${encodeURIComponent(song.videoId)}`));
  if (!res.ok) throw new Error(`related ${res.status}`);
  const data = await res.json();
  return data.ok && Array.isArray(data.results) ? data.results : [];
}

async function fetchSearch(query: string): Promise<Song[]> {
  const res = await fetch(apiUrl(`/api/search?q=${encodeURIComponent(query)}`));
  if (!res.ok) throw new Error(`search ${res.status}`);
  const data = await res.json();
  return data.ok && Array.isArray(data.results) ? data.results : [];
}

function isNotRecent(s: Song): boolean {
  const recent = Array.from(playedHistory).slice(-RECENT_BLOCK);
  return !recent.includes(s.videoId) && !userQueue.value.some((u) => u.videoId === s.videoId);
}

// token กัน race: ถ้าผู้ใช้เปลี่ยนเพลงระหว่างรอ ผลลัพธ์ของเพลงเก่าจะถูกทิ้ง
// ลำดับหาเพลงถัดไป (ไล่จนกว่าจะได้): เพลงแนะนำของ YouTube -> เพลงของศิลปินเดียวกัน
// -> เพลงฮิต -> วนเพลงเก่าที่ไม่ใช่ 10 เพลงล่าสุด
async function fetchAutoQueue(song: Song, token: number, retry = true): Promise<void> {
  try {
    const related = await fetchRelated(song);
    if (token !== playToken) return;
    let fresh = related.filter(isFreshSong);

    if (fresh.length === 0 && song.channelTitle && song.channelTitle !== 'YouTube') {
      fresh = (await fetchSearch(song.channelTitle)).filter(isFreshSong);
      if (token !== playToken) return;
    }
    if (fresh.length === 0) {
      fresh = (await fetchSearch(FALLBACK_QUERY)).filter(isFreshSong);
      if (token !== playToken) return;
    }
    if (fresh.length === 0) fresh = related.filter(isNotRecent);

    autoQueue.value = fresh;
    if (!audio.paused) warmNext();
  } catch (err) {
    console.error('Fetch related error:', err);
    // พลาดชั่วคราว (เครือข่ายสะดุด/คิวเต็ม) ลองใหม่อีกครั้งเงียบๆ แทนที่จะปล่อยให้คิวว่าง
    if (retry) {
      setTimeout(() => {
        if (token === playToken) void fetchAutoQueue(song, token, false);
      }, 2500);
    }
  }
}

/* ---------- อุ่นเพลงถัดไปล่วงหน้า ---------- */
// ขอ /api/duration ของเพลงถัดไปที่จะเล่นจริง เพื่อให้เซิร์ฟเวอร์ดึงลิงก์เสียงไว้ใน cache ก่อน
// พอเพลงจบ ต้องเริ่มเล่นได้ทันที ไม่ต้องรอ yt-dlp 3-8 วินาที
const warmed = new Set<string>();

function warmNext(): void {
  const next = userQueue.value[0] ?? autoQueue.value[0];
  if (!next || warmed.has(next.videoId)) return;
  warmed.add(next.videoId);
  if (warmed.size > 40) warmed.delete(warmed.values().next().value as string);
  fetch(apiUrl(`/api/duration?v=${encodeURIComponent(next.videoId)}`)).catch(() => {});
}

/* ---------- ปุ่มต่างๆ ที่ UI เรียกใช้ ---------- */
export function playFromAutoQueue(index: number): void {
  const song = autoQueue.value[index];
  if (!song) return;
  autoQueue.value = autoQueue.value.filter((_, i) => i !== index);
  void playSong(song);
}

export function playFromUserQueue(index: number): void {
  const song = userQueue.value[index];
  if (!song) return;
  userQueue.value = userQueue.value.filter((_, i) => i !== index);
  void playSong(song);
}

export function removeFromUserQueue(index: number): void {
  if (!userQueue.value[index]) return;
  userQueue.value = userQueue.value.filter((_, i) => i !== index);
}

export function addToQueue(song: Song | undefined): void {
  if (!song || !VIDEO_ID_RE.test(song.videoId)) return;
  if (!current) { void playSong(song); return; }
  if (song.videoId === current.videoId || userQueue.value.some((u) => u.videoId === song.videoId)) {
    showToast('เพลงนี้อยู่ในคิวแล้ว');
    return;
  }
  userQueue.value = [...userQueue.value, song];
  autoQueue.value = autoQueue.value.filter((s) => s.videoId !== song.videoId);
  showToast('เพิ่มเข้าคิวแล้ว');
  if (!audio.paused) warmNext();
}

/* ---------- ผูก event ของ <audio> ---------- */
export function initEngine(): void {
  if (started) return;
  started = true;
  document.body.appendChild(audio);
  setupMediaSession();

  audio.addEventListener('ended', advance);
  audio.addEventListener('timeupdate', () => {
    renderTime();
    // ถ้าเล่นถึงความยาวจริงแล้ว ไม่ต้องรอ ended (ไฟล์ที่เบราว์เซอร์เดาความยาวผิดอาจไม่ยิง ended)
    const knownDur = current && current.duration;
    if (knownDur && audio.currentTime >= knownDur - 0.4) advance();
  });
  audio.addEventListener('loadedmetadata', renderTime);
  (['progress', 'seeked', 'canplay'] as const).forEach((ev) => audio.addEventListener(ev, renderBuffered));
  audio.addEventListener('durationchange', renderTime);
  (['play', 'pause', 'playing', 'emptied'] as const).forEach((ev) => audio.addEventListener(ev, syncPlayBtn));
  (['playing', 'pause', 'error', 'ended'] as const).forEach((ev) => audio.addEventListener(ev, () => { isLoading.value = false; }));
  audio.addEventListener('waiting', () => {
    if (!audio.paused) isLoading.value = true;
    if (current) setStatus('⏳ กำลังบัฟเฟอร์...');
  });

  audio.addEventListener('pause', () => {
    if (reattaching || audio.ended || !hasSrc()) return;
    if (Date.now() - lastSrcChange < SRC_SWITCH_IGNORE_MS) return;
    const pausedInPage = Date.now() - lastPageAudioTouch < IN_PAGE_GESTURE_MS && !document.hidden;
    if (!pausedInPage) needsReattach = true;
  });

  audio.addEventListener('play', () => {
    if (needsReattach && !reattaching) void reattachPlayback(true);
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden && audio.paused && hasSrc()) needsReattach = true;
  });

  // หูฟังเสียบ/ถอด: เส้นทางเสียงเปลี่ยน ต้องต่อ sink ใหม่ (debounce กัน event ยิงรัว)
  let deviceChangeTimer: ReturnType<typeof setTimeout> | undefined;
  if (navigator.mediaDevices && typeof navigator.mediaDevices.addEventListener === 'function') {
    navigator.mediaDevices.addEventListener('devicechange', () => {
      clearTimeout(deviceChangeTimer);
      deviceChangeTimer = setTimeout(() => {
        if (!hasSrc() || audio.ended) return;
        if (audio.paused) needsReattach = true;
        else void reattachPlayback(true);
      }, 400);
    });
  }

  audio.addEventListener('playing', () => {
    consecutiveErrors = 0;
    setStatus('🎵 กำลังเล่นเสียง...');
    const t = playToken;
    setTimeout(() => { if (t === playToken && !audio.paused) warmNext(); }, 2500);
  });

  // สตรีมล้มเหลว: แจ้งผู้ใช้ แล้วข้ามไปเพลงถัดไป (ไม่เกิน MAX_SKIP_ON_ERROR เพลงติดกัน)
  audio.addEventListener('error', () => {
    if (!current || !hasSrc()) return;
    consecutiveErrors += 1;
    if (consecutiveErrors > MAX_SKIP_ON_ERROR) {
      setStatus('❌ เล่นไม่ได้หลายเพลงติดกัน ลองค้นหาเพลงใหม่', true);
      return;
    }
    setStatus('❌ เพลงนี้เล่นไม่ได้ กำลังข้ามไปเพลงถัดไป...', true);
    const failedToken = playToken;
    setTimeout(() => { if (failedToken === playToken) void playNext(); }, 800);
  });
}