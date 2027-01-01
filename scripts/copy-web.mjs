import fs from 'node:fs';
import path from 'node:path';

const src = path.resolve('src/web');
const dest = path.resolve('dist/web');
fs.rmSync(dest, { recursive: true, force: true });
fs.cpSync(src, dest, { recursive: true });
console.log(`[build] 已复制静态资源 ${src} → ${dest}`);

// 插件沙箱宿主是纯 .mjs（不参与 tsc 编译），单独复制到 dist/server
for (const name of ['plugin-host.mjs', 'octo-plugin-host.mjs']) {
  const hostSrc = path.resolve('src/server', name);
  const hostDest = path.resolve('dist/server', name);
  if (fs.existsSync(hostSrc)) {
    fs.mkdirSync(path.dirname(hostDest), { recursive: true });
    fs.copyFileSync(hostSrc, hostDest);
    console.log(`[build] 已复制插件宿主 ${hostSrc} → ${hostDest}`);
  }
}

const vendorSrc = path.resolve('src/server/vendor');
const vendorDest = path.resolve('dist/server/vendor');
if (fs.existsSync(vendorSrc)) {
  fs.mkdirSync(path.dirname(vendorDest), { recursive: true });
  fs.cpSync(vendorSrc, vendorDest, { recursive: true });
  console.log(`[build] 已复制 vendor SDK ${vendorSrc} → ${vendorDest}`);
}
