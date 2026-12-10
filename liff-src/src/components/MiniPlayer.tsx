import { playNext, togglePlay } from '../audio/engine';
import { currentSong, isLoading, isPlaying, seekValue, sheetOpen, status } from '../state/store';
import { PLACEHOLDER_COVER, thumbUrl } from '../utils';
import { Icon } from './Icons';

// แถบเล่นเพลงติดล่าง (ซ่อนจนกว่าจะเลือกเพลง) แตะเพื่อเปิดหน้าตัวเล่นเต็มจอ
export function MiniPlayer() {
  const song = currentSong.value;
  const st = status.value;
  const playCls = `mini-btn mini-play${isPlaying.value ? ' is-playing' : ''}${isLoading.value ? ' is-loading' : ''}`;

  return (
    <div class="mini-player" id="miniPlayer" hidden={!song}>
      <div class="mini-inner">
        <button class="mini-open" id="miniOpen" type="button" aria-label="เปิดหน้าตัวเล่น" onClick={() => { sheetOpen.value = true; }}>
          <img class="mini-thumb" src={song ? thumbUrl(song) || PLACEHOLDER_COVER : PLACEHOLDER_COVER} alt="" />
          <span class="mini-text">
            <div class="mini-title">{song?.title}</div>
            <div class={`mini-status${st.error ? ' error' : ''}`}>{st.text}</div>
          </span>
        </button>
        <button class={playCls} type="button" aria-label="เล่น/หยุด" onClick={togglePlay}>
          <Icon name="play" class="ic-play" />
          <Icon name="pause" class="ic-pause" />
          <span class="spin" aria-hidden="true" />
        </button>
        <button class="mini-btn" type="button" aria-label="เพลงถัดไป" onClick={() => void playNext()}>
          <Icon name="next" />
        </button>
        <div class="mini-progress" style={{ width: `${seekValue.value / 10}%` }} />
      </div>
    </div>
  );
}