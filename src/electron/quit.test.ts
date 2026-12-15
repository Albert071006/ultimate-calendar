import { afterEach, expect, it, vi } from 'vitest';
import { createQuitController } from './quit';
import { QuitStateSchema } from '../shared/contracts';

afterEach(() => { vi.useRealTimers(); });

it('waits beyond 25s, cancels safely and isolates an immediate second quit', async () => {
  vi.useFakeTimers();
  const begin = vi.fn(), resume = vi.fn(), reveal = vi.fn(), save = vi.fn(async () => {});
  const publish = vi.fn((state: unknown) => QuitStateSchema.parse(state));
  const operations = vi.fn(() => ['正在完成空间清理']);
  const quit = createQuitController({ begin, resume, reveal, save, publish, operations });
  const first = quit.run();
  expect(begin).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1999);
  expect(reveal).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(25_000);
  expect(reveal).toHaveBeenCalledOnce();
  expect(quit.cancel()).toBe(true);
  expect(resume).toHaveBeenCalledOnce();
  expect(publish).toHaveBeenLastCalledWith({ quitting: false, phase: 'idle', operations: [], startedAt: null });
  operations.mockReturnValue([]);
  const second = quit.run();
  expect(quit.cancel()).toBe(false);
  await vi.advanceTimersByTimeAsync(3000);
  expect(await first).toBe(false);
  expect(await second).toBe(true);
  expect(save).toHaveBeenCalledOnce();
  expect(reveal).toHaveBeenCalledOnce();
  expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ phase: 'backing-up' }));
});
