#!/usr/bin/env node
// 生成插件签名密钥对：node scripts/plugin-keygen.mjs
import crypto from 'node:crypto';
const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const pub = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const priv = privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
console.log('公钥（写入 src/server/trusted-keys.ts 的 publicKey）:');
console.log(pub);
console.log('\n私钥（仅保存在本地/CI Secret，切勿提交）:');
console.log(priv);
