#!/usr/bin/env node
// 为插件目录生成 signature.json：node scripts/plugin-sign.mjs <插件目录> [--key 私钥base64或PEM文件]
import fs from 'node:fs';
import path from 'node:path';
import { KEY_ID, loadPrivateKey, signPluginDir } from './sign-lib.mjs';

const args = process.argv.slice(2);
const dir = args[0];
if (!dir) {
  console.error('用法: node scripts/plugin-sign.mjs <插件目录> [--key 私钥文件]');
  process.exit(1);
}
let keyText = process.env.NEXUS_PLUGIN_PRIVATE_KEY || '';
const ki = args.indexOf('--key');
if (ki >= 0 && args[ki + 1]) keyText = fs.readFileSync(args[ki + 1], 'utf8');
if (!keyText) {
  console.error('缺少私钥：设置 NEXUS_PLUGIN_PRIVATE_KEY 或传入 --key <私钥文件>');
  process.exit(1);
}
const privateKey = loadPrivateKey(keyText);
const sig = signPluginDir(path.resolve(dir), privateKey);
fs.writeFileSync(path.join(dir, 'signature.json'), JSON.stringify({ keyId: KEY_ID, ...sig, signature: sig.signature }, null, 2) + '\n');
console.log(`已签名 ${path.resolve(dir)}（keyId=${KEY_ID}）`);
