import { MAX_QUERY_CHARS, VIDEO_ID_RE } from './utils';
import { playSong } from './audio/engine';
import { runSearch, searchText } from './state/store';
import { apiUrl } from './api';

// SDK ของ LINE โหลดจาก <script> ใน liff.html เป็นตัวแปร global
// eslint-disable-next-line @typescript-eslint/no-explicit-any
declare const liff: any;

function getParams(): { q: string | null; v: string | null } {
  const urlParams = new URLSearchParams(window.location.search);
  let q = urlParams.get('q');
  let v = urlParams.get('v');

  if (urlParams.has('liff.state')) {
    const stateStr = decodeURIComponent(urlParams.get('liff.state') || '');
    const stateParams = new URLSearchParams(stateStr.startsWith('?') ? stateStr : '?' + stateStr);
    if (!q) q = stateParams.get('q');
    if (!v) v = stateParams.get('v');
  }
  return { q, v };
}

export async function initLiff(): Promise<void> {
  const { q: initialQ, v: initialV } = getParams();
  try {
    // liffId มาจากเซิร์ฟเวอร์ เพราะลิงก์ liff.line.me/{id} ไม่ได้พก liffId มาใน query
    const res = await fetch(apiUrl('/api/config'));
    const conf = res.ok ? await res.json() : null;
    if (conf && conf.liffId && typeof liff !== 'undefined') {
      await liff.init({ liffId: conf.liffId });
    }
  } catch (err) {
    console.error('LIFF Init Error:', err);
  }

  if (initialQ) {
    searchText.value = initialQ.slice(0, MAX_QUERY_CHARS);
    void runSearch();
  } else if (initialV && VIDEO_ID_RE.test(initialV)) {
    void playSong({ videoId: initialV, title: 'เพลงจากลิงก์', channelTitle: 'YouTube', duration: 0, placeholder: true });
  }
}

export function closeLiff(): void {
  try {
    if (typeof liff !== 'undefined' && liff.isInClient()) {
      liff.closeWindow();
      return;
    }
  } catch { /* liff ยังไม่ init */ }
  window.close();
}