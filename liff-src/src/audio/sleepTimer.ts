import { signal } from '@preact/signals';
import { pauseAudio } from './engine';
import { setStatus, showToast } from '../state/store';

// ตั้งเวลาปิดเพลง: sleepLeft = นาทีที่เหลือ (0 = ไม่ได้ตั้ง)
export const sleepLeft = signal(0);

let endAt = 0;
let timeoutId: ReturnType<typeof setTimeout> | undefined;
let tickId: ReturnType<typeof setInterval> | undefined;

function clear(): void {
  clearTimeout(timeoutId);
  clearInterval(tickId);
  timeoutId = undefined;
  tickId = undefined;
  endAt = 0;
}

function fire(): void {
  clear();
  pauseAudio();
  setStatus('หยุดเล่นตามเวลาที่ตั้งไว้');
  showToast('หยุดเล่นตามเวลาที่ตั้งไว้');
  sleepLeft.value = 0;
}

function render(): void {
  if (endAt && Date.now() >= endAt) { fire(); return; }
  sleepLeft.value = endAt ? Math.ceil((endAt - Date.now()) / 60000) : 0;
}

export function setSleepTimer(minutes: number): void {
  clear();
  if (minutes > 0) {
    endAt = Date.now() + minutes * 60000;
    timeoutId = setTimeout(fire, minutes * 60000);
    tickId = setInterval(render, 5000); // ตรวจซ้ำเผื่อ setTimeout ถูกหน่วงตอนอยู่เบื้องหลัง
    showToast(`ตั้งเวลาปิดเพลงใน ${minutes} นาที`);
  } else {
    showToast('ยกเลิกการตั้งเวลา');
  }
  render();
}