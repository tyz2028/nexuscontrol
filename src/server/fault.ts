import type { AppConfig } from './config.js';

/**
 * 故障注入读取器。规格要求失败路径通过环境变量注入，
 * 因此这里同时读取启动时快照与运行时的 process.env（便于测试动态切换）。
 */
export class Faults {
  constructor(private readonly cfg: AppConfig) {}

  has(name: string): boolean {
    if (this.cfg.faults.has(name)) return true;
    return (process.env.NEXUS_FAULT_INJECT ?? '')
      .split(',')
      .map((s) => s.trim())
      .includes(name);
  }
}

export class FaultError extends Error {
  constructor(
    public readonly fault: string,
    message: string,
  ) {
    super(message);
    this.name = 'FaultError';
  }
}
