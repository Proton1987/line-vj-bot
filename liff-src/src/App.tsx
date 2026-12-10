import { useEffect } from 'preact/hooks';
import { currentSong, showRecent } from './state/store';
import { Sprite } from './components/Icons';
import { SearchBar } from './components/SearchBar';
import { RecentBox } from './components/RecentBox';
import { ResultList } from './components/ResultList';
import { QueueList } from './components/QueueList';
import { MiniPlayer } from './components/MiniPlayer';
import { PlayerSheet } from './components/PlayerSheet';
import { Toast } from './components/Toast';

export function App() {
  const hasSong = !!currentSong.value;
  const recent = showRecent.value;

  // เว้นที่ล่างของรายการไม่ให้ mini-player บัง (CSS ผูกกับ body.has-mini)
  useEffect(() => {
    document.body.classList.toggle('has-mini', hasSong);
  }, [hasSong]);

  return (
    <>
      <Sprite />
      <div class="container">
        <SearchBar />

        <main class="content">
          {recent ? (
            <RecentBox />
          ) : (
            <div id="resultsSection">
              <div class="section-title">ผลการค้นหา</div>
              <ResultList />
            </div>
          )}

          <div class="section-title">เพลงถัดไป (เล่นอัตโนมัติ)</div>
          <QueueList />
        </main>
      </div>

      <MiniPlayer />
      <PlayerSheet />
      <Toast />
    </>
  );
}