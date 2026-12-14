import { printError } from '@/utils/print';
import { CONTEXT_SIZE } from './context';

interface Session<T> {
  running: boolean;
  timer?: NodeJS.Timeout;
  pending: T[];
  firstAt: number;
}

/** 每个会话一轮在跑、一轮待处理。防抖到期和上一轮完成均可唤醒待处理轮次。 */
export class SessionQueue<T> {
  private sessions = new Map<number, Session<T>>();

  constructor(
    private readonly run: (id: number, batch: T[]) => Promise<void>,
    private readonly maxDelay: number | (() => number) = 3500,
    private readonly batchSize = () => CONTEXT_SIZE,
  ) {}

  busy(id: number) {
    return this.sessions.has(id);
  }

  hasPending(id: number) {
    return !!this.sessions.get(id)?.pending.length;
  }

  enqueue(id: number, next: T, delay: number) {
    const state: Session<T> = this.sessions.get(id) ?? { running: false, firstAt: 0, pending: [] };
    this.sessions.set(id, state);
    const now = Date.now();
    if (!state.pending.length) state.firstAt = now;
    state.pending.push(next);
    clearTimeout(state.timer);
    const max = typeof this.maxDelay === 'function' ? this.maxDelay() : this.maxDelay;
    const wait = Math.max(0, Math.min(delay, state.firstAt + max - now));
    state.timer = setTimeout(() => {
      state.timer = undefined;
      this.drain(id);
    }, wait);
  }

  private async drain(id: number) {
    const state = this.sessions.get(id);
    if (!state || state.running || state.timer) return;
    if (!state.pending.length) {
      this.sessions.delete(id);
      return;
    }
    const batch = state.pending.splice(0, this.batchSize());
    state.running = true;
    try {
      await this.run(id, batch);
    } catch (error) {
      printError('[SessionQueue] 回复失败', error);
    } finally {
      state.running = false;
      this.drain(id);
    }
  }
}
