import { signal, computed } from '@preact/signals';
import type { Song } from '../types';
import { MAX_QUERY_CHARS, VIDEO_ID_RE, lsGet, lsRemove, lsSet } from '../utils';
import { apiUrl } from '../api';

/* ---------- สถานะตัวเล่น (engine เป็นคนเขียน, คอมโพเนนต์อ่านอย่างเดียว) ---------- */
export const currentSong = signal<Song | null>(null);
export const autoQueue = signal<Song[]>([]);
export const userQueue = signal<Song[]>([]); // เพลงที่ผู้ใช้กดเพิ่มเอง เล่นก่อนคิวอัตโนมัติ
export const historyLen = signal(0);

export const status = signal({ text: 'ค้นหาและกดเลือกเพลงเพื่อเริ่มเล่นอัตโนมัติ', error: false });
export const isPlaying = signal(false);
export const isLoading = signal(false);
export const curText = signal('0:00');
export const durText = signal('--:--');
export const seekValue = signal(0); // 0..1000
export const seekDisabled = signal(true);
export const bufferedPct = signal(0); // 0..100 ส่วนของเพลงที่โหลดล่วงหน้าแล้ว (นับจากตำแหน่งที่กำลังเล่น)
export const repeatOne = signal(false);

export const sheetOpen = signal(false);

export function setStatus(text: string, error = false): void {
  status.value = { text, error };
}

/* ---------- toast ---------- */
export const toastText = signal('');
export const toastShow = signal(false);
let toastTimer: ReturnType<typeof setTimeout> | undefined;

export function showToast(text: string): void {
  toastText.value = text;
  toastShow.value = true;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastShow.value = false; }, 1800);
}

/* ---------- ประวัติ (เก็บใน localStorage) ---------- */
const LS_SONGS = 'lmp_recent_songs';
const LS_SEARCHES = 'lmp_recent_searches';
const MAX_RECENT_SONGS = 20;
const MAX_RECENT_SEARCHES = 8;

export const recentSongs = signal<Song[]>([]);
export const recentSearches = signal<string[]>([]);

export function loadHistory(): void {
  recentSongs.value = (lsGet(LS_SONGS) as Partial<Song>[])
    .filter((s): s is Partial<Song> & { videoId: string; title: string } =>
      !!s && typeof s.videoId === 'string' && VIDEO_ID_RE.test(s.videoId) && typeof s.title === 'string')
    .slice(0, MAX_RECENT_SONGS)
    .map((s) => ({
      videoId: s.videoId,
      title: s.title.slice(0, 200),
      channelTitle: String(s.channelTitle || 'YouTube').slice(0, 100),
      duration: typeof s.duration === 'number' && Number.isFinite(s.duration) && s.duration > 0 ? Math.round(s.duration) : 0,
    }));

  recentSearches.value = (lsGet(LS_SEARCHES) as unknown[])
    .filter((q): q is string => typeof q === 'string' && q.trim() !== '')
    .map((q) => q.slice(0, MAX_QUERY_CHARS))
    .slice(0, MAX_RECENT_SEARCHES);
}

export function rememberSong(song: Song): void {
  if (song.placeholder || !VIDEO_ID_RE.test(song.videoId)) return;
  const slim: Song = {
    videoId: song.videoId,
    title: song.title,
    channelTitle: song.channelTitle || 'YouTube',
    duration: song.duration || 0,
  };
  recentSongs.value = [slim, ...recentSongs.value.filter((s) => s.videoId !== song.videoId)].slice(0, MAX_RECENT_SONGS);
  lsSet(LS_SONGS, recentSongs.value);
}

function rememberSearch(query: string): void {
  const q = query.trim().slice(0, MAX_QUERY_CHARS);
  if (!q) return;
  recentSearches.value = [q, ...recentSearches.value.filter((x) => x.toLowerCase() !== q.toLowerCase())].slice(0, MAX_RECENT_SEARCHES);
  lsSet(LS_SEARCHES, recentSearches.value);
}

export function clearHistory(): void {
  recentSongs.value = [];
  recentSearches.value = [];
  lsRemove(LS_SONGS);
  lsRemove(LS_SEARCHES);
}

/* ---------- ค้นหา ---------- */
export type SearchState = 'idle' | 'loading' | 'ok' | 'empty' | 'rate' | 'error';

export const searchText = signal('');
export const searchState = signal<SearchState>('idle');
export const searchResults = signal<Song[]>([]);

// โชว์ประวัติเฉพาะตอนยังไม่ได้ค้นหา และมีข้อมูลอยู่จริง
export const showRecent = computed(
  () => searchState.value === 'idle' && (recentSearches.value.length > 0 || recentSongs.value.length > 0),
);

export function resetSearch(): void {
  searchResults.value = [];
  searchState.value = 'idle';
}

export async function runSearch(): Promise<void> {
  const query = searchText.value.trim();
  if (!query) return;

  searchState.value = 'loading';
  try {
    const res = await fetch(apiUrl(`/api/search?q=${encodeURIComponent(query)}`));
    if (res.status === 429) {
      searchState.value = 'rate';
      return;
    }
    const data = await res.json();
    if (!data.ok || !Array.isArray(data.results) || data.results.length === 0) {
      searchState.value = 'empty';
      return;
    }
    searchResults.value = data.results as Song[];
    searchState.value = 'ok';
    rememberSearch(query);
  } catch {
    searchState.value = 'error';
  }
}