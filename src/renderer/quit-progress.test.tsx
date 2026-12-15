// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { HostCapabilities } from '../shared/client';
import type { QuitState } from '../shared/contracts';
import { QuitProgress } from './components/QuitProgress';

afterEach(() => { cleanup(); vi.useRealTimers(); });

it('delays the dialog across progress events, allows cancellation only before saving and hides on idle', () => {
  vi.useFakeTimers();
  let send!: (state: QuitState) => void;
  const cancelQuit = vi.fn(async () => true);
  const host = { cancelQuit, onQuitState(listener: typeof send) { send = listener; return () => {}; } } as unknown as HostCapabilities;
  render(<QuitProgress host={host} />);
  const state: QuitState = { quitting: true, phase: 'draining', operations: ['正在完成微信历史补采'], startedAt: '2026-01-01T00:00:00+08:00' };
  act(() => send(state));
  act(() => { vi.advanceTimersByTime(300); send({ ...state }); });
  expect(screen.queryByRole('dialog')).toBeNull();
  act(() => { vi.advanceTimersByTime(101); });
  expect(screen.getByRole('dialog').textContent).toContain('正在完成微信历史补采');
  fireEvent.click(screen.getByText('取消退出'));
  expect(cancelQuit).toHaveBeenCalledOnce();
  act(() => send({ ...state, phase: 'backing-up', operations: ['正在保存自动备份'] }));
  expect((screen.getByText('取消退出') as HTMLButtonElement).disabled).toBe(true);
  act(() => send({ quitting: false, phase: 'idle', startedAt: null, operations: [] }));
  expect(screen.queryByRole('dialog')).toBeNull();
});
