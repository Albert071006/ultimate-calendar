import { useEffect, useState } from 'react';
import type { HostCapabilities } from '../../shared/client';
import type { QuitState } from '../../shared/contracts';
import { Modal } from './Modal';

export function QuitProgress({ host }: { host?: HostCapabilities }) {
  const [state, setState] = useState<QuitState>();
  const [visible, setVisible] = useState(false);
  useEffect(() => host?.onQuitState?.(setState), [host]);
  useEffect(() => {
    if (!state?.quitting) { setVisible(false); return; }
    const timer = setTimeout(() => setVisible(true), 400);
    return () => clearTimeout(timer);
  }, [state?.quitting, state?.startedAt]);
  if (!state?.quitting || !visible) return null;
  const saving = state.phase === 'backing-up';
  return <Modal title="正在等待当前操作完成并退出" closeDisabled onClose={() => {}}>
    <ul aria-live="polite">{state.operations.map(operation => <li key={operation}>{operation}</li>)}</ul>
    <p className="hint">未完成的后续批次会在下次启动时继续处理。数据库和现有备份均保留。</p>
    {saving && <p role="status">正在完成最后保存，请稍候。</p>}
    <div className="toolbar"><button type="button" className="ui-btn" disabled={saving || !host?.cancelQuit} onClick={() => void host?.cancelQuit?.()}>取消退出</button></div>
  </Modal>;
}
