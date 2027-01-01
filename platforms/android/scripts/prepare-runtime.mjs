#!/usr/bin/env node
// 为 Android APK 准备内置 Node.js 运行时（Termux bionic 构建）与纯 JS 服务端载荷。
// 原理：
//  1. 下载 Termux aarch64 / arm 的 nodejs 及其共享库依赖 deb，解出 node 可执行文件与依赖闭包。
//  2. 将 versioned soname（如 libcrypto.so.4、libicuuc.so.79）统一规范为 lib*.so 短名，并在 .dynstr 内原地修补 DT_NEEDED / DT_SONAME。
//  3. 输出到 app/src/main/jniLibs/<abi>/lib*.so 并开启 extractNativeLibs，安装时由 PackageManager 解压到 nativeLibraryDir。
//     Android 10+ 允许直接 execve 应用 nativeLibraryDir 下的文件（而 data 目录禁止 exec）。
//  4. 服务端 dist + 8 个纯 JS 依赖（ws/ssh2/asn1/bcrypt-pbkdf/safer-buffer/tweetnacl/yaml/fflate）打进 assets/server，
//     在手机上以 Node 内置 node:sqlite + scrypt 回退运行，无需任何 .node 原生扩展。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_DIR = path.resolve(__dirname, '..', 'app');
const REPO_ROOT = path.resolve(APP_DIR, '..', '..', '..');
const CACHE_DIR = process.env.NEXUS_ANDROID_CACHE || path.join(process.env.HOME || '/tmp', '.cache', 'nexus-android-runtime');
const MIRRORS = [
  ...(process.env.TERMUX_MIRROR ? [process.env.TERMUX_MIRROR] : []),
  'https://packages.termux.dev/apt/termux-main',
  'https://mirrors.tuna.tsinghua.edu.cn/termux/apt/termux-main',
];
const ABIS = [
  { abi: 'arm64-v8a', termux: 'aarch64' },
  { abi: 'armeabi-v7a', termux: 'arm' },
];
const NODE_PKGS = ['nodejs', 'libc++', 'openssl', 'openssl3', 'c-ares', 'libicu', 'libsqlite', 'zlib', 'libffi', 'libandroid-support', 'ca-certificates'];
const SYSTEM_LIBS = new Set(['libc.so', 'libm.so', 'libdl.so', 'liblog.so', 'libandroid.so', 'libstdc++.so']);
const PURE_JS_MODULES = ['ws', 'ssh2', 'asn1', 'bcrypt-pbkdf', 'safer-buffer', 'tweetnacl', 'yaml', 'fflate'];

fs.mkdirSync(CACHE_DIR, { recursive: true });

async function fetchBuf(url) {
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(120000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    } catch (err) {
      if (attempt === 4) throw err;
      await new Promise((r) => setTimeout(r, 1500 * attempt));
    }
  }
}

async function fetchFromMirrors(relPath) {
  let lastErr;
  for (const base of MIRRORS) {
    try {
      return await fetchBuf(`${base}/${relPath}`);
    } catch (err) {
      lastErr = err;
      console.warn(`[runtime] 镜像不可用，切换下一镜像：${base} (${err.message})`);
    }
  }
  throw lastErr;
}

function parsePackagesIndex(text) {
  const map = new Map();
  for (const stanza of text.split('\n\n')) {
    const lines = stanza.split('\n');
    const fields = {};
    let current = null;
    for (const line of lines) {
      if (/^\S/.test(line)) {
        const idx = line.indexOf(':');
        if (idx > 0) {
          current = line.slice(0, idx);
          fields[current] = line.slice(idx + 1).trim();
        }
      } else if (current && line.startsWith(' ')) {
        fields[current] += '\n' + line.trim();
      }
    }
    if (fields.Package && fields.Filename) map.set(fields.Package, fields);
  }
  return map;
}

// ---------------- ELF 解析与 .dynstr 原地修补 ----------------
function parseElf(buf) {
  const is64 = buf[4] === 2;
  const le = buf[5] === 1;
  if (!le) throw new Error('仅支持小端 ELF');
  const u16 = (o) => buf.readUInt16LE(o);
  const u32 = (o) => buf.readUInt32LE(o);
  const u64 = (o) => Number(buf.readBigUInt64LE(o));

  let shoff, shentsize, shnum, shstrndx, phentsize, phnum, phoff;
  if (is64) {
    phoff = Number(u64(32)); phentsize = u16(54); phnum = u16(56);
    shoff = u64(40); shentsize = u16(58); shnum = u16(60); shstrndx = u16(62);
  } else {
    phoff = u32(28); phentsize = u16(42); phnum = u16(44);
    shoff = u32(32); shentsize = u16(46); shnum = u16(48); shstrndx = u16(50);
  }

  // PT_LOAD 段：把 DT_STRTAB 虚拟地址换算成文件偏移（兜底用）
  const loads = [];
  for (let i = 0; i < phnum; i++) {
    const p = phoff + i * phentsize;
    if (u32(p) !== 1) continue; // PT_LOAD
    if (is64) loads.push({ off: u64(p + 8), vaddr: u64(p + 16), filesz: u64(p + 32) });
    else loads.push({ off: u32(p + 4), vaddr: u32(p + 8), filesz: u32(p + 16) });
  }

  let dynstr = null, soname = null, needed = [];
  for (let i = 0; i < shnum; i++) {
    const s = shoff + i * shentsize;
    const type = u32(s + 4);
    const off = is64 ? u64(s + 24) : u32(s + 16);
    const size = is64 ? u64(s + 32) : u32(s + 20);
    const linkFixed = is64 ? u32(s + 40) : u32(s + 24); // ELF64 sh_link at +40, ELF32 at +24
    if (type === 6) { // SHT_DYNAMIC
      const entSize = is64 ? 16 : 8;
      const strSec = shoff + linkFixed * shentsize;
      const strOff = is64 ? u64(strSec + 24) : u32(strSec + 16);
      const strSize = is64 ? u64(strSec + 32) : u32(strSec + 20);
      dynstr = { off: strOff, size: strSize };
      for (let d = off; d + entSize <= off + size; d += entSize) {
        const tag = is64 ? Number(buf.readBigInt64LE(d)) : buf.readInt32LE(d);
        const val = is64 ? Number(buf.readBigUInt64LE(d + 8)) : u32(d + 4);
        if (tag === 0) break;
        if (tag === 1 || tag === 14) {
          let end = val;
          while (end < strSize && buf[strOff + end] !== 0) end++;
          const name = buf.toString('utf8', strOff + val, strOff + end);
          if (tag === 1) needed.push(name);
          else soname = name;
        }
      }
    }
  }
  if (!dynstr) {
    for (const l of loads) void l;
    throw new Error('未找到 SHT_DYNAMIC 段');
  }
  return { needed, soname, dynstr };
}

function patchElfStrings(buf, mapping) {
  const elf = parseElf(buf);
  const { off, size } = elf.dynstr;
  for (const [oldName, newName] of Object.entries(mapping)) {
    if (newName.length > oldName.length) throw new Error(`新 soname 长度不能超过旧值：${oldName} -> ${newName}`);
    const needle = Buffer.from(oldName + '\0', 'utf8');
    const repl = Buffer.alloc(needle.length, 0);
    repl.write(newName, 0, 'utf8');
    for (let i = off; i + needle.length <= off + size; i++) {
      if ((i === off || buf[i - 1] === 0) && buf.subarray(i, i + needle.length).equals(needle)) {
        repl.copy(buf, i);
      }
    }
  }
  return buf;
}

function shortSoName(name) {
  const idx = name.indexOf('.so');
  return idx >= 0 ? name.slice(0, idx + 3) : name;
}

async function ensureDebs(termuxArch) {
  const indexPath = path.join(CACHE_DIR, `Packages-${termuxArch}.gz`);
  const { gunzipSync } = await import('node:zlib');
  let indexText;
  if (fs.existsSync(indexPath) && Date.now() - fs.statSync(indexPath).mtimeMs < 6 * 3600 * 1000) {
    indexText = gunzipSync(fs.readFileSync(indexPath)).toString('utf8');
  } else {
    const gz = await fetchFromMirrors(`dists/stable/main/binary-${termuxArch}/Packages.gz`);
    fs.writeFileSync(indexPath, gz);
    indexText = gunzipSync(gz).toString('utf8');
  }
  const pkgs = parsePackagesIndex(indexText);
  const extractRoot = path.join(CACHE_DIR, `rootfs-${termuxArch}`);
  const stamp = path.join(extractRoot, '.versions.json');
  const wantVers = {};
  for (const name of NODE_PKGS) {
    const info = pkgs.get(name);
    if (info) wantVers[name] = info.Version;
  }
  let cachedVers = {};
  try { cachedVers = JSON.parse(fs.readFileSync(stamp, 'utf8')); } catch {}
  const usrRoot = path.join(extractRoot, 'data/data/com.termux/files/usr');
  if (JSON.stringify(cachedVers) !== JSON.stringify(wantVers) || !fs.existsSync(path.join(usrRoot, 'bin/node'))) {
    fs.rmSync(extractRoot, { recursive: true, force: true });
    fs.mkdirSync(extractRoot, { recursive: true });
    for (const [name, ver] of Object.entries(wantVers)) {
      const info = pkgs.get(name);
      const debPath = path.join(CACHE_DIR, path.basename(info.Filename).replace(/:/g, '_'));
      if (!fs.existsSync(debPath) || crypto.createHash('sha256').update(fs.readFileSync(debPath)).digest('hex') !== info.SHA256) {
        console.log(`[runtime] 下载 ${name} ${ver} (${termuxArch})`);
        const buf = await fetchFromMirrors(info.Filename);
        if (crypto.createHash('sha256').update(buf).digest('hex') !== info.SHA256) throw new Error(`${name} SHA256 校验失败`);
        fs.writeFileSync(debPath, buf);
      }
      const work = path.join(CACHE_DIR, `work-${termuxArch}-${name}`);
      fs.rmSync(work, { recursive: true, force: true });
      fs.mkdirSync(work, { recursive: true });
      execFileSync('ar', ['x', debPath], { cwd: work });
      const dataTar = fs.readdirSync(work).find((f) => f.startsWith('data.tar'));
      if (dataTar) execFileSync('tar', ['-xf', path.join(work, dataTar), '-C', extractRoot]);
      fs.rmSync(work, { recursive: true, force: true });
    }
    fs.writeFileSync(stamp, JSON.stringify(wantVers));
  }
  return path.join(extractRoot, 'data/data/com.termux/files');
}

function walkFiles(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walkFiles(p));
    else out.push(p);
  }
  return out;
}

async function buildAbi({ abi, termux: termuxArch }) {
  const rootfs = await ensureDebs(termuxArch);
  const libRoot = path.join(rootfs, 'usr/lib');
  const allLibs = walkFiles(libRoot).filter((p) => /lib[^/]*\.so(\.\d+)*$/.test(p) && !p.endsWith('.a'));
  const bySoname = new Map();
  for (const f of allLibs) {
    try {
      const real = fs.realpathSync(f);
      const elf = parseElf(fs.readFileSync(real));
      const key = elf.soname || path.basename(f);
      if (!bySoname.has(key)) bySoname.set(key, real);
    } catch { /* 非 ELF 忽略 */ }
  }

  const nodeBin = path.join(rootfs, 'usr/bin/node');
  const queue = parseElf(fs.readFileSync(nodeBin)).needed.slice();
  const picked = new Map(); // soname -> file path
  const missing = [];
  while (queue.length) {
    const soname = queue.shift();
    if (SYSTEM_LIBS.has(soname) || picked.has(soname)) continue;
    const file = bySoname.get(soname);
    if (!file) { missing.push(soname); continue; }
    picked.set(soname, file);
    for (const n of parseElf(fs.readFileSync(file)).needed) queue.push(n);
  }
  if (missing.length) {
    throw new Error(`[runtime] ${abi} 缺少共享库依赖：${[...new Set(missing)].join(', ')}`);
  }

  // 规划目标短名，检测冲突
  const renameMap = {};
  const usedNames = new Map();
  for (const soname of picked.keys()) {
    const short = shortSoName(soname);
    if (usedNames.has(short) && usedNames.get(short) !== soname) {
      throw new Error(`soname 短名冲突：${usedNames.get(short)} 与 ${soname} -> ${short}`);
    }
    usedNames.set(short, soname);
    renameMap[soname] = short;
  }

  const jniDir = path.join(APP_DIR, 'src/main/jniLibs', abi);
  fs.rmSync(jniDir, { recursive: true, force: true });
  fs.mkdirSync(jniDir, { recursive: true });

  // node 可执行文件 -> libnexusnode.so
  const nodeBuf = Buffer.from(fs.readFileSync(nodeBin));
  fs.writeFileSync(path.join(jniDir, 'libnexusnode.so'), patchElfStrings(nodeBuf, renameMap), { mode: 0o755 });
  for (const [soname, file] of picked.entries()) {
    const short = renameMap[soname];
    const buf = Buffer.from(fs.readFileSync(file));
    const patched = patchElfStrings(buf, renameMap);
    fs.writeFileSync(path.join(jniDir, short), patched, { mode: 0o755 });
  }
  const sizeMb = (walkFiles(jniDir).reduce((s, f) => s + fs.statSync(f).size, 0) / 1048576).toFixed(1);
  console.log(`[runtime] ${abi}: ${picked.size} 个共享库 + node 运行时，共 ${sizeMb} MB`);
}

function buildServerPayload() {
  const out = path.join(APP_DIR, 'src/main/assets/server');
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(path.join(out, 'node_modules'), { recursive: true });
  // 某些 job（如 Android）只准备 Java/SDK，未在仓库根执行 npm ci，这里自检并补齐构建依赖
  if (!fs.existsSync(path.join(REPO_ROOT, 'node_modules/.bin/tsc')) || PURE_JS_MODULES.some((m) => !fs.existsSync(path.join(REPO_ROOT, 'node_modules', m)))) {
    console.log('[runtime] 根目录缺少构建依赖，自动执行 npm ci …');
    execFileSync('npm', ['ci', '--no-audit', '--no-fund'], { cwd: REPO_ROOT, stdio: 'inherit' });
  }
  execFileSync('npm', ['run', 'build'], { cwd: REPO_ROOT, stdio: 'inherit' });
  fs.cpSync(path.join(REPO_ROOT, 'dist'), path.join(out, 'dist'), { recursive: true });
  const rootPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  fs.writeFileSync(path.join(out, 'package.json'), JSON.stringify({ name: 'nexuscontrol', version: rootPkg.version, private: true, type: 'module' }, null, 2));
  for (const m of PURE_JS_MODULES) {
    const src = path.join(REPO_ROOT, 'node_modules', m);
    if (!fs.existsSync(src)) throw new Error(`缺少纯 JS 依赖：${m}（请先 npm ci）`);
    fs.cpSync(src, path.join(out, 'node_modules', m), { recursive: true });
  }
  // 附带 CA 证书链，保证手机端 Node 进程出站 HTTPS（模型服务商 / Octopus）正常校验
  for (const abiDir of ['rootfs-aarch64']) {
    const cert = path.join(CACHE_DIR, abiDir, 'data/data/com.termux/files/usr/etc/tls/cert.pem');
    if (fs.existsSync(cert)) fs.copyFileSync(cert, path.join(out, 'ca-certificates.crt'));
  }
  console.log(`[runtime] 服务端纯 JS 载荷已写入 assets/server (v${rootPkg.version})`);
}

const onlyPayload = process.argv.includes('--payload-only');
if (!onlyPayload) {
  for (const a of ABIS) await buildAbi(a);
}
buildServerPayload();
