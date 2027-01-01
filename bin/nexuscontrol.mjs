#!/usr/bin/env node
// NexusControl CLI 入口：确保原生模块可用后交给 dist/server/main.js 处理参数
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';

const require = createRequire(import.meta.url);
const args = process.argv.slice(2);
const noDbNeeded = args.some((a) => ['--version', '-v', 'version', '--help', '-h', 'help'].includes(a));

if (!noDbNeeded) {
  const probeDb = () => {
    const Database = require('better-sqlite3');
    const db = new Database(':memory:');
    db.close();
  };
  let dbError = null;
  try {
    probeDb();
  } catch (err) {
    dbError = err;
  }
  if (dbError) {
    // npm 12+ 默认拦截依赖的安装脚本（prebuild-install / node-gyp），导致原生绑定缺失。
    // 这里自动补跑 better-sqlite3 自带的 prebuild-install，下载或编译匹配当前 Node 的二进制。
    try {
      const pkgDir = path.dirname(require.resolve('better-sqlite3/package.json'));
      const candidates = [
        path.join(pkgDir, 'node_modules', 'prebuild-install', 'bin.js'),
        path.join(path.dirname(pkgDir), 'prebuild-install', 'bin.js'),
      ];
      const prebuildBin = candidates.find((p) => fs.existsSync(p));
      if (prebuildBin) {
        console.error('[nexuscontrol] 检测到 better-sqlite3 原生模块未就绪，正在自动安装预编译二进制…');
        const res = spawnSync(process.execPath, [prebuildBin], { cwd: pkgDir, stdio: 'inherit' });
        if (res.status !== 0) {
          console.error('[nexuscontrol] prebuild-install 未成功，请参考下方提示手动修复。');
        }
      }
    } catch {
      /* 忽略，下面统一重试并给出指引 */
    }
    try {
      probeDb();
      dbError = null;
      console.error('[nexuscontrol] 原生模块已就绪。');
    } catch {
      /* 保留原始错误 */
    }
  }
  if (dbError) {
    console.error('[nexuscontrol] 无法加载 better-sqlite3 原生模块：');
    console.error(String(dbError && dbError.message ? dbError.message : dbError).split('\n').slice(0, 3).join('\n'));
    console.error('');
    console.error('这通常是因为 npm 拦截了依赖的安装脚本。可任选一种方式修复：');
    console.error('  npm rebuild better-sqlite3 --allow-scripts=better-sqlite3');
    console.error('  npm install -g nexuscontrol --allow-scripts=better-sqlite3,ssh2,cpu-features');
    console.error('  或在 ~/.npmrc 中写入：allow-scripts=better-sqlite3,ssh2,cpu-features');
    console.error('若仍失败，请确认本机有可用的构建工具链（Linux: build-essential python3，Windows: VS Build Tools，macOS: xcode-select --install）。');
    process.exit(1);
  }
}

await import('../dist/server/main.js');
