import type { Song } from './types';

export const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
export const MAX_QUERY_CHARS = 100; // ให้ตรงกับฝั่งเซิร์ฟเวอร์ (ytService.js)
export const DEFAULT_FAVICON = 'https://cdn-icons-png.flaticon.com/512/3844/3844724.png';

export const PLACEHOLDER_COVER =
  "data:image/svg+xml;utf8,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 400 225'%3E%3Crect width='400' height='225' fill='%232a2a2a'/%3E%3Ctext x='200' y='125' font-size='48' text-anchor='middle' fill='%23666'%3E%E2%99%AB%3C/text%3E%3C/svg%3E";

// สร้าง URL รูปปกจาก videoId เอง (ไม่เชื่อ thumbnail จากเซิร์ฟเวอร์/URL ภายนอก)
export function thumbUrl(song: Pick<Song, 'videoId'>): string {
  return VIDEO_ID_RE.test(song.videoId) ? `https://i.ytimg.com/vi/${song.videoId}/hqdefault.jpg` : '';
}

export function fmtTime(sec: number): string {
  const total = Number.isFinite(sec) && sec > 0 ? Math.floor(sec) : 0;
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

// localStorage อาจถูกบล็อกใน WebView จึงห่อ try/catch ทุกจุด
export function lsGet(key: string): unknown[] {
  try {
    const v = JSON.parse(localStorage.getItem(key) || '[]');
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

export function lsSet(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* เก็บไม่ได้ก็ข้าม */
  }
}

export function lsRemove(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    /* ข้าม */
  }
}