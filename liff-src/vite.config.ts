import { defineConfig } from 'vite';
import preact from '@preact/preset-vite';
import { fileURLToPath } from 'node:url';

// build แล้วส่งผลลัพธ์เข้า ../public (ที่ Express เสิร์ฟอยู่) เป็น
//   public/liff.html
//   public/liff-assets/liff.js
//   public/liff-assets/liff.css
// emptyOutDir: false เพื่อไม่ให้ลบไฟล์อื่นใน public/
export default defineConfig({
  plugins: [preact()],
  base: '/',
  build: {
    outDir: '../public',
    emptyOutDir: false,
    target: 'es2018', // WebView ของ LINE รุ่นเก่าก็เปิดได้
    cssCodeSplit: false,
    sourcemap: false,
    rollupOptions: {
      input: fileURLToPath(new URL('./liff.html', import.meta.url)),
      output: {
        entryFileNames: 'liff-assets/liff.js',
        chunkFileNames: 'liff-assets/[name].js',
        assetFileNames: 'liff-assets/liff[extname]',
      },
    },
  },
});