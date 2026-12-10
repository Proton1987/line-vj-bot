import type { ComponentChildren } from 'preact';
import type { Song } from '../types';
import { fmtTime, thumbUrl } from '../utils';
import { PlusIcon, XIcon } from './Icons';

interface Props {
  song: Song;
  label?: ComponentChildren;
  buttonText: string;
  side?: 'add' | 'remove' | 'none';
  onPlay: () => void;
  onSide?: () => void;
}

export function SongCard({ song, label, buttonText, side = 'none', onPlay, onSide }: Props) {
  const dur = song.duration > 0 ? ` · ${fmtTime(song.duration)}` : '';

  const sideClick = (e: MouseEvent) => {
    e.stopPropagation(); // ไม่ให้การ์ดทั้งใบถูกนับว่ากด "เล่น"
    onSide?.();
  };

  return (
    <div class="item-card" onClick={onPlay}>
      <img class="item-thumb" src={thumbUrl(song)} alt="" loading="lazy" />
      <div class="item-info">
        <div class="item-title">{label}{song.title}</div>
        <div class="item-channel">{song.channelTitle}{dur}</div>
      </div>
      {side === 'add' && (
        <button class="icon-btn btn-add" type="button" aria-label="เพิ่มเข้าคิว" onClick={sideClick}><PlusIcon /></button>
      )}
      {side === 'remove' && (
        <button class="icon-btn btn-remove" type="button" aria-label="เอาออกจากคิว" onClick={sideClick}><XIcon /></button>
      )}
      <button class="btn-sm btn-play-now" type="button">{buttonText}</button>
    </div>
  );
}