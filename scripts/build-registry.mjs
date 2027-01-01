#!/usr/bin/env node
// 构建插件市场索引 plugins.json：node scripts/build-registry.mjs --dir <仓库目录> --key <私钥文件> [--base https://raw.githubusercontent.com/tyz2028/nexus-plugins/main]
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { KEY_ID, canonicalize, hashFileTree, loadPrivateKey, manifestClean, signPluginDir, signText } from './sign-lib.mjs';

const args = process.argv.slice(2);
const getArg = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
};
const repoDir = path.resolve(getArg('--dir', '.'));
const base = getArg('--base', 'https://raw.githubusercontent.com/tyz2028/nexus-plugins/main').replace(/\/+$/, '');
const keyFile = getArg('--key', process.env.NEXUS_PLUGIN_PRIVATE_KEY_FILE || '');
const keyText = keyFile ? fs.readFileSync(keyFile, 'utf8') : process.env.NEXUS_PLUGIN_PRIVATE_KEY || '';
if (!keyText) {
  console.error('缺少私钥：--key <私钥文件> 或 NEXUS_PLUGIN_PRIVATE_KEY');
  process.exit(1);
}
const privateKey = loadPrivateKey(keyText);
const pluginsRoot = path.join(repoDir, 'plugins');
const pkgDir = path.join(repoDir, 'packages');
fs.mkdirSync(pkgDir, { recursive: true });

const entries = [];
for (const name of fs.readdirSync(pluginsRoot).sort()) {
  const dir = path.join(pluginsRoot, name);
  if (!fs.statSync(dir).isDirectory()) continue;
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'plugin.json'), 'utf8'));
  const clean = manifestClean(manifest);
  const tgzName = `${manifest.id}-${manifest.version}.tgz`;
  const tgzPath = path.join(pkgDir, tgzName);
  // 以插件目录名作为压缩包顶层目录
  execFileSync('tar', ['-czf', tgzPath, '-C', pluginsRoot, name], { stdio: 'inherit' });
  const sha256 = crypto.createHash('sha256').update(fs.readFileSync(tgzPath)).digest('hex');
  const sig = signPluginDir(dir, privateKey);
  entries.push({ ...clean, url: `${base}/packages/${tgzName}`, sha256, signature: sig.signature, keyId: KEY_ID });
  console.log(`已打包 ${manifest.id}@${manifest.version} → packages/${tgzName}`);
}
const index = {
  version: 1,
  generatedAt: new Date().toISOString(),
  plugins: entries,
  keyId: KEY_ID,
  signature: signText(privateKey, canonicalize(entries)),
};
fs.writeFileSync(path.join(repoDir, 'plugins.json'), JSON.stringify(index, null, 2) + '\n');
console.log(`已写入 plugins.json：${entries.length} 个插件，签名 keyId=${KEY_ID}`);
