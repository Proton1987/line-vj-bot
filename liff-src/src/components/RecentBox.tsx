import { addToQueue, playSong } from '../audio/engine';
import { clearHistory, recentSearches, recentSongs, runSearch, searchText } from '../state/store';
import { SongCard } from './SongCard';

// ประวัติ: โชว์ตอนยังไม่ได้ค้นหา (มีข้อมูลเท่านั้น)
export function RecentBox() {
  const searchAgain = (q: string) => {
    searchText.value = q;
    void runSearch();
  };

  return (
    <div id="recentBox">
      <div class="section-head">
        <div class="section-title">ล่าสุด</div>
        <button class="link-btn" id="clearRecent" type="button" onClick={clearHistory}>ล้างประวัติ</button>
      </div>
      <div class="chips">
        {recentSearches.value.map((q) => (
          <button key={q} class="chip" type="button" onClick={() => searchAgain(q)}>{q}</button>
        ))}
      </div>
      <div class="list-container">
        {recentSongs.value.slice(0, 5).map((song) => (
          <SongCard
            key={song.videoId}
            song={song}
            buttonText="เล่นเลย"
            side="add"
            onPlay={() => void playSong(song)}
            onSide={() => addToQueue(song)}
          />
        ))}
      </div>
    </div>
  );
}