import { useEffect, useState } from 'react';
import type { AiProviderAPI, AiProviderConfig, AiProviderSnapshot, ChatgptTestResult } from '../../shared/ai-provider';
import type { ApiResult } from '../../shared/contracts';
import './ChatgptProviderPanel.css';

export function useAiProvider(host?: Partial<AiProviderAPI> | null) {
  const [snapshot, setSnapshot] = useState<AiProviderSnapshot>();
  const [error, setError] = useState('');
  useEffect(() => {
    if (!host?.aiProviderSnapshot) return;
    let current = true;
    const unsubscribe = host.onAiProviderChanged?.(value => {
      current = false;
      setSnapshot(value);
      setError('');
    });
    void host.aiProviderSnapshot().then(result => {
      if (current) result.ok ? setSnapshot(result.data) : setError(result.error.message);
    }).catch(() => { if (current) setError('无法读取本机 AI 设置'); });
    return () => { current = false; unsubscribe?.(); };
  }, [host]);
  return { host, snapshot, setSnapshot, error };
}

export function ChatgptProviderPanel({ state, cloud }: { state: ReturnType<typeof useAiProvider>; cloud: boolean }) {
  const { host, snapshot, setSnapshot } = state;
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  if (!host?.aiProviderSnapshot) return null;
  if (!snapshot) return <p role="status">{state.error || '正在读取本机 AI 设置…'}</p>;
  const { config, chatgpt: account } = snapshot;
  const available = account.authenticated && account.planEnabled;
  async function run(action: () => Promise<ApiResult<AiProviderSnapshot | ChatgptTestResult>> | undefined) {
    setBusy(true);
    setMessage('');
    try {
      const result = await action();
      if (!result) return setMessage('本机服务不可用');
      if (!result.ok) return setMessage(result.error.message);
      if ('config' in result.data) setSnapshot(result.data);
      else setMessage(`连接成功 · ${result.data.model} · ${result.data.latencyMs} ms`);
    } catch { setMessage('无法连接本机 AI 服务，请重试'); }
    finally { setBusy(false); }
  }
  const configure = (patch: Partial<AiProviderConfig>) => run(() => host.aiProviderConfigure?.({ ...config, ...patch }));
  return <fieldset className="provider-panel" disabled={busy}>
    <legend>{cloud ? '本机采集 AI 服务（QQ / 微信采集）' : 'AI 服务'}</legend>
    <div className="provider-actions">
      <button type="button" aria-pressed={config.provider === 'deepseek'} onClick={() => void configure({ provider: 'deepseek' })}>
        {cloud ? '沿用云端 DeepSeek' : 'DeepSeek API'}</button>
      <button type="button" aria-pressed={config.provider === 'chatgpt'} onClick={() => void configure({ provider: 'chatgpt' })}>ChatGPT 账号（会员额度）</button>
    </div>
    {cloud && <p className="hint">只影响这台电脑的群采集。服务器和手机继续使用云端 DeepSeek。</p>}
    {config.provider === 'chatgpt' && <>
      <p className="hint">{!cloud && '用于 QQ / 微信群采集、通知和截图导入、生活助手、记账报销及课表识别。'}通过 OpenAI 官方登录，不读取其他软件凭据。分析内容将发送给 OpenAI。</p>
      <div className="provider-actions provider-account-bar">
        <strong>{account.pendingLogin ? '等待浏览器授权' : available ? '已登录 · 已授权会员额度' : account.authenticated ? '已登录 · 未授权会员额度' : '未登录'}</strong>
        {!!account.accounts.length && <select aria-label="ChatGPT 账号" value={account.activeAccountId ?? ''} onChange={e => void run(() => host.chatgptSelectAccount?.({ id: e.target.value }))}>
          {account.accounts.map(a => <option key={a.id} value={a.id}>{a.label}</option>)}
        </select>}
        {account.pendingLogin ? <button type="button" onClick={() => void run(() => host.chatgptCancelLogin?.())}>取消登录</button> : <>
          <button type="button" onClick={() => void run(() => host.chatgptLogin?.())}>{account.accounts.length ? '添加账号' : '登录 ChatGPT'}</button>
          {account.activeAccountId && <>
            <button type="button" onClick={() => void run(() => host.chatgptLogin?.({ accountId: account.activeAccountId! }))}>重新授权</button>
            <button type="button" onClick={() => void run(() => host.chatgptLogout?.())}>退出登录</button>
          </>}
        </>}
      </div>
      {account.error && <p className="warning" role="status">{account.error}</p>}
      <div className="provider-actions provider-controls">
        <label>ChatGPT 模型<select value={config.chatgptModel} onChange={e => void configure({ chatgptModel: e.target.value })}>
          <option value="">默认模型{account.models[0] && ' · ' + account.models[0].name}</option>
          {config.chatgptModel && !account.models.some(m => m.id === config.chatgptModel) && <option value={config.chatgptModel}>{config.chatgptModel}</option>}
          {account.models.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
        </select></label>
        <button type="button" disabled={!available} onClick={() => void run(() => host.chatgptRefreshModels?.())}>刷新模型列表</button>
        <label>推理强度<select value={config.chatgptReasoningEffort} onChange={e => void configure({ chatgptReasoningEffort: e.target.value as AiProviderConfig['chatgptReasoningEffort'] })}>
          {Object.entries({ default: '默认', low: '低', medium: '中', high: '高', xhigh: '超高', max: '最高' }).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
        </select></label>
        <button type="button" disabled={!available} onClick={() => void run(() => host.chatgptTestConnection?.())}>测试连接</button>
      </div>
    </>}
    {(message || busy) && <p role="status">{busy ? '正在处理…' : message}</p>}
  </fieldset>;
}
