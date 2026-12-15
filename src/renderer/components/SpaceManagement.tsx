import { useEffect, useRef, useState } from 'react';
import type { ApiResult } from '../../shared/contracts';
import type { HostCapabilities } from '../../shared/client';
import { SpacePolicySchema, type SpacePolicy, type SpaceSnapshot } from '../../shared/space';
import { displayInstant } from '../calendar-layout';
import { useFeedback } from '../hooks/useFeedback';
import './SpaceManagement.css';

function size(bytes: number) {
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

const numericFields = [
  ['autoBackupKeep', '自动备份保留', '份', 1, 30],
  ['safetyBackupKeep', '更新或恢复前的备份保留', '份', 1, 20],
  ['backupBudgetMiB', '备份最多占用', 'MB', 256, 65536],
  ['attachmentDays', '已处理附件保留', '天', 1, 365],
  ['messageDays', '采集消息原文保留', '天', 1, 3650],
  ['attachmentBudgetMiB', 'QQ / 微信附件最多占用', 'MB', 128, 65536],
] as const;

export function SpaceManagement({ host, active = true, plannerBusy = false, cloud = false }: {
  host?: HostCapabilities;
  active?: boolean;
  plannerBusy?: boolean;
  cloud?: boolean;
}) {
  const supported = !!host && ['spaceSnapshot', 'spaceConfigure', 'spaceCleanup']
    .every(method => typeof host[method as keyof HostCapabilities] === 'function');
  const [snapshot, setSnapshot] = useState<SpaceSnapshot | null>(null);
  const [policy, setPolicy] = useState<SpacePolicy>(SpacePolicySchema.parse({}));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const { setNotice } = useFeedback();
  const [confirm, setConfirm] = useState(false);
  const [clearCache, setClearCache] = useState(false);
  const dirty = snapshot !== null && JSON.stringify(policy) !== JSON.stringify(snapshot.policy);
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;

  useEffect(() => {
    if (!active || !supported || !host) return;
    let alive = true;
    setBusy(true);
    void host.spaceSnapshot().then(result => {
      if (!alive) return;
      if (result.ok) { setSnapshot(result.data); if (!dirtyRef.current) setPolicy(result.data.policy); setError(''); }
      else setError(result.error.message);
    }).catch(() => { if (alive) setError('空间信息读取失败，请重试。'); })
      .finally(() => { if (alive) setBusy(false); });
    return () => { alive = false; };
  }, [active, supported, host]);

  if (!supported) return null;

  async function run(work: () => Promise<ApiResult<SpaceSnapshot>>, success: (value: SpaceSnapshot) => void) {
    setBusy(true); setError('');
    try {
      const result = await work();
      if (result.ok) { setSnapshot(result.data); success(result.data); }
      else setError(result.error.message);
    } catch { setError('操作未完成，请检查本机服务后重试。'); }
    finally { setBusy(false); }
  }
  function change(key: keyof SpacePolicy, value: SpacePolicy[keyof SpacePolicy]) {
    setPolicy(previous => ({ ...previous, [key]: value }));
    setConfirm(false);
  }
  function savePolicy() {
    const parsed = SpacePolicySchema.safeParse(policy);
    if (!parsed.success) { setError('请按标注范围填写整数，容量单位为 MB。'); return; }
    setConfirm(false);
    void run(() => host!.spaceConfigure(parsed.data), value => {
      setPolicy(value.policy); setNotice('清理规则已保存。');
    });
  }
  const disabled = busy || plannerBusy;
  const canClean = !!snapshot && (snapshot.removableBackupCount > 0 || snapshot.attachments.selectedAttachments > 0
    || snapshot.messages.selectedMessages > 0 || snapshot.reusableBytes > 0 || (clearCache && snapshot.cacheBytes > 0));
  const reclaim = snapshot ? snapshot.removableBackupBytes + snapshot.attachments.reclaimableBytes + snapshot.messages.reclaimableBytes : 0;
  const pieces = snapshot ? [
    snapshot.removableBackupCount ? `${snapshot.removableBackupCount} 份旧备份` : '',
    snapshot.messages.selectedMessages ? `${snapshot.messages.selectedMessages} 条采集消息原文` : '',
    snapshot.attachments.selectedAttachments ? `${snapshot.attachments.selectedAttachments} 个已处理附件` : '',
  ].filter(Boolean) : [];
  return <section className="space-management" aria-labelledby="space-management-title" aria-busy={busy}>
    <div className="space-h">
      <h4 id="space-management-title">{cloud ? '本机采集与空间清理' : '本机空间管理'}</h4>
      <button type="button" className="ui-btn sm ghost" disabled={disabled} onClick={() => {
        setConfirm(false);
        void run(() => host!.spaceSnapshot(), value => { if (!dirty) setPolicy(value.policy); });
      }}>{busy ? '正在处理…' : '刷新'}</button>
    </div>
    {cloud && <p className="space-muted">这台电脑仍负责 QQ / 微信采集、原文附件和本地文件关联。下方仅统计本机资料目录，不包含云端空间；清理不会删除云端任务、账单或课表。</p>}
    {snapshot && <>
      <dl className="space-usage">
        <div><dt>{cloud ? '本机采集与历史库' : '本机数据库'}</dt><dd>{size(snapshot.databaseBytes)}</dd>{snapshot.reusableBytes > 0 && <small>其中 {size(snapshot.reusableBytes)} 可回收</small>}</div>
        <div><dt>QQ / 微信附件</dt><dd>{size(snapshot.attachments.totalBytes)}</dd>{snapshot.attachments.protectedBytes > 0 && <small>{size(snapshot.attachments.protectedBytes)} 仍在使用</small>}</div>
        <div><dt>采集消息原文</dt><dd>{size(snapshot.messages.totalBytes)}</dd>
          <small>共 {snapshot.messages.totalMessages} 条，可清理 {snapshot.messages.selectedMessages} 条（{size(snapshot.messages.reclaimableBytes)}）</small></div>
        <div><dt>本机目录内的备份</dt><dd>{size(snapshot.backupBytes)}</dd>{snapshot.unmanagedBackupBytes > 0 && <small>手动导出 {size(snapshot.unmanagedBackupBytes)}，不会自动删除</small>}</div>
        <div><dt>界面缓存</dt><dd>{size(snapshot.cacheBytes)}</dd><small>可随时清理</small></div>
      </dl>
      <p className="space-muted" style={{ overflowWrap: 'anywhere' }}>本机备份管理目录：{snapshot.backupDirectory}</p>

      <h4 className="space-sub">立即清理</h4>
      <div className="space-now">
        <p>{pieces.length ? `可清理 ${pieces.join('、')}，约 ${size(reclaim)}` : '暂时没有可清理的备份、附件或原文'}</p>
        <label className="space-check"><input type="checkbox" checked={clearCache} disabled={disabled}
          onChange={event => { setClearCache(event.target.checked); setConfirm(false); }} />本次同时清理界面缓存</label>
        <button type="button" className="ui-btn sm" disabled={disabled || dirty || !canClean} onClick={() => {
          void run(() => host!.spaceSnapshot(), () => setConfirm(true));
        }}>预览清理</button>
      </div>
      {confirm && <div className="space-confirm" role="region" aria-label="确认空间清理">
        <p>将清理 {snapshot.removableBackupCount} 份旧备份和 {snapshot.attachments.selectedAttachments} 个已处理附件、{snapshot.messages.selectedMessages} 条采集消息原文，预计回收 {size(reclaim)}{clearCache ? `，另清理 ${size(snapshot.cacheBytes)} 界面缓存` : ''}。清理无法撤销，正式数据保留。</p>
        <div className="space-buttons"><button type="button" className="ui-btn sm" disabled={disabled} onClick={() => setConfirm(false)}>取消</button>
          <button type="button" className="ui-btn sm primary" disabled={disabled || dirty} onClick={() => {
            void run(() => host!.spaceCleanup({ clearCache }), () => { setConfirm(false); setNotice('空间清理已完成。'); });
          }}>确认清理</button></div>
      </div>}

      <div className="space-h space-sub">
        <h4>自动清理</h4>
        <label className="space-check"><input type="checkbox" checked={policy.enabled} disabled={disabled}
          onChange={event => change('enabled', event.target.checked)} />开启<span className="space-muted">应用运行时每小时空闲检查一次</span></label>
      </div>
      <ul className="space-rules">
        {(['attachmentRetentionMode', 'messageRetentionMode'] as const).map(key => {
          const label = key === 'attachmentRetentionMode' ? 'QQ / 微信附件' : '采集消息原文';
          return <li key={key}><span className="k">{label}</span>
            <select aria-label={label + '保留方式'} value={policy[key]} disabled={disabled}
              onChange={event => change(key, event.target.value as SpacePolicy[typeof key])}>
              <option value="after-analysis">分析成功后自动清理</option>
              <option value="days">按天数保留</option>
              <option value="never">永久保留</option>
            </select>
          </li>;
        })}
        {numericFields.filter(([key]) => key === 'messageDays' ? policy.messageRetentionMode === 'days'
          : !key.startsWith('attachment') || policy.attachmentRetentionMode === 'days').map(([key, label, unit, min, max]) => <li key={key}>
          <span className="k">{label}</span>
          <span className="v">{unit === '天' && [7, 30].map(days =>
            <button type="button" className="ui-btn sm ghost" key={days} disabled={disabled}
              aria-label={label + days + '天'} onClick={() => change(key, days)}>{days} 天</button>)}
            <input type="number" aria-label={label} title={`${min}–${max} ${unit}`} value={Number.isFinite(policy[key]) ? policy[key] : ''}
            min={min} max={max} step={1} disabled={disabled} onChange={event => change(key, event.target.value === '' ? NaN : Number(event.target.value))} />
            <span className="u">{unit}</span><small>{min}–{max}</small></span>
        </li>)}
      </ul>
      <div className="space-rule-actions">
        <span className="space-muted">{dirty ? '规则已修改，保存后才能预览清理' : ''}</span>
        <button type="button" className={`ui-btn sm${dirty ? ' primary' : ''}`} disabled={disabled || !dirty} onClick={savePolicy}>保存清理规则</button>
      </div>
      <details className="space-scope"><summary>哪些内容会被清理</summary>
        <p>只清理本机已分析成功的采集内容。未分批、待分析、失败或结果不确定的消息，以及待判断候选、未完成任务和未过期的未完成日程引用的原文与附件都会保留。</p>
        <p>只轮换上述目录内由程序管理的自动备份，并保留必要的有效备份；手动导出、下载的备份和其他文件不会自动删除。</p>
        <p>已提取的待办、日程、候选标题与时间和去重记录保留，不影响微信或 QQ 客户端的聊天记录。按天数保留时，附件还会按容量从旧到新清理，连同解析文本和重复的处理缓存；已提炼出的事项仍保留。清理后原附件无法再查看或分析。</p>
      </details>

      {!!snapshot.warnings.length && <ul className="space-warnings">{snapshot.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul>}
      {(snapshot.lastRunAt || snapshot.lastResult) && <p className="space-last-run">{snapshot.lastRunAt && `上次清理 ${displayInstant(snapshot.lastRunAt)}`}{snapshot.lastRunAt && snapshot.lastResult ? ' · ' : ''}{snapshot.lastResult}</p>}
    </>}
    {!snapshot && !error && <p className="space-muted">正在读取空间占用…</p>}
    {error && <p className="error" role="alert">{error}</p>}
  </section>;
}
