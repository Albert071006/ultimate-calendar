// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { AiProviderSnapshotSchema, type AiProviderAPI, type AiProviderSnapshot } from '../shared/ai-provider';
import { ChatgptProviderPanel, useAiProvider } from './components/ChatgptProviderPanel';

afterEach(cleanup);
it('handles browser completion, cancellation, switching accounts, refreshing models and logout', async () => {
  const original = AiProviderSnapshotSchema.parse({ config: { provider: 'chatgpt' }, chatgpt: {
    accounts: [], authenticated: false, planEnabled: false, pendingLogin: false, activeAccountId: null,
    models: [], modelsUpdatedAt: null, error: null } });
  let changed: (next: AiProviderSnapshot) => void = () => {};
  const data = structuredClone(original);
  const success = () => ({ ok: true as const, data: structuredClone(data) });
  const unsubscribe = vi.fn();
  const host: Partial<AiProviderAPI> = {
    aiProviderSnapshot: async () => success(),
    onAiProviderChanged: listener => { changed = listener; return unsubscribe; },
    chatgptLogin: async () => { data.chatgpt.pendingLogin = true; return success(); },
    chatgptCancelLogin: async () => { data.chatgpt.pendingLogin = false; return success(); },
    chatgptSelectAccount: async ({ id }) => { data.chatgpt.activeAccountId = id; return success(); },
    chatgptRefreshModels: async () => { data.chatgpt.models = [{ id: 'm1', name: 'Synthetic' }]; return success(); },
    chatgptLogout: async () => ({ ok: true, data: original }),
  };
  function Panel() { return <ChatgptProviderPanel state={useAiProvider(host)} cloud={false} />; }
  const view = render(<Panel />);
  fireEvent.click(await screen.findByText('登录 ChatGPT'));
  fireEvent.click(await screen.findByText('取消登录'));
  fireEvent.click(await screen.findByText('登录 ChatGPT'));
  await screen.findByText('取消登录');
  data.chatgpt = { ...data.chatgpt, pendingLogin: false, authenticated: true, planEnabled: true, activeAccountId: 'a',
    accounts: ['a', 'b'].map(id => ({ id, label: id, email: '', planEnabled: true })) };
  act(() => changed(structuredClone(data)));
  await act(async () => fireEvent.change(screen.getByLabelText('ChatGPT 账号'), { target: { value: 'b' } }));
  expect(data.chatgpt.activeAccountId).toBe('b');
  fireEvent.click(screen.getByText('刷新模型列表'));
  expect(await screen.findByText('Synthetic')).toBeTruthy();
  fireEvent.click(screen.getByText('退出登录'));
  expect(await screen.findByText('未登录')).toBeTruthy();
  view.unmount();
  expect(unsubscribe).toHaveBeenCalledOnce();
});
