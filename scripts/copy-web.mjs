import fs from 'node:fs';
import path from 'node:path';

const src = path.resolve('src/web');
const dest = path.resolve('dist/web');
fs.rmSync(dest, { recursive: true, force: true });
fs.cpSync(src, dest, { recursive: true });
console.log(`[build] 已复制静态资源 ${src} → ${dest}`);
