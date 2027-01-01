import { createApp } from './app.js';
import { loadConfig } from './config.js';

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

async function main(): Promise<void> {
  const cfg = loadConfig(process.env);

  // 公网暴露保护：非回环地址必须显式提供 NEXUS_ADMIN_PASSWORD（仅用于非交互初始化）
  if (!LOOPBACK.has(cfg.bind) && !cfg.adminPassword && !cfg.container) {
    process.stderr.write(
      `[NexusControl] 拒绝启动：NEXUS_BIND=${cfg.bind} 将服务暴露到非本机地址，但没有设置 NEXUS_ADMIN_PASSWORD。\n` +
        `请设置环境变量 NEXUS_ADMIN_PASSWORD（非交互初始化主密码），或改回 NEXUS_BIND=127.0.0.1。\n`,
    );
    process.exit(1);
  }

  const app = await createApp({ env: process.env });
  try {
    const { port, url } = await app.start();
    process.stdout.write(
      `[NexusControl] 已启动 (${cfg.mode} 模式)\n` +
        `  地址: ${url}\n` +
        `  绑定: ${cfg.bind}:${port}\n` +
        `  数据: ${cfg.dataDir}\n` +
        `  初始化: ${app.auth.isInitialized() ? '已完成' : '未完成（首次访问将进入设置向导）'}\n`,
    );
  } catch (err) {
    const e = err as { code?: string; message?: string };
    process.stderr.write(`[NexusControl] 启动失败: ${e.message ?? String(err)}\n`);
    await app.close().catch(() => undefined);
    process.exit(e.code === 'PORT_IN_USE' ? 2 : 1);
  }

  const shutdown = async (sig: string) => {
    process.stdout.write(`[NexusControl] 收到 ${sig}，正在关闭...\n`);
    await app.close().catch(() => undefined);
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  process.stderr.write(`[NexusControl] 致命错误: ${(err as Error).stack ?? String(err)}\n`);
  process.exit(1);
});
