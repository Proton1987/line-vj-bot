import { useEffect, useRef, useState } from 'preact/hooks';
import {
  fixAudio, playNext, playPrev, seekCommit, seekInput, toggleRepeat, togglePlay, touchPage,
} from '../audio/engine';
import { setSleepTimer, sleepLeft } from '../audio/sleepTimer';
import {
  bufferedPct, curText, currentSong, durText, historyLen, isLoading, isPlaying, repeatOne,
  seekDisabled, seekValue, sheetOpen, status,
} from '../state/store';
import { PLACEHOLDER_COVER, thumbUrl } from '../utils';
import { Icon } from './Icons';

const TIMER_OPTIONS = [15, 30, 60];

export function PlayerSheet() {
  const sheetRef = useRef<HTMLElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);

  const song = currentSong.value;
  const st = status.value;
  const open = sheetOpen.value;
  const left = sleepLeft.value;

  const close = () => {
    sheetOpen.value = false;
    setMenuOpen(false);
  };

  // ไม่มีเพลง -> ย่อตัวเล่นเอง
  useEffect(() => {
    if (!song) close();
  }, [song]);

  // Esc = ย่อ, แตะนอกเมนูตั้งเวลา = ปิดเมนู
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    const onClick = (e: MouseEvent) => {
      if (!(e.target as Element).closest('#sleepBtn, #timerMenu')) setMenuOpen(false);
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('click', onClick);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('click', onClick);
    };
  }, []);

  // ปัดลงเพื่อย่อตัวเล่น (เริ่มปัดได้จากพื้นที่ว่าง/ปก/ชื่อเพลง ไม่รวมปุ่มและแถบเวลา)
  useEffect(() => {
    const el = sheetRef.current;
    if (!el) return;
    let startY: number | null = null;
    let dy = 0;
    let dragging = false;

    const onStart = (e: TouchEvent) => {
      const target = e.target as Element;
      if (e.touches.length !== 1 || el.scrollTop > 0 || target.closest('input, button, .timer-menu')) {
        startY = null;
        return;
      }
      startY = e.touches[0].clientY;
      dy = 0;
      dragging = false;
    };
    const onMove = (e: TouchEvent) => {
      if (startY === null) return;
      dy = e.touches[0].clientY - startY;
      if (dy > 8) {
        dragging = true;
        el.style.transition = 'none';
        el.style.transform = `translateY(${dy}px)`;
        if (e.cancelable) e.preventDefault();
      } else if (!dragging && dy < 0) {
        startY = null; // ปัดขึ้น = เลื่อนหน้าตามปกติ
      }
    };
    const onEnd = () => {
      if (dragging) {
        el.style.transition = '';
        el.style.transform = '';
        if (dy > 110) close();
      }
      startY = null;
      dragging = false;
      dy = 0;
    };

    el.addEventListener('touchstart', onStart, { passive: true });
    el.addEventListener('touchmove', onMove, { passive: false });
    el.addEventListener('touchend', onEnd);
    el.addEventListener('touchcancel', onEnd);
    return () => {
      el.removeEventListener('touchstart', onStart);
      el.removeEventListener('touchmove', onMove);
      el.removeEventListener('touchend', onEnd);
      el.removeEventListener('touchcancel', onEnd);
    };
  }, []);

  const pickTimer = (min: number) => {
    setSleepTimer(min);
    setMenuOpen(false);
  };

  const playCls = `btn-ctrl btn-main${isPlaying.value ? ' is-playing' : ''}${isLoading.value ? ' is-loading' : ''}`;
  const touch = { onPointerDownCapture: touchPage, onTouchStartCapture: touchPage, onMouseDownCapture: touchPage, onKeyDownCapture: touchPage };

  return (
    <section class={`player-sheet${open ? ' open' : ''}`} id="playerSheet" aria-label="ตัวเล่นเพลง" ref={sheetRef}>
      <div class="sheet-inner">
        <div class="sheet-head">
          <button class="btn-collapse" id="sheetClose" type="button" aria-label="ย่อตัวเล่น" onClick={close}>
            <Icon name="chev-down" />
          </button>
          <span>กำลังเล่น</span>
          <span class="spacer" />
        </div>

        <div class="sheet-body">
          <div class="cover-container">
            <img class="cover-art" src={song ? thumbUrl(song) || PLACEHOLDER_COVER : PLACEHOLDER_COVER} alt="Cover" />
          </div>

          <div>
            <div class="song-title">{song ? song.title : 'ยังไม่ได้เลือกเพลง'}</div>
            <div class={`status-text${st.error ? ' error' : ''}`}>{st.text}</div>
          </div>

          <div class="seek-row">
            <span class="time">{curText.value}</span>
            <div class="seek-wrap">
              <div class="seek-rail" aria-hidden="true">
                <div class="seek-buffered" style={{ width: `${bufferedPct.value}%` }} />
                <div class="seek-played" style={{ width: `${seekValue.value / 10}%` }} />
              </div>
              <input
                type="range"
                id="seekBar"
                min={0}
                max={1000}
                step={1}
                value={seekValue.value}
                disabled={seekDisabled.value}
                aria-label="ตำแหน่งเพลง"
                onInput={(e) => seekInput(Number((e.currentTarget as HTMLInputElement).value))}
                onChange={(e) => seekCommit(Number((e.currentTarget as HTMLInputElement).value))}
                {...touch}
              />
            </div>
            <span class="time">{durText.value}</span>
          </div>

          <div class="controls-wrap">
            {menuOpen && (
              <div class="timer-menu" id="timerMenu">
                <div class="timer-title">ตั้งเวลาปิดเพลง</div>
                {TIMER_OPTIONS.map((m) => (
                  <button key={m} type="button" onClick={() => pickTimer(m)}>{m} นาที</button>
                ))}
                {left > 0 && <button type="button" id="timerCancel" onClick={() => pickTimer(0)}>ยกเลิกการตั้งเวลา</button>}
              </div>
            )}
            <div class="controls">
              <button
                class={`btn-ctrl btn-aux${repeatOne.value ? ' active' : ''}`}
                id="repeatBtn"
                type="button"
                aria-label="วนซ้ำเพลงนี้"
                aria-pressed={repeatOne.value}
                onClick={toggleRepeat}
              >
                <Icon name="repeat1" />
              </button>
              <button class="btn-ctrl" id="prevBtn" type="button" aria-label="เพลงก่อนหน้า" disabled={historyLen.value === 0} onClick={() => void playPrev()}>
                <Icon name="prev" />
              </button>
              <button
                class={playCls}
                id="playBtn"
                type="button"
                aria-label={isPlaying.value ? 'หยุดชั่วคราว' : 'เล่น'}
                disabled={!song}
                onClick={togglePlay}
                {...touch}
              >
                <Icon name="play" class="ic-play" />
                <Icon name="pause" class="ic-pause" />
                <span class="spin" aria-hidden="true" />
              </button>
              <button class="btn-ctrl" id="nextBtn" type="button" aria-label="เพลงถัดไป" disabled={!song} onClick={() => void playNext()}>
                <Icon name="next" />
              </button>
              <button
                class={`btn-ctrl btn-aux${left > 0 ? ' active' : ''}`}
                id="sleepBtn"
                type="button"
                aria-label="ตั้งเวลาปิดเพลง"
                onClick={() => setMenuOpen((v) => !v)}
              >
                <Icon name="moon" />
                {left > 0 && <span class="badge" id="sleepBadge">{left}</span>}
              </button>
            </div>
          </div>

          <button class="btn-fix" id="fixAudioBtn" type="button" onClick={fixAudio}>ไม่มีเสียง? เชื่อมต่อเสียงใหม่</button>
        </div>
      </div>
    </section>
  );
}