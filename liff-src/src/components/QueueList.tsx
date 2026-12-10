import { playFromAutoQueue, playFromUserQueue, removeFromUserQueue } from '../audio/engine';
import { autoQueue, currentSong, userQueue } from '../state/store';
import { SongCard } from './SongCard';

export function QueueList() {
  const mine = userQueue.value;
  const auto = autoQueue.value.slice(0, 5);

  if (mine.length === 0 && auto.length === 0) {
    return (
      <div id="queueList" class="list-container">
        <div class="empty-note">{currentSong.value ? 'ไม่มีเพลงถัดไป' : 'เลือกเพลงเพื่อเริ่มคิวอัตโนมัติ'}</div>
      </div>
    );
  }

  return (
    <div id="queueList" class="list-container">
      {mine.map((song, idx) => (
        <SongCard
          key={`u-${song.videoId}`}
          song={song}
          label={<span class="q-tag">คิวของฉัน</span>}
          buttonText="เล่นเลย"
          side="remove"
          onPlay={() => playFromUserQueue(idx)}
          onSide={() => removeFromUserQueue(idx)}
        />
      ))}
      {auto.map((song, idx) => (
        <SongCard
          key={`a-${song.videoId}`}
          song={song}
          label={`${idx + 1}. `}
          buttonText="เล่นเลย"
          onPlay={() => playFromAutoQueue(idx)}
        />
      ))}
    </div>
  );
}