import type { QuitState } from '../shared/contracts';
import { nowInstant } from '../domain/time';

export function createQuitController(options: {
  begin(): void;
  resume(): void;
  operations(): string[];
  publish(state: QuitState): void;
  reveal(): void;
  save(): Promise<void>;
}) {
  let current: QuitState | null = null;
  function cancel() {
    if (current?.phase !== 'draining') return false;
    current = null;
    options.resume();
    options.publish({ quitting: false, phase: 'idle', startedAt: null, operations: [] });
    return true;
  }
  async function run() {
    if (current) return false;
    const state: QuitState = { quitting: true, phase: 'draining', startedAt: nowInstant(), operations: [] };
    current = state;
    const reveal = setTimeout(() => { if (current === state) options.reveal(); }, 2000);
    const deadline = Date.now() + 600_000;
    try {
      options.begin();
      while (current === state) {
        const operations = options.operations();
        if (!operations.length) {
          state.phase = 'backing-up';
          options.publish({ ...state, operations: ['正在保存自动备份'] });
          await options.save();
          return true;
        }
        if (Date.now() >= deadline) throw Error('等待操作超时');
        options.publish({ ...state, operations });
        await new Promise(resolve => setTimeout(resolve, 300));
      }
      return false;
    } catch (error) {
      state.phase = 'draining';
      cancel();
      throw error;
    } finally { clearTimeout(reveal); }
  }
  return { run, cancel };
}
