import { addToQueue, playSong } from '../audio/engine';
import { searchResults, searchState } from '../state/store';
import { SongCard } from './SongCard';

export function ResultList() {
  const state = searchState.value;

  if (state === 'ok') {
    return (
      <div id="searchResults" class="list-container">
        {searchResults.value.map((song) => (
          <SongCard
            key={song.videoId}
            song={song}
            buttonText="เล่นเพลงนี้"
            side="add"
            onPlay={() => void playSong(song)}
            onSide={() => addToQueue(song)}
          />
        ))}
      </div>
    );
  }

  const notes: Record<string, { text: string; error?: boolean }> = {
    idle: { text: 'พิมพ์ชื่อเพลงด้านบนเพื่อค้นหา' },
    loading: { text: '⏳ กำลังค้นหา...' },
    empty: { text: 'ไม่พบผลการค้นหา' },
    rate: { text: 'ค้นหาถี่เกินไป รอสักครู่แล้วลองใหม่', error: true },
    error: { text: 'ค้นหาไม่สำเร็จ', error: true },
  };
  const note = notes[state];

  return (
    <div id="searchResults" class="list-container">
      <div class="empty-note" style={note.error ? { color: '#e53935' } : undefined}>{note.text}</div>
    </div>
  );
}