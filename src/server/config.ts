import path from 'node:path';

export type AppMode = 'local' | 'remote';

export interface AppConfig {
  port: number;
  bind: string;
  dataDir: string;
  mode: AppMode;
  adminPassword?: string;
  adminUser: string;
  /** 新实例默认 root/123456 自动引导（可用 NEXUS_DEFAULT_CREDENTIALS=0 关闭回到首次设密向导） */
  defaultCredentials: boolean;
  /** 外部统一网关默认 Bearer Key（可选，也可在控制台生成多枚网关密钥） */
  gatewayApiKey?: string;
  translateBackend?: string;
  remoteUrl?: string;
  faults: Set<string>;
  /** 退避基数，测试中用 NEXUS_RETRY_MS 覆盖（默认 60s） */
  retryBaseMs: number;
  /** 信任的反向代理层数，0 表示不信任 X-Forwarded-* */
  trustProxy: number;
  sessionTtlHours: number;
  isProduction: boolean;
  /** API 组限流（每 IP 每分钟），默认 600；压测时可通过 NEXUS_RATE_API_PER_MIN 提高 */
  rateApiPerMin: number;
  /** 认证组限流（每 IP 每分钟），默认 20；E2E 多用例登录可通过 NEXUS_RATE_AUTH_PER_MIN 提高 */
  rateAuthPerMin: number;
  /** 匿名公开组限流（每 IP 每分钟），默认 60；E2E 可通过 NEXUS_RATE_PUBLIC_PER_MIN 提高 */
  ratePublicPerMin: number;
  /** 容器内运行标记：由 compose 设置；宿主机暴露范围由端口映射控制 */
  container: boolean;
  /** 内置 cloudflared 免登录隧道（quick tunnel）配置 */
  cloudflaredPath?: string;
  tunnelAutostart: boolean;
  /** 插件市场索引地址（签名 JSON） */
  pluginRegistryUrl: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const faults = new Set(
    (env.NEXUS_FAULT_INJECT ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );
  const port = Number(env.NEXUS_PORT ?? 8080);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`NEXUS_PORT 非法: ${env.NEXUS_PORT}`);
  }
  const dataDir = path.resolve(env.NEXUS_DATA_DIR ?? path.join(process.cwd(), 'data'));
  return {
    port,
    bind: env.NEXUS_BIND ?? '0.0.0.0',
    dataDir,
    mode: env.NEXUS_MODE === 'remote' ? 'remote' : 'local',
    adminPassword: env.NEXUS_ADMIN_PASSWORD || undefined,
    adminUser: env.NEXUS_ADMIN_USER || 'root',
    defaultCredentials: env.NEXUS_DEFAULT_CREDENTIALS !== '0',
    gatewayApiKey: env.NEXUS_GATEWAY_API_KEY || undefined,
    translateBackend: env.NEXUS_TRANSLATE_BACKEND || undefined,
    remoteUrl: env.NEXUS_REMOTE_URL || undefined,
    faults,
    retryBaseMs: Number(env.NEXUS_RETRY_MS ?? 60_000),
    trustProxy: Number(env.NEXUS_TRUST_PROXY ?? 0),
    sessionTtlHours: Number(env.NEXUS_SESSION_TTL_HOURS ?? 12),
    isProduction: env.NODE_ENV === 'production',
    rateApiPerMin: Number(env.NEXUS_RATE_API_PER_MIN ?? 600),
    rateAuthPerMin: Number(env.NEXUS_RATE_AUTH_PER_MIN ?? 20),
    ratePublicPerMin: Number(env.NEXUS_RATE_PUBLIC_PER_MIN ?? 60),
    container: env.NEXUS_CONTAINER === '1',
    cloudflaredPath: env.NEXUS_CLOUDFLARED_PATH || undefined,
    tunnelAutostart: env.NEXUS_TUNNEL_AUTOSTART === '1',
    pluginRegistryUrl: env.NEXUS_PLUGIN_REGISTRY_URL || 'https://raw.githubusercontent.com/tyz2028/nexus-plugins/main/plugins.json',
  };
}

/** 对外状态里不暴露敏感配置 */
export function publicConfig(cfg: AppConfig) {
  return {
    mode: cfg.mode,
    bind: cfg.bind,
    port: cfg.port,
    translateBackendConfigured: Boolean(cfg.translateBackend),
    trustedProxyHops: cfg.trustProxy,
    faultsEnabled: cfg.faults.size > 0,
  };
}
