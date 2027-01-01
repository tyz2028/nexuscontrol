export interface NexusEvent {
  type: string;
  data: Record<string, unknown>;
  at: string;
}

type Listener = (ev: NexusEvent) => void;

/** 进程内事件总线，驱动 SSE 推送与前端状态刷新 */
export class EventBus {
  private listeners = new Set<Listener>();

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  publish(type: string, data: Record<string, unknown> = {}): void {
    const ev: NexusEvent = { type, data, at: new Date().toISOString() };
    for (const fn of this.listeners) {
      try {
        fn(ev);
      } catch {
        /* 单个订阅者异常不影响其他订阅者 */
      }
    }
  }
}
