/**
 * 内置 Ed25519 信任根（ADR-004）：验证插件 manifest 与 plugins.json 索引。
 * 公钥随控制台镜像分发；轮换走新旧公钥并存窗口；吊销走 registry revokedKeys + 本地 revoked 标记。
 */
export interface TrustedKey {
  keyId: string;
  /** SPKI DER 的 base64 编码 Ed25519 公钥 */
  publicKey: string;
  notBefore?: string;
  notAfter?: string;
}

export const BUILTIN_TRUSTED_KEYS: TrustedKey[] = [
  {
    keyId: 'nexus-release-2027',
    publicKey: 'MCowBQYDK2VwAyEAAEBo7gKbAPZ7zs7JwhQ7zOwjSkLKH3djd32KlRZ0y/U=',
    notBefore: '2027-01-01T00:00:00Z',
    notAfter: '2029-01-01T00:00:00Z',
  },
];
