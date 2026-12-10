export interface Song {
  videoId: string;
  title: string;
  channelTitle: string;
  duration: number; // วินาที (0 = ยังไม่ทราบ)
  placeholder?: boolean; // เพลงที่เปิดจากลิงก์ ?v= ที่ยังไม่รู้ชื่อจริง
}