// ชุดไอคอนของระบบ: วาดบนกริด 24x24 จัดกึ่งกลางด้วยสายตา (optical center) ทุกตัว
// ประกาศครั้งเดียวเป็น sprite แล้วเรียกใช้ด้วย <Icon name="..." />
export type IconName = 'play' | 'pause' | 'next' | 'prev' | 'repeat1' | 'moon' | 'chev-down';

export function Sprite() {
  return (
    <svg width="0" height="0" style={{ position: 'absolute' }} aria-hidden="true" focusable="false">
      <defs>
        <symbol id="i-play" viewBox="0 0 24 24"><path d="M7.9 6.2 17.9 12 7.9 17.8z" fill="currentColor" stroke="currentColor" strokeWidth="2.6" strokeLinejoin="round"/></symbol>
        <symbol id="i-pause" viewBox="0 0 24 24"><rect x="6.6" y="5.2" width="3.8" height="13.6" rx="1.9" fill="currentColor"/><rect x="13.6" y="5.2" width="3.8" height="13.6" rx="1.9" fill="currentColor"/></symbol>
        <symbol id="i-next" viewBox="0 0 24 24"><path d="M5.2 6.2 14.2 12 5.2 17.8z" fill="currentColor" stroke="currentColor" strokeWidth="2.4" strokeLinejoin="round"/><rect x="17.6" y="5.2" width="2.8" height="13.6" rx="1.4" fill="currentColor"/></symbol>
        <symbol id="i-prev" viewBox="0 0 24 24"><path d="M18.8 6.2 9.8 12l9 5.8z" fill="currentColor" stroke="currentColor" strokeWidth="2.4" strokeLinejoin="round"/><rect x="3.6" y="5.2" width="2.8" height="13.6" rx="1.4" fill="currentColor"/></symbol>
        <symbol id="i-repeat1" viewBox="0 0 24 24"><g fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M4.5 12.5V11a4 4 0 0 1 4-4H14"/><path d="M19.5 11.5V13a4 4 0 0 1-4 4H10"/><path d="M10.8 10.9 12.4 9.8v5" strokeWidth="1.8"/></g><g fill="currentColor" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round"><path d="M14.6 4.3 19.6 7l-5 2.7z"/><path d="M9.4 14.3 4.4 17l5 2.7z"/></g></symbol>
        <symbol id="i-moon" viewBox="0 0 24 24"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round"/><path d="M17.6 2.8l.9 2.1 2.1.9-2.1.9-.9 2.1-.9-2.1-2.1-.9 2.1-.9z" fill="currentColor" stroke="currentColor" strokeWidth=".8" strokeLinejoin="round"/></symbol>
        <symbol id="i-chev-down" viewBox="0 0 24 24"><path d="M6.5 9.5 12 15l5.5-5.5" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round"/></symbol>
      </defs>
    </svg>
  );
}

export function Icon({ name, class: cls }: { name: IconName; class?: string }) {
  return (
    <svg class={cls} aria-hidden="true">
      <use href={`#i-${name}`} />
    </svg>
  );
}

// ไอคอนเล็กที่ใช้บนการ์ดเพลง / แถบค้นหา (เส้นตรงมุมมน ชุดเดียวกัน)
export function PlusIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" d="M12 5v14M5 12h14" />
    </svg>
  );
}

export function XIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" d="M6 6l12 12M18 6 6 18" />
    </svg>
  );
}

export function SearchIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" d="M10.5 18a7.5 7.5 0 1 1 0-15 7.5 7.5 0 0 1 0 15zm5.5-2 5 5" />
    </svg>
  );
}