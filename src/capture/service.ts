import { CaptureActionSchema } from '../shared/capture-api';
import { allowsCaptureAttachment, resolveCaptureScope } from '../shared/capture';
import { z } from 'zod';
import { CaptureConfigSchema, CaptureSnapshotSchema, capturePlatformLabel, deepSeekOffPeakDelayMs, isDeepSeekPeakTime, type CapturePlatform } from '../shared/capture';
import { ImageDataUrlSchema } from '../shared/contracts';
import { nowInstant } from '../domain/time';
import { safeError, WorkflowError } from '../ai/deepseek';
import { createReadOnlyBridge, detectExistingBridge, type ReadOnlyBridge, type BridgeHealth, type BridgeConfiguration, type BridgeOptions } from './bridge';
import { downloadAttachment, AttachmentDownloadError, attachmentFileName, type CaptureAttachmentLocation } from './download';
import { EXTRACTOR_VERSION, type DocumentExtraction, type DocumentInput } from './documents';
import { analyzeCapture } from './analysis';
import { isAddressedElsewhere, mentionLabel, wechatMentions } from './recipients';
import { wechatAttachmentRetryExpired, type CaptureStore, type CapturedMessageInput, type StoredCaptureMessage, type StoredCaptureAttachment } from './store';
import type { Repository } from '../storage/repository';
import type { PriceQuote } from '../shared/account';
import type { ModelRequestRunner } from '../ai/request-queue';
import { sharedCardText } from './shared-card';
import { pollWechatHistory, type WechatHistoryWindow } from './wechat-history';

type Raw = Record<string, unknown>;
function unreadWechatAttachments(items: StoredCaptureAttachment[], retryable: boolean) {
  const details = items.slice(0, 3).map(item => `【${item.name.slice(0, 160)}】${item.error ?? '等待附件读取'}`).join('；');
  return `本次未继续请求 AI。${details}。${retryable ? '系统会稍后自动检查。' : '请处理附件后重试此批。'}`.slice(0, 2000);
}
export type CaptureBridge = Pick<ReadOnlyBridge, 'start' | 'stop' | 'getGroups' | 'rememberMessage' | 'getReferencedMessage' | 'getForward'> & {
  pauseReconnect?(paused: boolean): void;
  history(groupId: string, cursor?: string | null, count?: number, window?: WechatHistoryWindow): Promise<Awaited<ReturnType<ReadOnlyBridge['history']>> & { latestCursor?: string | null }>;
  getImage(...args: Parameters<ReadOnlyBridge['getImage']>): Promise<CaptureAttachmentLocation>;
  getFileUrl(...args: Parameters<ReadOnlyBridge['getFileUrl']>): Promise<CaptureAttachmentLocation>;
};
export type CaptureBridgeFactory = (options: BridgeOptions) => CaptureBridge;
const object = (value: unknown): Raw => value && typeof value === 'object' && !Array.isArray(value) ? value as Raw : {};
const string = (value: unknown) => typeof value === 'string' || typeof value === 'number' ? String(value) : '';
const seconds = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : null;
export const fromUnix = (value: unknown): string | null => { const n = seconds(value); if (n === null || n > 253_370_000_000) return null; return new Date(n * 1000 + 8 * 3600_000).toISOString().replace('Z', '+08:00'); };
export function normalizeMessage(raw: Raw, accountId: string, groupNames: Map<string, string>): CapturedMessageInput | null {
  const groupId = string(raw.group_id); const messageId = string(raw.message_id ?? raw.id); const sentAt = fromUnix(raw.time);
  if (!groupId || !messageId || !sentAt || raw.message_type === 'private') return null;
  const segments = Array.isArray(raw.message) ? raw.message.slice(0, 1000).map(object) : typeof raw.message === 'string' ? [{ type: 'text', data: { text: raw.message } }] : [];
  const attachments: NonNullable<CapturedMessageInput['attachments']> = [];
  const text: string[] = [];
  const warnings: string[] = [];
  if (Array.isArray(raw.message) && raw.message.length > 1000) warnings.push('消息超过 1000 个片段，只收录前 1000 个，请手动查看完整消息');
  for (const segment of segments) {
    const data = object(segment.data); const type = string(segment.type);
    if (type === 'text') text.push(string(data.text));
    else if (type === 'at') text.push(mentionLabel(accountId.startsWith('wechat:') ? data.wechat : data.qq, accountId));
    else if (type === 'wechat_mentions' && accountId.startsWith('wechat:')) text.push(wechatMentions(data).label);
    else if (type === 'face') text.push('[表情]');
    else if (type === 'json') {
      const card = sharedCardText(segment);
      if (card) text.push(`\n${card}\n`);
      else warnings.push('分享卡片未取得可读标题或链接，请手动查看');
    }
    else if (['image', 'file', 'record', 'video', 'reply', 'forward', 'node'].includes(type)) {
      const kind = type === 'record' ? 'voice' : ['reply', 'forward', 'node'].includes(type) ? 'other' : type as 'image' | 'file' | 'video';
      const fallback = type === 'image' ? '群图片.jpg' : type === 'reply' ? '引用消息' : type === 'forward' || type === 'node' ? '合并转发' : type === 'record' ? '语音' : type === 'video' ? '视频' : '未命名文件';
      // NapCat also puts display filenames in file; accept only a basename, never decode or resolve a locator.
      const file = type === 'file' && typeof data.file === 'string' ? data.file.trim() : '';
      const fileName = file.length <= 1000 && /^[^\\/:*?"<>|\u0000-\u001f\u007f]+\.[a-z0-9]{1,16}$/i.test(file) ? file : '';
      attachments.push({ kind, name: (string(data.name ?? data.file_name ?? data.filename) || fileName || fallback).slice(0, 1000), size: Number.isSafeInteger(Number(data.size ?? data.file_size)) && Number(data.size ?? data.file_size) >= 0 ? Number(data.size ?? data.file_size) : null, locator: z.json().parse({ type, data }) });
    }
  }
  const sender = object(raw.sender);
  if (attachments.length > 100) warnings.push('附件超过 100 个，仅处理前 100 个，请手动查看其余附件');
  const combined = text.join(''); if (combined.length > 990_000) warnings.push('消息正文过长，末尾内容需手动查看');
  return { accountId, groupId, messageId, sentAt, senderId: string(raw.user_id ?? sender.user_id) || null, senderName: (string(sender.card) || string(sender.nickname)).slice(0, 1000), groupName: (groupNames.get(groupId) || string(raw.group_name)).slice(0, 1000), text: [combined.slice(0, 990_000), ...warnings.map(w => `[采集提示：${w}]`)].filter(Boolean).join('\n'), segments: z.array(z.json()).parse(segments), attachments: attachments.slice(0, 100) };
}
export function createCaptureService(options: {
  platform?: CapturePlatform;
  store: CaptureStore; repository: Repository;
  credentials: { get(): Promise<string | null>; set(value: string | null): Promise<unknown>; status(): { configured: boolean } };
  completeModel?: import('../ai/provider').CompleteModel; getAiProvider?(): import('../shared/ai-provider').ProviderInfo; getApiKey(): Promise<string | null>; extract(input: DocumentInput, signal?: AbortSignal): Promise<DocumentExtraction>;
  getPriceQuote?(model: string, currency: 'CNY' | 'USD'): PriceQuote | null;
  getModelInputModalities?(model: string): string[] | null;
  refreshModelSettings?(): Promise<void>;
  runModel?: ModelRequestRunner;
  afterModelRequest?(): void; onChanged?(value: z.infer<typeof CaptureSnapshotSchema>): void; onPlannerChanged?(): void;
  bridgeFactory?: CaptureBridgeFactory; downloader?: typeof downloadAttachment;
  fetch?: typeof fetch;
}) {
  const { store } = options;
  const platform = options.platform ?? store.platform ?? 'qq';
  const platformName = capturePlatformLabel(platform);
  if (store.platform !== platform) throw Error('采集服务与存储平台不匹配');
  let bridge: CaptureBridge | null = null;
  let health: BridgeHealth | null = null; let error: string | null = null; let lastReceivedAt: string | null = null;
  let timer: ReturnType<typeof setInterval> | null = null; let notifyTimer: ReturnType<typeof setTimeout> | null = null;
  let offPeakWake: ReturnType<typeof setTimeout> | null = null; let offPeakWakeAt = 0;
  let manualAnalyzeRequested = false; let manualThrough: string | undefined; let manualGeneration = 0;
  const manualBatchIds = new Set<string>();
  let draining = false; let running = false; let historyRunning = false; let stopped = false; let suspended = false; let connectionGeneration = 0;
  let credentialGeneration = 0; let credentialsConfigured: boolean | null = null;
  let lastWechatPoll = 0;
  let lastWechatMediaRetry = 0;
  let lastPeakMediaRetry = 0;
  let groupNames = new Map<string, string>(); let connectPromise: Promise<z.infer<typeof CaptureSnapshotSchema>> | null = null;
  type Progress = NonNullable<z.infer<typeof CaptureSnapshotSchema>['bulkQueue']>;
  type Queue = { progress: Progress; ids: string[]; accountId: string; includeUncertain: boolean };
  let queue: Queue | null = null;
  function finishItem(q: Queue, outcome: 'completed' | 'failed' | 'skipped') {
    q.progress[outcome]++;
    q.progress.remaining--;
    emit();
  }
  function canQueue(value: ReturnType<typeof store.batch>, retry: boolean, includeUncertain: boolean) {
    if (!value) return false;
    return retry ? value.status === 'failed' || includeUncertain && value.status === 'uncertain'
      : !['preparing', 'requesting', 'result-ready'].includes(value.status);
  }
  function claimNext(q: Queue) {
    while (q.progress.remaining && !q.progress.paused && !draining) {
      const id = q.ids[q.ids.length - q.progress.remaining]!;
      const value = store.batch(id);
      const retry = q.progress.kind === 'retry';
      if (!value || value.accountId !== q.accountId || !store.config().groupIds.includes(value.groupId) ||
          !canQueue(value, retry, q.includeUncertain)) {
        finishItem(q, 'skipped');
        continue;
      }
      try {
        if (retry) store.retryBatch(id);
        else store.reanalyzeBatch(id, nowInstant(), true);
        const claimed = store.claimBatch(nowInstant(), { batchId: id });
        if (claimed) return claimed;
      } catch {
        error = '批次无法重试，原文或附件可能已清理。';
      }
      finishItem(q, 'failed');
    }
    return null;
  }
  function snapshot() {
    const state = health?.state, config = store.config();
    return CaptureSnapshotSchema.parse({ platform, config, bulkQueue: queue?.progress ?? null,
      ...(platform === 'wechat' && !config.accountId && health?.accountCandidates?.length ? { accountCandidates: health.accountCandidates } : {}),
      connection: state === 'online' ? 'online' : state === 'account-mismatch' ? 'account-changed' : state === 'connecting' ? 'connecting' : state === 'error' ? 'error' : 'disconnected', accountLabel: health?.maskedAccount ?? null, accountName: health?.nickname ?? null, error: (error ?? health?.error)?.replaceAll('QQ', platformName) ?? null, lastReceivedAt, credentialConfigured: platform === 'wechat' ? !!health?.online : options.credentials.status().configured, analysisWaitingForKey: !!store.credentialPause(), stats: store.stats(), coverage: store.listCoverage(config.accountId ?? undefined).filter(item => config.groupIds.includes(item.groupId)) });
  }
  function emit() {
    if (stopped || !options.onChanged) return;
    if (!notifyTimer) notifyTimer = setTimeout(() => { notifyTimer = null; if (!stopped) options.onChanged?.(snapshot()); }, 200);
  }
  function clearManualAnalysis() { manualAnalyzeRequested = false; manualThrough = undefined; manualBatchIds.clear(); }
  function permitted(accountId: string, groupId: string, collection = true) { const config = store.config(); return !stopped && !suspended && (!collection || config.enabled) && config.accountId === accountId && config.groupIds.includes(groupId); }
  function ingest(raw: Raw) {
    const accountId = health?.accountId; if (!accountId || !permitted(accountId, string(raw.group_id))) return;
    try { const message = normalizeMessage(raw, accountId, groupNames); if (message) { const result = store.ingest([message]); if (result.inserted) { lastReceivedAt = nowInstant(); emit(); } } }
    catch { error = '有一条消息格式无法保存，已保留采集连接；请检查历史补采状态'; emit(); }
  }
  async function connect(request: { token?: string; detect?: boolean; accountCandidateId?: string } = {}): Promise<z.infer<typeof CaptureSnapshotSchema>> {
    if (draining || stopped || suspended) return snapshot();
    if (request.accountCandidateId !== undefined) {
      if (platform !== 'wechat') throw new WorkflowError('VALIDATION', '仅微信采集支持选择本机账号目录');
      if (store.config().accountId) throw new WorkflowError('VALIDATION', '当前已绑定微信账号，请先解除原账号绑定后再切换账号');
      if (!/^wc:[a-f0-9]{16}$/.test(request.accountCandidateId)) throw new WorkflowError('VALIDATION', '微信账号候选标识无效');
    }
    if (connectPromise) return connectPromise;
    if (running || historyRunning) throw new WorkflowError('CONFLICT', '当前采集或分析仍在处理，请暂停并等待后再重新连接');
    connectPromise = (async () => {
      let selected: BridgeConfiguration | undefined;
      if (request.detect && platform === 'qq') {
        const detected = await detectExistingBridge();
        selected = detected[0]; if (!selected) throw new WorkflowError('NOT_FOUND', '日历专用 QQ 桥接尚未配置，请先在终极日历的 qq-bridge 目录配置独立组件及访问令牌');
        const current = store.config(), flavor = selected.flavor ?? 'napcat';
        const changed = current.endpoint !== selected.endpoint || current.flavor !== flavor;
        if (changed) store.clearCredentialPause();
        store.saveConfig({ ...current, endpoint: selected.endpoint, flavor, enabled: !changed && current.enabled, analysisEnabled: !changed && current.analysisEnabled });
        await options.credentials.set(selected.token);
      }
      if (request.token && platform === 'qq') await options.credentials.set(request.token);
      const token = platform === 'wechat' ? '' : await options.credentials.get(); if (platform === 'qq' && !token) throw new WorkflowError('VALIDATION', '请检测现有配置或填写本机 QQ 接口访问令牌');
      if (platform === 'wechat' && !options.bridgeFactory) throw new WorkflowError('VALIDATION', '微信只读采集组件尚未配置');
      const generation = ++connectionGeneration; bridge?.stop(); health = null; error = null; emit();
      bridge = (options.bridgeFactory ?? createReadOnlyBridge)({ ...selected, endpoint: store.config().endpoint, flavor: store.config().flavor, token: token ?? '', expectedAccountId: store.config().accountId, accountCandidateId: platform === 'wechat' && !store.config().accountId ? request.accountCandidateId ?? null : null, isGroupSelected: (accountId, groupId) => permitted(accountId, groupId, false),
        onMessage: ingest,
        onRecall: raw => { const accountId = health?.accountId; if (!accountId) return; const m = store.messageByKey(accountId, string(raw.group_id), string(raw.message_id)); if (m) { store.markMessageChanged(m.id); emit(); } },
        onHealth: next => {
          if (generation !== connectionGeneration || stopped) return;
          const becameOnline = next.online && !health?.online; health = next;
          if (next.state === 'account-mismatch') { const c = store.config(); store.clearCredentialPause(); store.saveConfig({ ...c, enabled: false, analysisEnabled: false }); error = 'QQ 账号已改变。请清空原账号绑定后重新连接并选择群'; }
          if (next.online && next.accountId && !store.config().accountId) store.saveConfig({ ...store.config(), accountId: next.accountId, groupIds: [], enabled: false });
          emit(); if (becameOnline && store.config().enabled) void backfill();
        },
      });
      if (draining) bridge.pauseReconnect?.(true);
      await bridge.start(); emit(); return snapshot();
    })();
    try { return await connectPromise; } finally {
      connectPromise = null;
      if (manualAnalyzeRequested || manualBatchIds.size || queue?.progress.remaining && !queue.progress.paused) void tick();
    }
  }
  async function getGroups() {
    if (!bridge || !health?.online) throw new WorkflowError('VALIDATION', `${platformName} 尚未在线，请先登录并连接采集组件`);
    const groups = await bridge.getGroups(); groupNames = new Map(groups.map(g => [g.id, g.name]));
    return groups.map(g => ({ id: g.id, name: g.name }));
  }
  async function configure(input: z.input<typeof CaptureConfigSchema>, intent: { analysisIntent?: boolean } = {}) {
    let next = CaptureConfigSchema.parse(platform === 'wechat' ? { ...input, platform } : input); const previous = store.config();
    const bridgeChanged = next.endpoint !== previous.endpoint || next.flavor !== previous.flavor;
    if ((running || historyRunning || connectPromise) && (next.accountId !== previous.accountId || bridgeChanged)) throw new WorkflowError('CONFLICT', '当前采集或分析仍在处理，请暂停并等待后再切换账号/接口');
    if (bridgeChanged) next = { ...next, enabled: false, analysisEnabled: false };
    if (next.enabled && (!health?.online || next.accountId !== health.accountId)) throw new WorkflowError('VALIDATION', `请先验证该 ${platformName} 账号在线后再开始收集`);
    if (next.groupIds.some(id => !previous.groupIds.includes(id))) {
      const groups = await getGroups(); if (next.groupIds.some(id => !groups.some(g => g.id === id))) throw new WorkflowError('VALIDATION', '所选群不属于当前在线账号，请刷新群列表');
    }
    if (next.accountId !== previous.accountId) queue = null;
    store.saveConfig(next);
    if (!next.analysisEnabled || next.accountId !== previous.accountId) clearManualAnalysis();
    if (intent.analysisIntent || next.analysisEnabled !== previous.analysisEnabled || bridgeChanged || next.accountId !== previous.accountId) store.clearCredentialPause();
    if (next.analysisEnabled && !previous.analysisEnabled) error = null;
    if (bridgeChanged || next.accountId !== previous.accountId) { ++connectionGeneration; bridge?.stop(); bridge = null; health = null; }
    emit();
    if (next.enabled) void backfill();
    if (next.analysisEnabled) void tick();
    return snapshot();
  }
  async function credentialsChanged(input: { configured: boolean; sourceId?: string; revision?: string | null }) {
    const { configured } = input;
    const change = input.sourceId !== undefined || input.revision !== undefined
      ? store.applyCredentialChange({ configured, sourceId: input.sourceId!, revision: input.revision! })
      : { changed: true, resumed: configured && store.resumeAfterCredentials(), paused: !configured && store.pauseForCredentials('NO_API_KEY') };
    if (!change.changed) return snapshot();
    ++credentialGeneration; credentialsConfigured = configured;
    if (change.resumed) { error = null; void tick(); }
    else if (change.paused) {
      error = '等待可用的 AI 密钥；QQ 消息继续收集，密钥同步后自动恢复分析';
    }
    // Never await model work here: key retrieval can wait for the synchronizer invoking this callback.
    emit(); return snapshot();
  }
  function resumeAfterCloudKeySync() {
    if (stopped || !store.resumeAfterCloudKeySync()) return false;
    error = null; emit();
    return true; // The regular tick picks up the restored batch after the sync callback returns.
  }
  async function backfill() {
    if (draining || historyRunning || stopped || suspended || !bridge || !health?.online || !store.config().enabled) return;
    historyRunning = true; const client = bridge;
    if (platform === 'wechat') lastWechatPoll = Date.now();
    try {
      const config = store.config(); const accountId = config.accountId; if (!accountId) return;
      if (!groupNames.size) groupNames = new Map((await client.getGroups()).map(group => [group.id, group.name]));
      for (const groupId of config.groupIds) {
        const active = () => permitted(accountId, groupId) && client === bridge && !!health?.online;
        if (!active()) break;
        const previous = store.getCoverage(accountId, groupId);
        const resumable = previous && previous.status !== 'complete' && previous.cursor && Date.parse(nowInstant()) - Date.parse(previous.windowEnd) < 86400_000 ? previous : null;
        const end = nowInstant(); const start = fromUnix(Date.parse(end) / 1000 - 7 * 86400)!;
        // Always fill the newest gap first. Starting directly at an old cursor loses messages
        // received while disconnected. Once overlap is reached, jump to the saved older frontier.
        let resumeCursor = resumable?.cursor ?? null; const resumeUntil = resumable?.windowEnd ?? null;
        let cursor: string | null = null; let earliest: string | null = resumable?.earliestAt ?? null; let count = resumable?.fetchedCount ?? 0; let complete = false; let failure: string | null = null;
        let latest: string | null = null;
        if (platform === 'wechat' && previous?.wechatLatestCursor !== undefined && Date.parse(previous.windowEnd) >= Date.parse(start)) {
          latest = previous.wechatLatestCursor;
          cursor = previous.cursor;
          earliest = previous.earliestAt; count = previous.fetchedCount;
        }
        const seen = new Set<string>();
        const save = (status: 'fetching' | 'complete' | 'partial' | 'failed') => store.saveCoverage({ accountId, groupId, status, windowStart: start, windowEnd: end, earliestAt: earliest, cursor,
          ...(platform === 'wechat' ? { wechatLatestCursor: latest } : {}), fetchedCount: count, updatedAt: nowInstant(), error: failure });
        const readPage = async (position: string | null, window?: WechatHistoryWindow) => {
          if (!active()) throw Error('采集状态已改变');
          const result = await client.history(groupId, position, 100, window);
          if (!active()) throw Error('采集状态已改变');
          let pageEarliest: string | null = null;
          for (const raw of result.messages) {
            const at = fromUnix(raw.time);
            if (!at) { failure = '历史消息缺少有效发送时间，无法确认覆盖完整'; continue; }
            if (!pageEarliest || Date.parse(at) < Date.parse(pageEarliest)) pageEarliest = at;
            if (!earliest || at < earliest) earliest = at;
            if (Date.parse(at) <= Date.parse(start)) complete = true;
            if (Date.parse(at) < Date.parse(start) || Date.parse(at) > Date.parse(end)) continue;
            const parsed = normalizeMessage({ ...raw, group_id: groupId }, accountId, groupNames);
            if (parsed) {
              const inserted = store.ingest([{ ...parsed, origin: 'history' }]).inserted;
              count += inserted;
              if (inserted) lastReceivedAt = nowInstant();
            }
          }
          return { ...result, pageEarliest };
        };
        save('fetching'); emit();
        try {
          if (platform === 'wechat') {
            let pages = 0;
            const since = Math.ceil(Date.parse(start) / 1000);
            const notice = await pollWechatHistory({ latest, inspection: cursor }, async (position, direction) => {
              if (pages++) await new Promise(resolve => setTimeout(resolve, 200));
              return readPage(position, { direction, since });
            }, progress => {
              latest = progress.latest; cursor = progress.inspection; save('fetching'); emit();
            });
            failure ||= notice;
            save('partial'); emit(); continue;
          }
          // A bounded pass is an engineering limit, never a claim of complete history.
          for (let page = 0; page < 200; page++) {
            const result = await readPage(cursor);
            const { pageEarliest } = result;
            if (complete) break;
            if (resumeCursor && resumeUntil && pageEarliest && Date.parse(pageEarliest) <= Date.parse(resumeUntil)) {
              cursor = resumeCursor; resumeCursor = null; seen.add(cursor); save('fetching'); emit();
              await new Promise(resolve => setTimeout(resolve, 200)); continue;
            }
            if (!result.messages.length || !result.nextCursor || seen.has(result.nextCursor)) { failure ||= '接口未返回更早消息，最近七天可能仍有缺口'; break; }
            seen.add(result.nextCursor); cursor = result.nextCursor; save('fetching'); emit();
            // Yield to real-time ingestion and UI; no network floods.
            await new Promise(resolve => setTimeout(resolve, 200));
          }
          if (!complete && !failure) failure = '本轮已达到 200 页；已保存获取的消息，可再次补采核对剩余历史';
          save(complete && !failure ? 'complete' : 'partial');
        } catch { failure = active() ? '历史接口不可用或请求中断，已取得的消息仍保留；可手动补采' : '采集状态已改变，已暂停历史读取；重新连接后继续检查最近七天'; save(count ? 'partial' : 'failed'); }
        emit();
      }
    } catch { error = 'QQ 补采状态未能保存，请检查本地存储后再试'; }
    finally { historyRunning = false; emit(); }
  }
  function remember(message: StoredCaptureMessage) {
    bridge?.rememberMessage({ self_id: message.accountId, group_id: message.groupId, message_type: 'group', message_id: message.sourceMessageId ?? message.messageId, time: Date.parse(message.sentAt) / 1000, message: message.segments });
  }
  async function processAttachment(message: StoredCaptureMessage, a: StoredCaptureAttachment, explicit = false) {
    if (a.status === 'ready' || a.status === 'deleted') return;
    if (platform === 'wechat' && (a.kind === 'image' || a.kind === 'file') &&
        !explicit && a.retryable && !a.hash && wechatAttachmentRetryExpired(message.sentAt)) return;
    if (!permitted(message.accountId, message.groupId, false)) throw new WorkflowError('CANCELLED', '来源群已取消选择，已停止附件处理');
    if (['voice', 'video'].includes(a.kind)) { store.setAttachmentStatus(a.id, 'unsupported', a.kind === 'voice' ? '语音不自动分析，请手动查看' : '视频不自动分析，请手动查看'); return; }
    if (a.size && a.size > 25 * 1024 * 1024) { store.setAttachmentStatus(a.id, 'too-large', '文件超过 25 MB 自动处理限额，请手动查看'); return; }
    const loc = object(a.locator); const data = object(loc.data); const type = string(loc.type);
    try {
      if (a.kind === 'other') {
        if (!bridge || !health?.online) throw platform === 'wechat' ? new AttachmentDownloadError('微信未在线，连接恢复后会重试读取附件', 'failed', true) : Error('QQ 未在线'); remember(message);
        const refs = type === 'reply' ? [await bridge.getReferencedMessage(message.groupId, message.messageId, string(data.id))] : type === 'forward' ? await bridge.getForward(message.groupId, message.messageId, string(data.id)) : [data];
        const parts = refs.slice(0, 500).map((raw, index) => {
          const normalized = normalizeMessage({ ...raw, message: raw.message ?? raw.content, message_id: raw.message_id ?? `context-${index}`, group_id: message.groupId, time: raw.time ?? 0 }, message.accountId, groupNames);
          const segments = Array.isArray(raw.content ?? raw.message) ? (raw.content ?? raw.message) as unknown[] : [];
          const text = normalized?.text ?? segments.map(s => string(object(object(s).data).text)).join('');
          return { ordinal: index, location: `${type === 'reply' ? '引用' : '转发'} ${index + 1} · ${fromUnix(raw.time) || '原发送时间未知'}`, text, status: text.trim() ? 'ready' as const : 'failed' as const, error: !text.trim() ? '未取得可读上下文；嵌套图片/文件需手动查看' : segments.some(s => object(s).type !== 'text' && object(s).type !== 'at') ? '上下文内含未展开的图片/文件，请手动查看' : null, imageDataUrl: null, sentAt: fromUnix(raw.time) };
        });
        store.saveExtraction(a.id, { extractorVersion: EXTRACTOR_VERSION, chunks: parts, status: parts.some(p => p.error) ? 'failed' : 'ready', error: parts.some(p => p.error) ? '部分引用/转发内容需手动查看' : null }); return;
      }
      let bytes = store.readAttachmentBytes(a.id);
      if (!bytes) {
        if (!bridge || !health?.online) throw platform === 'wechat' ? new AttachmentDownloadError('微信未在线，连接恢复后会重试读取附件', 'failed', true) : Error('QQ 未在线'); remember(message);
        store.setAttachmentStatus(a.id, 'downloading'); emit();
        const sourceMessageId = message.sourceMessageId ?? message.messageId;
        const locator = a.kind === 'image' ? await bridge.getImage(message.groupId, sourceMessageId, string(data.file ?? data.file_id ?? data.url)) : await bridge.getFileUrl(message.groupId, sourceMessageId, string(data.id ?? data.file_id ?? data.file), typeof data.busid === 'number' ? data.busid : undefined);
        const resolvedName = attachmentFileName(locator, a.name);
        bytes = await (options.downloader ?? downloadAttachment)(locator, { fileName: resolvedName });
        if (!permitted(message.accountId, message.groupId, false)) throw new WorkflowError('CANCELLED', '来源群已取消选择，已停止附件处理');
        store.putAttachment(a.id, bytes);
        if (resolvedName !== a.name) store.renameAttachment(a.id, resolvedName);
      }
      // Cached bytes and freshly downloaded bytes share the same versioned
      // extraction cache. Retrying a download/extraction must not parse again
      // when another attachment has already produced the complete result.
      const hash = store.attachment(a.id)?.hash;
      const cached = hash && store.findExtraction(hash, EXTRACTOR_VERSION);
      if (cached && !cached.attachment.error && cached.chunks.length && cached.chunks.every(chunk => chunk.status === 'ready' && !chunk.error)) {
        store.saveExtraction(a.id, { extractorVersion: EXTRACTOR_VERSION, chunks: cached.chunks.map(({ id: _id, attachmentId: _attachmentId, ...c }) => c) }); return;
      }
      store.setAttachmentStatus(a.id, 'extracting'); emit();
      const result = await options.extract({ bytes, name: store.attachment(a.id)?.name ?? a.name });
      store.saveExtraction(a.id, { extractorVersion: EXTRACTOR_VERSION, chunks: result.parts.map((p, index) => ({ ordinal: index, location: p.locator, text: p.text, imageDataUrl: p.imageDataUrl && ImageDataUrlSchema.safeParse(p.imageDataUrl).success ? p.imageDataUrl : null, status: p.imageDataUrl && !ImageDataUrlSchema.safeParse(p.imageDataUrl).success ? 'failed' : 'ready', error: p.imageDataUrl && !ImageDataUrlSchema.safeParse(p.imageDataUrl).success ? '图像格式或大小不支持，需手动查看' : null })), status: result.status === 'ready' ? 'ready' : result.status === 'encrypted' ? 'encrypted' : result.status === 'unsupported' ? 'unsupported' : 'failed', error: result.warnings.join('；').slice(0, 2000) || null });
    } catch (cause) {
      const message = cause instanceof WorkflowError || cause instanceof AttachmentDownloadError ? cause.message : `附件下载、授权或解析未完成；请确认${platform === 'wechat' ? '微信' : ' QQ '}在线后重试批次，或手动查看`;
      store.setAttachmentStatus(a.id, cause instanceof AttachmentDownloadError ? cause.status : 'failed', message, cause instanceof AttachmentDownloadError && cause.retryable);
    } finally { emit(); }
  }
  const usesDeepSeek = () => options.getAiProvider?.().provider !== 'chatgpt';
  const paidAnalysisPaused = () => usesDeepSeek() && store.config().offPeakOnly && isDeepSeekPeakTime(Date.now());
  function scheduleOffPeakWake() {
    const config = store.config(), now = Date.now();
    const delay = timer && config.analysisEnabled && config.accountId && config.groupIds.length && usesDeepSeek() && config.offPeakOnly ? deepSeekOffPeakDelayMs(now) : 0;
    const wakeAt = delay ? now + delay : 0;
    if (wakeAt === offPeakWakeAt) return;
    if (offPeakWake) clearTimeout(offPeakWake);
    offPeakWakeAt = wakeAt;
    offPeakWake = delay ? setTimeout(() => { offPeakWake = null; offPeakWakeAt = 0; void tick(); }, delay) : null;
  }
  async function analyzeAttachment(id: string) {
    const item = store.attachment(id);
    const owner = item && store.message(item.messageId);
    if (!item || !owner || owner.deleted || item.status === 'deleted' || ['voice', 'video'].includes(item.kind)
        || !permitted(owner.accountId, owner.groupId, false) || isAddressedElsewhere(owner))
      throw new WorkflowError('VALIDATION', '附件不可用，请核对账号、所选群和原消息');
    if (!store.config().analysisEnabled || store.credentialPause()) throw new WorkflowError('VALIDATION', usesDeepSeek() ? '请先恢复分析并配置有效密钥' : '请先登录 ChatGPT 并恢复分析');
    if (running || draining || connectPromise) throw new WorkflowError('CONFLICT', '正在处理其他请求，请稍后再试');
    const job = store.createAttachmentBatch(item);
    await tick(job.id);
    const result = store.batch(job.id);
    if (result?.status !== 'applied') throw new WorkflowError('VALIDATION', result?.error || '附件分析未完成，请查看批次状态');
    return snapshot();
  }
  async function tick(target?: string) {
    if (draining || running || stopped || suspended || connectPromise || store.credentialPause()) return;
    scheduleOffPeakWake();
    const config = store.config(); if (!config.analysisEnabled) return;
    running = true;
    let changed = false;
    const previousError = error;
    const generation = manualGeneration;
    try {
      const at = nowInstant();
      const force = !target && manualAnalyzeRequested;
      if (!target && store.sealBatches({ force, now: at }).length) changed = true;
      // Keep the override for the batches in this manual run, including unfinished slices.
      if (force) { changed = true; manualThrough = at; manualAnalyzeRequested = false; }
      for (let n = 0; !draining && !stopped && !suspended && store.config().analysisEnabled; n++) {
        const active: Queue | null = !target && queue?.progress.remaining && !queue.progress.paused ? queue : null;
        if (!active && n >= (target ? 1 : 5)) break;
        // Messages that arrived during the previous AI request can join the next turn.
        if (n > 0 && !queue?.progress.remaining && store.sealBatches().length) changed = true;
        const claimAt = nowInstant();
        const peak = paidAnalysisPaused();
        let batch = target ? store.claimBatch(claimAt, { batchId: target }) : active ? claimNext(active) : null;
        if ((target || active) && !batch) break;
        if (!batch) for (const batchId of manualBatchIds) {
          batch = store.claimBatch(claimAt, { batchId });
          if (batch) break;
          manualBatchIds.delete(batchId);
        }
        if (!batch && peak && manualThrough) {
          batch = store.claimBatch(claimAt, { createdThrough: manualThrough });
          if (!batch) manualThrough = undefined;
        }
        batch ??= store.claimBatch(claimAt, { resultReadyOnly: peak });
        if (!batch) { manualThrough = undefined; break; }
        changed = true;
        const manual = !!active || !!target || manualBatchIds.has(batch.id) || !!manualThrough && Date.parse(batch.createdAt) <= Date.parse(manualThrough);
        emit();
        let requestCredentialGeneration = credentialGeneration;
        try {
          if (!batch.result) for (const m of store.batchMessages(batch.id).filter(message => !isAddressedElsewhere(message))) for (const a of store.attachments(m.id)) {
            if (!store.config().analysisEnabled || stopped || suspended) throw new WorkflowError('CANCELLED', '分析已暂停');
            if (batch.singleAttachmentId ? batch.singleAttachmentId !== a.id : !allowsCaptureAttachment(resolveCaptureScope(store.config(), m.groupId), a)) continue;
            await processAttachment(m, a, !!batch.singleAttachmentId);
            if (batch.singleAttachmentId) {
              const result = store.attachment(a.id);
              if (result?.status !== 'ready') throw new WorkflowError('VALIDATION', result?.error || '附件读取失败，请先下载后重试');
            }
          }
          if (platform === 'wechat' && !batch.result && !batch.singleAttachmentId) {
            const unfinished = store.batchMessages(batch.id).filter(message => !isAddressedElsewhere(message)).flatMap(message => store.attachments(message.id)).filter(item => allowsCaptureAttachment(resolveCaptureScope(store.config(), batch.groupId), item) && ['image', 'file'].includes(item.kind) && item.status !== 'ready');
            if (unfinished.length) {
              const unreadMessages = [...new Set(unfinished.map(item => item.messageId))].map(messageId => {
                const items = unfinished.filter(item => item.messageId === messageId), retryable = items.every(item => item.retryable === true);
                return { messageId, retryable, error: unreadWechatAttachments(items, retryable) };
              });
              if (store.isolateUnreadAttachments(batch.id, unreadMessages)) { emit(); continue; }
              const retryable = unfinished.every(item => item.retryable === true) && batch.attempts.length === 0;
              store.waitForAttachments(batch.id, unreadWechatAttachments(unfinished, retryable), retryable);
              emit(); continue;
            }
          }
          await analyzeCapture({ store, completeModel: options.completeModel, getAiProvider: options.getAiProvider, repository: options.repository, batch: store.batch(batch.id)!, requestBudget: active || target ? Infinity : 1, getApiKey: async () => {
            const key = await options.getApiKey(); requestCredentialGeneration = credentialGeneration; return key;
          }, refreshModelSettings: options.refreshModelSettings, getPriceQuote: options.getPriceQuote, getModelInputModalities: options.getModelInputModalities, runModel: options.runModel, afterRequest: () => {
            options.afterModelRequest?.();
            // Queue notices collected during this request before the partial batch yields its turn.
            if (!target) store.sealBatches();
          }, onProgress: options.onPlannerChanged, fetch: options.fetch, canContinue: () => permitted(batch.accountId, batch.groupId, false) && store.config().analysisEnabled,
            canStartRequest: () => manual || !paidAnalysisPaused() });
          // Partial commits already notify through onProgress; a yield alone changes no planner data.
          if (store.batch(batch.id)?.status === 'applied') options.onPlannerChanged?.();
        } catch (cause) {
          const current = store.batch(batch.id); if (!current) continue;
          const message = safeError(cause).message;
          if (current.status === 'result-ready') { error = 'AI 结果已保存，候选提交暂未完成；下次检查会继续提交，不重复调用 AI'; break; }
          if (cause instanceof WorkflowError && cause.code === 'CANCELLED' && current.status !== 'requesting') {
            store.failBatch(batch.id, '分析已暂停，恢复后继续已保存的进度'); store.retryBatch(batch.id, nowInstant(), 'resume'); break;
          }
          const uncertain = current.status === 'requesting' && (!(cause instanceof WorkflowError) || ['NETWORK', 'AI_RESPONSE', 'STORAGE', 'INTERNAL'].includes(cause.code));
          const savedResponse = current.result && typeof current.result === 'object' && !Array.isArray(current.result) && current.result.pendingResponse;
          store.failBatch(batch.id, savedResponse ? `${message}。回答已保存在本机，已完成内容保留；重试先核对原回答，不会自动重新付费请求` : uncertain ? `${message}。响应结果未知或未通过校验，自动重试已停止；手动重试可能再次计费` : message, uncertain);
          if (cause instanceof WorkflowError && (cause.code === 'NO_API_KEY' || cause.code === 'AUTH')) {
            error = cause.code === 'NO_API_KEY' ? '等待可用的 AI 密钥；QQ 消息继续收集，密钥同步后自动恢复分析' : message;
            const paused = store.pauseForCredentials(cause.code, batch.id);
            // A rotation can finish while the old key's request is in flight. Retry only its known rejection.
            if (paused && credentialsConfigured && requestCredentialGeneration !== credentialGeneration) {
              store.resumeAfterCredentials(); error = null; continue;
            }
            break;
          }
          if (cause instanceof WorkflowError && ['BALANCE', 'RATE_LIMIT'].includes(cause.code)) { error = message; store.clearCredentialPause(); store.saveConfig({ ...store.config(), analysisEnabled: false }); break; }
        } finally {
          if (active) finishItem(active, store.batch(batch.id)?.status === 'applied' ? 'completed' : 'failed');
        }
        emit();
        if (active && (queue !== active || active.progress.paused || !active.progress.remaining)) break;
      }
      if (!target && !draining && paidAnalysisPaused() && store.config().analysisEnabled && generation === manualGeneration && !stopped && !suspended) {
        const retryMedia = platform === 'wechat' && !!health?.online && Date.now() - lastPeakMediaRetry >= 120_000;
        if (retryMedia) lastPeakMediaRetry = Date.now();
        for (const { message, attachment } of store.pendingAttachmentReads(!!health?.online, retryMedia)) {
          if (draining || generation !== manualGeneration || !store.config().analysisEnabled || !paidAnalysisPaused() || stopped || suspended) break;
          if (permitted(message.accountId, message.groupId, false) && allowsCaptureAttachment(resolveCaptureScope(store.config(), message.groupId), attachment)) {
            changed = true;
            await processAttachment(message, attachment);
          }
        }
      }
    } catch { error = 'QQ 分析队列暂时无法更新，请检查本地存储后再试'; }
    finally {
      running = false;
      if (error !== previousError) changed = true;
      if (changed) emit();
      if (generation !== manualGeneration) void tick();
    }
  }
  return {
    storagePath: store.path, snapshot, connect, configure, credentialsChanged, resumeAfterCloudKeySync, groups: getGroups,
    async start() {
      stopped = false; suspended = false; draining = false;
      if (!timer) timer = setInterval(() => {
        if (draining || suspended || stopped) return;
        if (platform === 'wechat' && Date.now() - lastWechatMediaRetry >= 120_000) {
          lastWechatMediaRetry = Date.now(); store.retryWaitingAttachments();
        }
        if (platform === 'wechat' && store.config().enabled && Date.now() - lastWechatPoll >= 120_000) {
          lastWechatPoll = Date.now();
          if (health?.online) void backfill();
          else if (!running && !historyRunning && !connectPromise) void connect().catch(() => { error = '微信读取暂时不可用，请确认微信已登录后重新连接'; emit(); });
        }
        void tick();
      }, 5000);
      const config = store.config(), stats = store.stats();
      if ((config.enabled || config.analysisEnabled && (stats.pendingBatches > 0 || stats.pendingMessages > 0)) && (platform === 'wechat' || await options.credentials.get())) await connect();
    },
    beginDrain() {
      draining = true;
      bridge?.pauseReconnect?.(true);
      if (offPeakWake) clearTimeout(offPeakWake);
      offPeakWake = null; offPeakWakeAt = 0;
    },
    cancelDrain() {
      if (!draining) return;
      draining = false;
      bridge?.pauseReconnect?.(false);
      if (stopped || suspended) return;
      if (store.config().enabled && health?.online) void backfill();
      if (store.config().enabled && !health && !running && !historyRunning && !connectPromise) {
        void connect().catch(() => { error = `${platformName}暂时无法重新连接`; emit(); });
      }
      void tick();
    },
    activeOperation() {
      const name = platform === 'qq' ? ' QQ ' : platformName;
      if (running) return `正在完成${name}群消息分析`;
      if (historyRunning) return `正在完成${name}历史补采`;
      return connectPromise ? `正在连接${name}采集组件` : null;
    },
    stop() { stopped = true; suspended = true; ++connectionGeneration; clearManualAnalysis(); if (timer) clearInterval(timer); timer = null; if (offPeakWake) clearTimeout(offPeakWake); offPeakWake = null; offPeakWakeAt = 0; if (notifyTimer) clearTimeout(notifyTimer); notifyTimer = null; bridge?.stop(); },
    busy: () => running || historyRunning || !!connectPromise,
    suspendForRestore() { if (running || historyRunning || connectPromise) throw new WorkflowError('CONFLICT', 'QQ 正在处理消息，请稍后恢复'); suspended = true; queue = null; ++connectionGeneration; bridge?.stop(); health = null; },
    async resume() { suspended = false; emit(); if (store.config().enabled) await connect(); },
    action(input: z.input<typeof CaptureActionSchema>) {
      const request = CaptureActionSchema.parse(input);
      if (request.action === 'analyze-attachment') return analyzeAttachment(request.attachmentId);
      if (request.action === 'bulk-cancel') { queue = null; emit(); return snapshot(); }
      if (request.action === 'bulk-pause' || request.action === 'bulk-resume') {
        if (!queue?.progress.remaining) return snapshot();
        queue.progress.paused = request.action === 'bulk-pause';
        if (request.action === 'bulk-resume') { ++manualGeneration; void tick(); }
        emit(); return snapshot();
      }
      if (request.action === 'bulk-retry' || request.action === 'bulk-reanalyze') {
        const { accountId, analysisEnabled } = store.config();
        if (!accountId || !analysisEnabled || store.credentialPause()) throw new WorkflowError('VALIDATION', '请先绑定账号并恢复分析');
        if (queue?.progress.remaining || draining) throw new WorkflowError('CONFLICT', '请等待当前队列结束或先取消队列');
        const retry = request.action === 'bulk-retry';
        const includeUncertain = retry && request.includeUncertain;
        const requested = [...new Set(request.batchIds ?? (retry ? store.listBatchIds({ accountId, groupId: request.groupId,
          from: request.from, to: request.to, status: includeUncertain ? undefined : 'failed' })
          .filter(item => item.status === 'failed' || includeUncertain && item.status === 'uncertain').map(item => item.id) : []))];
        // Snapshot eligibility as well as rechecking at claim time. An in-flight job
        // must never become a new paid retry just because it failed while waiting.
        const ids = request.batchIds ? requested.filter(id => canQueue(store.batch(id), retry, includeUncertain)) : requested;
        queue = { ids, accountId, includeUncertain, progress: { kind: retry ? 'retry' : 'reanalyze', paused: false,
          total: requested.length, completed: 0, failed: 0, skipped: requested.length - ids.length, remaining: ids.length } };
        error = null;
        if (ids.length) { ++manualGeneration; void tick(); }
        emit(); return snapshot();
      }
      if (request.action === 'pause-analysis') {
        store.clearCredentialPause(); store.saveConfig({ ...store.config(), analysisEnabled: false });
        clearManualAnalysis();
        error = null; emit(); return snapshot();
      }
      if (request.action === 'disconnect') {
        if (running || historyRunning || connectPromise) throw new WorkflowError('CONFLICT', '当前采集或分析仍在处理，请暂停并等待后再解除绑定');
        queue = null;
        store.clearCredentialPause(); store.saveConfig({ ...store.config(), accountId: null, groupIds: [], enabled: false, analysisEnabled: false });
        clearManualAnalysis();
        ++connectionGeneration; bridge?.stop(); bridge = null; health = null; error = null; lastReceivedAt = null; groupNames.clear();
        emit(); return snapshot();
      }
      error = null;
      if (request.action === 'backfill') { if (!health?.online || !store.config().enabled) throw new WorkflowError('VALIDATION', `请先连接 ${platformName} 并启用所选群收集`); void backfill(); }
      else {
        if (!store.config().analysisEnabled) throw new WorkflowError('VALIDATION', '分析已暂停，请先恢复自动分析');
        if (request.action === 'analyze') manualAnalyzeRequested = true;
        else if ('batchId' in request) {
          const batch = request.action === 'retry' ? store.retryBatch(request.batchId!) : store.reanalyzeBatch(request.batchId!);
          manualBatchIds.add(batch.id);
        }
        ++manualGeneration;
        void tick();
      }
      emit(); return snapshot();
    },
    messages: store.listMessages, batches: store.listBatches,
    chunks(request: { attachmentId: string; offset?: number; limit?: number }) {
      const page = store.listChunks(request.attachmentId, { offset: request.offset ?? 0, limit: request.limit ?? 5 });
      return { ...page, items: page.items.map(c => ({ id: c.id, locator: c.location, text: c.text, imageDataUrl: c.imageDataUrl && ImageDataUrlSchema.safeParse(c.imageDataUrl).success ? c.imageDataUrl : null, status: c.status, error: c.error })) };
    },
    cleanup(request: Parameters<CaptureStore['cleanup']>[0]) { if (running || historyRunning) throw new WorkflowError('CONFLICT', '请等待当前采集/分析完成后再清理'); store.cleanup(request); options.onPlannerChanged?.(); emit(); return snapshot(); },
    previewMessageRetention: store.previewMessageRetention,
    cleanMessages(policy: Parameters<CaptureStore['cleanMessages']>[0]) {
      if (running || historyRunning || connectPromise) throw new WorkflowError('CONFLICT', '请等待采集结束后再清理原文');
      const result = store.cleanMessages(policy);
      if (result.selectedMessages) { options.onPlannerChanged?.(); emit(); }
      return result;
    },
    previewAttachmentRetention: store.previewAttachmentRetention,
    cleanAttachments(policy: Parameters<CaptureStore['cleanAttachments']>[0]) {
      if (running || historyRunning || connectPromise) throw new WorkflowError('CONFLICT', '请等待当前采集/分析完成后再清理附件');
      const result = store.cleanAttachments(policy); if (result.selectedAttachments) options.onPlannerChanged?.(); emit(); return result;
    },
  };
}
export type CaptureService = ReturnType<typeof createCaptureService>;
