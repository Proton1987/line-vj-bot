import { resetSearch, runSearch, searchText } from '../state/store';
import { closeLiff } from '../liff';
import { SearchIcon, XIcon } from './Icons';

export function SearchBar() {
  const onInput = (e: Event) => {
    const value = (e.currentTarget as HTMLInputElement).value;
    searchText.value = value;
    if (!value.trim()) resetSearch(); // ลบจนว่าง -> กลับไปหน้าประวัติ
  };

  return (
    <div class="topbar">
      <div class="topbar-row">
        <div class="search-box">
          <input
            type="text"
            id="searchInput"
            class="search-input"
            placeholder="ค้นหาเพลง..."
            enterKeyHint="search"
            autoComplete="off"
            value={searchText.value}
            onInput={onInput}
            onKeyDown={(e) => { if (e.key === 'Enter') void runSearch(); }}
          />
          <button class="btn-search" id="searchBtn" type="button" aria-label="ค้นหา" onClick={() => void runSearch()}>
            <SearchIcon />
          </button>
        </div>
        <button class="btn-close" id="closeBtn" type="button" aria-label="ปิดหน้าต่าง" onClick={closeLiff}>
          <XIcon />
        </button>
      </div>
    </div>
  );
}