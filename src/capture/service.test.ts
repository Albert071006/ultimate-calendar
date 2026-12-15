import { EXTRACTOR_VERSION } from './documents';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { WebSocketServer, WebSocket } from 'ws';
import { createCaptureService, normalizeMessage, fromUnix } from './service';
import { createCaptureStore } from './store';
import { createRepository } from '../storage/repository';
import { AttachmentDownloadError } from './download';
import { WorkflowError } from '../ai/deepseek';
import { detectExistingBridge } from './bridge';
vi.mock('./bridge', async importOriginal => ({ ...await importOriginal<typeof import('./bridge')>(), detectExistingBridge: vi.fn(async () => []) }));
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); vi.mocked(detectExistingBridge).mockReset().mockResolvedValue([]); });
async function waitFor(check: () => boolean) { for (let n = 0; n < 150; n++) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 20)); } throw Error('Expected state did not arrive'); }
const successfulAnalysis = () => new Response(JSON.stringify({ choices: [{ message: { content: '{"candidates":[]}' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
async function setup(fetcher: typeof fetch = async () => { throw Error('AI must not be called'); }, overrides: Partial<Parameters<typeof createCaptureService>[0]> = {}, read?: (request: { action: string; params: Record<string, unknown> }) => unknown) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 }); await once(server, 'listening');
  let socket: WebSocket | undefined; const actions: string[] = [];
  server.on('connection', next => { socket = next; next.on('message', buffer => {
    const request = JSON.parse(buffer.toString()); actions.push(request.action);
    const data = read?.(request) ?? (request.action === 'get_status' ? { online: true, good: true } : request.action === 'get_login_info' ? { user_id: '100', nickname: '合成测试' } : request.action === 'get_group_list' ? [{ group_id: '200', group_name: '合成课程群' }] : request.action === 'get_group_msg_history' ? { messages: [] } : {});
    next.send(JSON.stringify({ status: 'ok', retcode: 0, echo: request.echo, data }));
  }); });
  const dir = mkdtempSync(join(tmpdir(), 'calendar-capture-service-')); const path = join(dir, 'planner.sqlite'); const repository = createRepository(path); const store = createCaptureStore(path);
  const address = server.address(); if (!address || typeof address === 'string') throw Error('no port');
  store.saveConfig({ ...store.config(), endpoint: `ws://127.0.0.1:${address.port}`, analysisEnabled: false });
  const service = createCaptureService({ store, repository, credentials: { get: async () => 'test-token', set: async () => {}, status: () => ({ configured: true }) }, getApiKey: async () => 'synthetic-api', extract: async () => ({ parts: [], warnings: [], status: 'ready' }), fetch: fetcher, ...overrides });
  cleanups.push(async () => { service.stop(); await waitFor(() => !service.busy()); store.close(); repository.close(); for (const client of server.clients) client.terminate(); await new Promise<void>(resolve => server.close(() => resolve())); rmSync(dir, { recursive: true, force: true }); });
  await service.connect(); await service.groups();
  const send = (messageId: string, group = '200') => socket!.send(JSON.stringify({ post_type: 'message', message_type: 'group', self_id: '100', group_id: group, user_id: '300', message_id: messageId, time: Date.now() / 1000, message: [{ type: 'text', data: { text: '明天交报告' } }] }));
  return { service, store, repository, send, actions };
}
describe('capture orchestration against real local OneBot websocket', () => {
  it.each(['same-version', 'old-version', 'partial'] as const)('checks extraction cache even when bytes are already stored (%s)', async mode => {
    const extract = vi.fn(async () => ({ parts: [{ locator: '正文', text: '新提取的完整正文' }], status: 'ready' as const, warnings: [] }));
    const downloader = vi.fn(async () => { throw Error('Already downloaded'); });
    const { service, store } = await setup(async () => successfulAnalysis(), { extract, downloader });
    await service.configure({ ...store.config(), enabled: true, groupIds: ['200'] }); await waitFor(() => !service.busy());
    const at = fromUnix(Date.now() / 1000 - 60)!;
    const ids = ['cached', 'retry'].map(messageId => store.ingest([{ accountId: '100', groupId: '200', messageId, sentAt: at, text: '', attachments: [{ name: '合成.docx', kind: 'file' }] }], at).ids[0]!);
    const attachments = ids.map(id => store.attachments(id)[0]!);
    for (const attachment of attachments) store.putAttachment(attachment.id, Buffer.from('synthetic document bytes'));
    store.saveExtraction(attachments[0]!.id, { extractorVersion: mode === 'old-version' ? 'old-synthetic-version' : EXTRACTOR_VERSION,
      error: mode === 'partial' ? '有部分片段未读取' : null,
      chunks: [{ ordinal: 0, location: '正文', text: '已缓存的完整正文', imageDataUrl: null, status: 'ready', error: null }] });
    await service.configure({ ...store.config(), analysisEnabled: true }); await waitFor(() => !service.busy());
    service.action({ action: 'analyze' }); await waitFor(() => !service.busy());
    expect(downloader).not.toHaveBeenCalled();
    expect(extract).toHaveBeenCalledTimes(mode === 'same-version' ? 0 : 1);
    expect(store.listChunks(attachments[1]!.id, { offset: 0, limit: 1 }).items[0]!.text).toBe(mode === 'same-version' ? '已缓存的完整正文' : '新提取的完整正文');
  });

  it('lets another group collected during a long attachment run before the next attachment request', async () => {
    const order: string[] = [];
    let collectNotice: (() => void) | undefined;
    const { service, store } = await setup(async (_url, request) => {
      const messages = JSON.parse(String(request?.body)).messages;
      const input = JSON.parse(messages.find((message: { role: string }) => message.role === 'user').content[0].text);
      order.push(input.units[0].text.startsWith('合成资料') ? '200' : '300');
      if (order.length === 1) collectNotice!();
      return successfulAnalysis();
    }, {}, request => request.action === 'get_group_list'
      ? [{ group_id: '200', group_name: '合成资料群' }, { group_id: '300', group_name: '合成通知群' }] : undefined);
    await service.configure({ ...store.config(), enabled: true, groupIds: ['200', '300'], batchWaitSeconds: 15 });
    const old = fromUnix(Date.now() / 1000 - 60)!;
    const messageId = store.ingest([{ accountId: '100', groupId: '200', messageId: 'long-document', sentAt: old,
      text: '', attachments: [{ name: 'synthetic.docx', kind: 'file' }] }], old).ids[0]!;
    store.saveExtraction(store.attachments(messageId)[0]!.id, { extractorVersion: 'synthetic', status: 'ready',
      chunks: Array.from({ length: 61 }, (_, ordinal) => ({ ordinal, location: `段落 ${ordinal}`, text: `合成资料 ${ordinal}`,
        status: 'ready' as const, error: null, imageDataUrl: null })) });
    collectNotice = () => {
      const arrived = fromUnix(Date.now() / 1000 - 20)!;
      store.ingest([{ accountId: '100', groupId: '300', messageId: 'new-notice', text: '明天交报告', sentAt: arrived }], arrived);
    };
    store.saveConfig({ ...store.config(), analysisEnabled: true });
    service.action({ action: 'analyze' });
    await waitFor(() => !service.busy() && store.listBatches().items.filter(batch => batch.status === 'applied').length === 2);
    expect(order).toEqual(['200', '300', '200', '200']);
    expect(store.listBatches().items.every(batch => batch.status === 'applied')).toBe(true);
    expect(store.listBatches().items.reduce((count, batch) => count + store.batch(batch.id)!.attempts.length, 0)).toBe(4);
  });
  it('automatically resumes known credential failures with a new key without retrying uncertain work', async () => {
    let valid = false;
    const fetcher = vi.fn(async () => valid ? successfulAnalysis() : new Response(JSON.stringify({ error: { message: 'invalid key' } }), { status: 401 }));
    const { service, store, send } = await setup(fetcher);
    await service.configure({ ...store.config(), enabled: true, groupIds: ['200'] }); send('unknown');
    await waitFor(() => store.stats().messages === 1 && !service.busy());
    const unknown = store.sealBatches({ force: true })[0]!; store.failBatch(unknown.id, 'synthetic unknown response', true);
    send('credential'); await waitFor(() => store.stats().messages === 2);
    await service.configure({ ...store.config(), analysisEnabled: true }); await waitFor(() => !service.busy());
    service.action({ action: 'analyze' }); await waitFor(() => !service.busy());
    const rejected = store.listBatches().items.find(batch => batch.id !== unknown.id)!;
    expect(service.snapshot()).toMatchObject({ analysisWaitingForKey: true, config: { enabled: true, analysisEnabled: false } });
    expect(store.batch(rejected.id)?.status).toBe('failed'); expect(fetcher).toHaveBeenCalledTimes(1);
    valid = true; await service.credentialsChanged({ configured: true });
    await waitFor(() => !service.busy() && store.batch(rejected.id)?.status === 'applied');
    expect(service.snapshot()).toMatchObject({ error: null, analysisWaitingForKey: false, config: { analysisEnabled: true } });
    expect(store.batch(unknown.id)?.status).toBe('uncertain'); expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('recovers a persisted unsent sync timeout once after a successful sync of the same key', async () => {
    const fetcher = vi.fn(async () => successfulAnalysis());
    const { service, store } = await setup(fetcher);
    await service.configure({ ...store.config(), enabled: true, groupIds: ['200'] }); await waitFor(() => !service.busy());
    const sentAt = fromUnix(Date.now() / 1000 - 20)!;
    store.ingest([{ accountId: '100', groupId: '200', messageId: 'legacy-preflight', text: '合成通知', sentAt }], sentAt);
    store.saveConfig({ ...store.config(), analysisEnabled: true });
    const batch = store.sealBatches({ force: true })[0]!; store.claimBatch();
    store.failBatch(batch.id, '云端密钥同步暂未完成，未使用旧密钥；连接恢复后会自动重试'); store.pauseForCredentials('AUTH', batch.id);
    expect(service.resumeAfterCloudKeySync()).toBe(true);
    expect(service.resumeAfterCloudKeySync()).toBe(false);
    expect(service.snapshot()).toMatchObject({ analysisWaitingForKey: false, config: { analysisEnabled: true } });
    expect(store.batch(batch.id)).toMatchObject({ status: 'pending', attempts: [] }); expect(fetcher).not.toHaveBeenCalled();
    service.action({ action: 'analyze' }); await waitFor(() => !service.busy());
    expect(store.batch(batch.id)?.status).toBe('applied'); expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('ignores duplicate revision callbacks when the worker lost its receipt and the new key was also rejected', async () => {
    const fetcher = vi.fn(async () => new Response('{}', { status: 401 }));
    const { service, store, send } = await setup(fetcher);
    await service.configure({ ...store.config(), enabled: true, groupIds: ['200'] }); send('repeated-revision');
    await waitFor(() => store.stats().messages === 1 && !service.busy());
    await service.configure({ ...store.config(), analysisEnabled: true }); await waitFor(() => !service.busy());
    service.action({ action: 'analyze' }); await waitFor(() => !service.busy());
    const change = { sourceId: '1'.repeat(64), revision: '11111111-1111-4111-8111-111111111111', configured: true };
    await service.credentialsChanged(change); await waitFor(() => !service.busy());
    expect(fetcher).toHaveBeenCalledTimes(2); expect(store.config().analysisEnabled).toBe(false);
    await service.credentialsChanged(change); await waitFor(() => !service.busy());
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(service.snapshot()).toMatchObject({ analysisWaitingForKey: true, config: { analysisEnabled: false } });
    await service.credentialsChanged({ ...change, revision: '22222222-2222-4222-8222-222222222222' }); await waitFor(() => !service.busy());
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
  it('does not mistake a key synchronized during retrieval for an obsolete in-flight key', async () => {
    let notify: (() => Promise<unknown>) | undefined;
    const fetcher = vi.fn(async () => new Response('{}', { status: 401 }));
    const { service, store, send } = await setup(fetcher, { getApiKey: async () => { await notify!(); return 'new-rejected-key'; } });
    notify = () => service.credentialsChanged({ sourceId: '1'.repeat(64), revision: '11111111-1111-4111-8111-111111111111', configured: true });
    await service.configure({ ...store.config(), enabled: true, groupIds: ['200'] }); send('sync-before-request');
    await waitFor(() => store.stats().messages === 1 && !service.busy());
    await service.configure({ ...store.config(), analysisEnabled: true }); await waitFor(() => !service.busy());
    service.action({ action: 'analyze' }); await waitFor(() => !service.busy());
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(service.snapshot()).toMatchObject({ analysisWaitingForKey: true, config: { analysisEnabled: false } });
  });
  it('keeps collecting while keys are cleared and recovers missing-key work in a new service instance', async () => {
    let key: string | null = null;
    const fetcher = vi.fn(async () => successfulAnalysis());
    const { service, store, repository, send } = await setup(fetcher, { getApiKey: async () => key });
    await service.configure({ ...store.config(), enabled: true, groupIds: ['200'] }); send('missing-key');
    await waitFor(() => store.stats().messages === 1 && !service.busy());
    await service.configure({ ...store.config(), analysisEnabled: true }); await waitFor(() => !service.busy());
    service.action({ action: 'analyze' }); await waitFor(() => !service.busy());
    const batch = store.listBatches().items[0]!;
    expect(store.credentialPause()?.reason).toBe('NO_API_KEY'); expect(fetcher).not.toHaveBeenCalled();
    await service.credentialsChanged({ configured: false }); send('while-waiting');
    await waitFor(() => store.stats().messages === 2);
    expect(store.batch(batch.id)?.status).toBe('failed'); expect(service.snapshot().config.enabled).toBe(true);
    service.stop(); key = 'new-synthetic-key';
    const restarted = createCaptureService({ store, repository, credentials: { get: async () => 'synthetic-token', set: async () => {}, status: () => ({ configured: true }) }, getApiKey: async () => key, extract: async () => ({ parts: [], warnings: [], status: 'ready' }), fetch: fetcher });
    cleanups.push(() => restarted.stop());
    expect(restarted.snapshot().analysisWaitingForKey).toBe(true);
    await restarted.credentialsChanged({ configured: true });
    await waitFor(() => !restarted.busy() && store.batch(batch.id)?.status === 'applied');
    expect(store.stats().messages).toBe(2); expect(fetcher).toHaveBeenCalledTimes(1);
    await restarted.credentialsChanged({ configured: false });
    expect(restarted.snapshot()).toMatchObject({ analysisWaitingForKey: true, config: { enabled: true, analysisEnabled: false } });
    await restarted.credentialsChanged({ configured: true }); expect(store.config().analysisEnabled).toBe(true);
  });
  it('preserves waiting through ordinary settings but respects explicit manual pause and disconnect', async () => {
    const { service, store } = await setup();
    await service.configure({ ...store.config(), enabled: true, analysisEnabled: true, groupIds: ['200'] }); await waitFor(() => !service.busy());
    await service.credentialsChanged({ configured: false });
    await service.configure({ ...store.config(), enabled: false }); expect(service.snapshot().analysisWaitingForKey).toBe(true);
    await service.credentialsChanged({ configured: true }); expect(store.config().analysisEnabled).toBe(true); await waitFor(() => !service.busy());
    await service.configure({ ...store.config(), analysisEnabled: false });
    await service.credentialsChanged({ configured: true }); expect(store.config().analysisEnabled).toBe(false);
    await service.configure({ ...store.config(), enabled: true, analysisEnabled: true }); await waitFor(() => !service.busy());
    await service.credentialsChanged({ configured: false }); service.action({ action: 'pause-analysis' });
    await service.credentialsChanged({ configured: true });
    expect(service.snapshot()).toMatchObject({ analysisWaitingForKey: false, config: { enabled: true, analysisEnabled: false } });
    await service.configure({ ...store.config(), analysisEnabled: true }); await waitFor(() => !service.busy());
    await service.credentialsChanged({ configured: false });
    await service.configure({ ...store.config(), analysisEnabled: false }, { analysisIntent: true });
    await service.credentialsChanged({ configured: true }); expect(store.config().analysisEnabled).toBe(false);
    await service.configure({ ...store.config(), analysisEnabled: true }); await waitFor(() => !service.busy());
    await service.credentialsChanged({ configured: false }); service.action({ action: 'disconnect' });
    await service.credentialsChanged({ configured: true }); expect(store.config().analysisEnabled).toBe(false);
  });
  it('saves an in-flight result when a key is cleared and never sends it twice after restoration', async () => {
    let release: ((response: Response) => void) | undefined;
    const fetcher = vi.fn(() => new Promise<Response>(resolve => { release = resolve; }));
    const { service, store, send } = await setup(fetcher);
    await service.configure({ ...store.config(), enabled: true, groupIds: ['200'] }); send('in-flight');
    await waitFor(() => store.stats().messages === 1 && !service.busy());
    await service.configure({ ...store.config(), analysisEnabled: true }); await waitFor(() => !service.busy());
    service.action({ action: 'analyze' }); await waitFor(() => !!release);
    await service.credentialsChanged({ configured: false });
    release!(successfulAnalysis()); await waitFor(() => !service.busy());
    expect(store.listBatches().items[0]?.status).toBe('applied'); expect(store.config().analysisEnabled).toBe(false);
    await service.credentialsChanged({ configured: true }); await waitFor(() => !service.busy());
    expect(store.listBatches().items[0]?.status).toBe('applied'); expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('keeps synchronization failures pending without disabling analysis or repeating completed paid fragments', async () => {
    let reads = 0;
    const fetcher = vi.fn(async () => successfulAnalysis());
    const { service, store } = await setup(fetcher, { getApiKey: async () => {
      if (++reads === 2) throw new WorkflowError('CANCELLED', '等待云端密钥同步，连接恢复后会自动重试');
      return 'synthetic-api';
    } });
    await service.configure({ ...store.config(), enabled: true, groupIds: ['200'] }); await waitFor(() => !service.busy());
    store.ingest([{ accountId: '100', groupId: '200', messageId: 'fragment-sync-failure', sentAt: fromUnix(Date.now() / 1000)!, text: '合成通知'.repeat(13000) }]);
    await service.configure({ ...store.config(), analysisEnabled: true }); await waitFor(() => !service.busy());
    service.action({ action: 'analyze' }); await waitFor(() => !service.busy());
    expect(store.listBatches().items[0]?.status).toBe('pending'); expect(fetcher).toHaveBeenCalledTimes(1);
    expect(service.snapshot()).toMatchObject({ analysisWaitingForKey: false, config: { analysisEnabled: true } });
    service.action({ action: 'analyze' }); await waitFor(() => !service.busy());
    expect(store.listBatches().items[0]?.status).toBe('applied'); expect(fetcher).toHaveBeenCalledTimes(2);
    expect(reads).toBe(3);
  });
  it('notifies saved fragment progress and retries an invalid later answer locally without another paid request', async () => {
    const onPlannerChanged = vi.fn(), groupSizes: number[] = [];
    let firstSourceId = '', invalidAnswer: unknown;
    const fetcher = vi.fn(async (_url: string | URL | Request, request?: RequestInit) => {
      const payload = JSON.parse(String(request?.body));
      const sent = JSON.parse(payload.messages.find((message: { role: string }) => message.role === 'user').content[0].text) as { units: { id: string; text: string }[] };
      groupSizes.push(sent.units.length);
      if (groupSizes.length === 1) firstSourceId = sent.units.at(-1)!.id;
      else {
        expect(onPlannerChanged).toHaveBeenCalledTimes(1);
        expect(repository.snapshot().candidates).toHaveLength(1);
        expect(sent.units.every(unit => unit.id !== firstSourceId)).toBe(true);
      }
      const answer = { candidates: [{ title: '领取合成活动资料', action: '领取合成活动资料', benefit: '', benefitKind: 'unknown', potentialBenefit: '',
        conditions: [], uncertainties: [], sourceIds: [groupSizes.length === 1 ? sent.units[0]!.id : firstSourceId], sourceQuote: sent.units[0]!.text, deadline: null, eventStart: null, eventEnd: null,
        location: '', temporalEvidence: [], relation: { kind: 'new', candidateId: null } }] };
      if (groupSizes.length === 2) invalidAnswer = { ...answer, candidates: answer.candidates.map(value => ({ ...value, sourceIds: [`invalid-wire-id:${firstSourceId}`] })) };
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(answer) }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }));
    });
    const { service, store, repository } = await setup(fetcher, { onPlannerChanged });
    await service.configure({ ...store.config(), enabled: true, groupIds: ['200'] }); await waitFor(() => !service.busy());
    const messageId = store.ingest([{ accountId: '100', groupId: '200', messageId: 'synthetic-fragment-progress', sentAt: fromUnix(Date.now() / 1000)!, text: '',
      attachments: [{ kind: 'file', name: '合成活动名单.xlsx' }] }]).ids[0]!;
    store.saveExtraction(store.attachments(messageId)[0]!.id, { extractorVersion: 'synthetic-ready', chunks: Array.from({ length: 31 }, (_, ordinal) => ({
      ordinal, location: `第 ${ordinal + 1} 页`, text: `领取合成活动资料；合成名单第 ${ordinal + 1} 页`, imageDataUrl: null, status: 'ready' as const, error: null,
    })) });
    await service.configure({ ...store.config(), enabled: false, analysisEnabled: true }); await waitFor(() => !service.busy());
    service.action({ action: 'analyze' }); await waitFor(() => !service.busy());
    const batch = store.batch(store.listBatches().items[0]!.id)!, saved = repository.snapshot();
    expect(groupSizes).toEqual([30, 1]); expect(fetcher).toHaveBeenCalledTimes(2);
    expect(saved.candidates).toHaveLength(1); expect(saved.sources).toHaveLength(1); expect(onPlannerChanged).toHaveBeenCalledTimes(1);
    expect(batch.result).toMatchObject({ completed: [expect.any(Object)], pendingResponse: { value: invalidAnswer } });
    expect(batch.error).toContain('回答已保存在本机'); expect(batch.error).toContain('已完成内容保留'); expect(batch.error).toContain('不会自动重新付费请求');
    service.action({ action: 'retry', batchId: batch.id }); await waitFor(() => !service.busy());
    expect(fetcher).toHaveBeenCalledTimes(2); expect(onPlannerChanged).toHaveBeenCalledTimes(1);
    expect(repository.snapshot().candidates).toEqual(saved.candidates); expect(repository.snapshot().sources).toEqual(saved.sources);
    expect(store.batch(batch.id)?.result).toEqual(batch.result); expect(store.batch(batch.id)?.error).toContain('回答已保存在本机');
  });
  it('uses a rotated key after an in-flight rejection but honors a manual pause during the request', async () => {
    let release: ((response: Response) => void) | undefined;
    let hold = true;
    const fetcher = vi.fn(() => hold ? new Promise<Response>(resolve => { release = resolve; }) : Promise.resolve(successfulAnalysis()));
    const { service, store, send } = await setup(fetcher);
    await service.configure({ ...store.config(), enabled: true, groupIds: ['200'] }); send('rotation');
    await waitFor(() => store.stats().messages === 1 && !service.busy());
    await service.configure({ ...store.config(), analysisEnabled: true }); await waitFor(() => !service.busy());
    service.action({ action: 'analyze' }); await waitFor(() => !!release);
    await service.credentialsChanged({ configured: true }); hold = false;
    release!(new Response('{}', { status: 401 })); await waitFor(() => !service.busy());
    expect(store.listBatches().items[0]?.status).toBe('applied'); expect(fetcher).toHaveBeenCalledTimes(2);
    hold = true; release = undefined; send('manual-pause'); await waitFor(() => store.stats().messages === 2);
    service.action({ action: 'analyze' }); await waitFor(() => !!release);
    service.action({ action: 'pause-analysis' }); await service.credentialsChanged({ configured: true });
    release!(new Response('{}', { status: 401 })); await waitFor(() => !service.busy());
    expect(service.snapshot()).toMatchObject({ analysisWaitingForKey: false, config: { analysisEnabled: false } });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
  it.each([402, 429])('does not resume balance or rate-limit failures (%s) after a key sync', async status => {
    const fetcher = vi.fn(async () => new Response('{}', { status }));
    const { service, store, send } = await setup(fetcher);
    await service.configure({ ...store.config(), enabled: true, groupIds: ['200'] }); send('non-credential');
    await waitFor(() => store.stats().messages === 1 && !service.busy());
    await service.configure({ ...store.config(), analysisEnabled: true }); await waitFor(() => !service.busy());
    service.action({ action: 'analyze' }); await waitFor(() => !service.busy());
    await service.credentialsChanged({ configured: true }); await waitFor(() => !service.busy());
    expect(store.config().analysisEnabled).toBe(false); expect(store.listBatches().items[0]?.status).toBe('failed');
    expect(service.snapshot().analysisWaitingForKey).toBe(false); expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('pauses on rejected credentials and clears the old error after an explicit repaired-key resume', async () => {
    let valid = false;
    const fetcher = vi.fn(async () => valid
      ? new Response(JSON.stringify({ choices: [{ message: { content: '{"candidates":[]}' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }))
      : new Response('{}', { status: 401 }));
    const { service, store, send } = await setup(fetcher);
    await service.configure({ ...store.config(), enabled: true, groupIds: ['200'] });
    send('synthetic-key-repair'); await waitFor(() => store.stats().messages === 1 && !service.busy());
    await service.configure({ ...store.config(), enabled: false, analysisEnabled: true }); await waitFor(() => !service.busy());
    service.action({ action: 'analyze' }); await waitFor(() => !service.busy() && !store.config().analysisEnabled);
    expect(service.snapshot().error).toContain('密钥无效');
    expect(fetcher).toHaveBeenCalledTimes(1);
    const batch = store.listBatches().items[0]!; expect(batch.status).toBe('failed');
    valid = true; store.retryBatch(batch.id);
    await service.configure({ ...store.config(), analysisEnabled: true }); await waitFor(() => !service.busy());
    expect(service.snapshot()).toMatchObject({ error: null, config: { analysisEnabled: true } });
    expect(store.batch(batch.id)?.status).toBe('applied'); expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('keeps self, other and all mention identities in normalized text', () => {
    const message = normalizeMessage({ group_id: '200', message_id: 'recipients', time: Date.now() / 1000,
      message: [{ type: 'at', data: { qq: '100' } }, { type: 'at', data: { qq: '300' } }, { type: 'at', data: { qq: 'all' } }] }, '100', new Map());
    expect(message?.text).toBe('@我@其他成员@全体成员');
    expect(message?.segments).toHaveLength(3);
  });
  it('collects messages addressed only to others without downloading their attachments or calling AI', async () => {
    const downloader = vi.fn(async () => { throw Error('not needed'); });
    const extract = vi.fn(async () => { throw Error('not needed'); });
    const getApiKey = vi.fn(async () => 'synthetic-api');
    const fetcher = vi.fn(async () => { throw Error('not needed'); });
    const { service, store, repository } = await setup(fetcher, { downloader, extract, getApiKey });
    await service.configure({ ...store.config(), enabled: true, groupIds: ['200'] }); await waitFor(() => !service.busy());
    store.ingest([normalizeMessage({ group_id: '200', message_id: 'another-person-file', time: Date.now() / 1000,
      message: [{ type: 'at', data: { qq: '300' } }, { type: 'text', data: { text: '请你提交附件' } }, { type: 'file', data: { file_id: 'synthetic-file', name: '材料.pdf' } }] }, '100', new Map())!]);
    await service.configure({ ...store.config(), enabled: false, analysisEnabled: true }); await waitFor(() => !service.busy());
    service.action({ action: 'analyze' }); await waitFor(() => store.listBatches().items[0]?.status === 'applied' && !service.busy());
    expect(downloader).not.toHaveBeenCalled(); expect(extract).not.toHaveBeenCalled(); expect(fetcher).not.toHaveBeenCalled(); expect(getApiKey).not.toHaveBeenCalled();
    expect(store.stats().messages).toBe(1); expect(repository.snapshot().candidates).toHaveLength(0);
  });
  it('requires account/group opt-in, deduplicates and labels empty historical responses as partial', async () => {
    const { service, store, send, actions } = await setup();
    expect(service.snapshot()).toMatchObject({ accountName: '合成测试', config: { accountId: '100', enabled: false, groupIds: [] } });
    send('before'); await new Promise(r => setTimeout(r, 30)); expect(store.stats().messages).toBe(0);
    await service.configure({ ...store.config(), enabled: true, groupIds: ['200'] });
    send('1'); send('1'); send('unselected', '999');
    await waitFor(() => store.stats().messages === 1 && !service.busy());
    expect(store.listCoverage()[0]?.status).toBe('partial'); expect(actions).not.toContain('send_group_msg'); expect(JSON.stringify(service.snapshot())).not.toContain('test-token');
    await service.configure({ ...store.config(), enabled: false }); send('paused'); await new Promise(r => setTimeout(r, 30)); expect(store.stats().messages).toBe(1);
  });
  it('uses persisted SnowLuma pagination for manual connections and service restarts', async () => {
    const pages: Record<string, unknown>[] = []; const now = Date.now() / 1000;
    const { service, store } = await setup(undefined, {}, request => {
      if (request.action !== 'get_group_msg_history') return undefined;
      pages.push(request.params);
      return { messages: [{ group_id: '200', message_id: request.params.message_id ? 'older' : 'cursor-message', message_seq: 'unrelated-sequence', time: now - (request.params.message_id ? 8 * 86400 : 60), message: [] }] };
    });
    await service.configure({ ...store.config(), flavor: 'snowluma' });
    expect(service.snapshot().connection).toBe('disconnected');
    await service.connect(); await service.configure({ ...store.config(), enabled: true, groupIds: ['200'] }); await waitFor(() => !service.busy());
    expect(pages).toEqual([{ group_id: '200', count: 100, reverse_order: true }, { group_id: '200', count: 100, reverse_order: true, message_id: 'cursor-message' }]);
    service.stop(); await service.start(); await waitFor(() => !service.busy());
    expect(pages.slice(2)).toEqual(pages.slice(0, 2));
    expect(detectExistingBridge).not.toHaveBeenCalled();
  });
  it('persists detected flavor and retains it when later reconnecting without configuration detection', async () => {
    const { service, store } = await setup();
    vi.mocked(detectExistingBridge).mockResolvedValue([{ endpoint: store.config().endpoint, token: 'detected-synthetic-token', flavor: 'snowluma', source: 'SnowLuma' }]);
    await service.connect({ detect: true }); expect(store.config().flavor).toBe('snowluma');
    vi.mocked(detectExistingBridge).mockClear().mockResolvedValue([]);
    await service.connect(); expect(service.snapshot().config.flavor).toBe('snowluma'); expect(detectExistingBridge).not.toHaveBeenCalled();
  });
  it('pauses queued analysis before manual or detected bridge changes and preserves pending attachments', async () => {
    const getApiKey = vi.fn(async () => 'synthetic-api');
    const { service, store } = await setup(undefined, { getApiKey });
    await service.configure({ ...store.config(), enabled: true, groupIds: ['200'] }); await waitFor(() => !service.busy());
    store.ingest([normalizeMessage({ group_id: '200', message_id: 'queued-file', time: Date.now() / 1000,
      message: [{ type: 'text', data: { text: '请读取附件' } }, { type: 'file', data: { file_id: 'file-1', name: '合成通知.pdf' } }],
    }, '100', new Map())!]);
    const batch = store.sealBatches({ force: true })[0]!;
    store.saveConfig({ ...store.config(), analysisEnabled: true });
    const manual = await service.configure({ ...store.config(), flavor: 'snowluma' });
    expect(manual.config).toMatchObject({ enabled: false, analysisEnabled: false });
    expect(store.batch(batch.id)?.status).toBe('pending'); expect(store.listMessages().items[0]?.attachments[0]?.status).toBe('pending');
    expect(service.busy()).toBe(false); expect(getApiKey).not.toHaveBeenCalled();
    await service.connect(); expect(service.snapshot().connection).toBe('online');
    expect(service.snapshot().config.analysisEnabled).toBe(false);
    store.saveConfig({ ...store.config(), analysisEnabled: true });
    vi.mocked(detectExistingBridge).mockResolvedValue([{ endpoint: store.config().endpoint, token: 'detected-synthetic-token', flavor: 'napcat' }]);
    await service.connect({ detect: true });
    expect(service.snapshot().config).toMatchObject({ flavor: 'napcat', enabled: false, analysisEnabled: false });
    expect(store.batch(batch.id)?.status).toBe('pending'); expect(store.listMessages().items[0]?.attachments[0]?.status).toBe('pending');
    expect(getApiKey).not.toHaveBeenCalled();
  });
  it('disconnects and clears active authorization while preserving credentials and collected data', async () => {
    const credentials = { get: vi.fn(async () => 'saved-synthetic-token'), set: vi.fn(async () => {}), status: () => ({ configured: true }) };
    const { service, store, send } = await setup(undefined, { credentials });
    await service.configure({ ...store.config(), enabled: true, groupIds: ['200'] }); send('retained'); await waitFor(() => store.stats().messages === 1 && !service.busy());
    const result = service.action({ action: 'disconnect' });
    expect(result).toMatchObject({ connection: 'disconnected', accountName: null, accountLabel: null, credentialConfigured: true, config: { enabled: false, analysisEnabled: false, accountId: null, groupIds: [] } });
    expect(store.stats().messages).toBe(1); expect(credentials.set).not.toHaveBeenCalled();
    await service.connect(); expect(service.snapshot()).toMatchObject({ accountName: '合成测试', config: { accountId: '100', enabled: false, groupIds: [] } });
  });
  it('unknown API response is parked after one request and requires explicit retry', async () => {
    let calls = 0; const { service, store, send } = await setup(async () => { calls++; throw Error('interrupted'); });
    await service.configure({ ...store.config(), enabled: true, groupIds: ['200'] }); send('1');
    await waitFor(() => store.stats().messages === 1 && !service.busy());
    await service.configure({ ...store.config(), enabled: false, analysisEnabled: true }); await waitFor(() => !service.busy());
    service.action({ action: 'analyze' }); await waitFor(() => !service.busy());
    expect(calls).toBe(1); expect(store.listBatches().items[0]?.status).toBe('uncertain');
    await service.credentialsChanged({ configured: true }); expect(store.config().analysisEnabled).toBe(true);
    service.action({ action: 'analyze' }); await waitFor(() => !service.busy()); expect(calls).toBe(1);
  });
  it('rejects groups not returned by the authenticated account', async () => {
    const { service, store } = await setup(); await expect(service.configure({ ...store.config(), enabled: true, groupIds: ['999'] })).rejects.toMatchObject({ code: 'VALIDATION' }); expect(store.config().groupIds).toEqual([]);
  });
  it('preserves file/quote locators internally and never mistakes voice/video as text', () => {
    const message = normalizeMessage({ group_id: '200', message_id: '1', time: 1792713600, message: [{ type: 'text', data: { text: '请看文件' } }, { type: 'file', data: { name: '作业.pdf', file_id: 'file-1', size: 300 } }, { type: 'record', data: { file: 'voice' } }, { type: 'reply', data: { id: 'old' } }] }, '100', new Map());
    expect(message?.text).toBe('请看文件'); expect(message?.attachments?.map(a => a.kind)).toEqual(['file', 'voice', 'other']); expect(message?.attachments?.[0]?.locator).toMatchObject({ data: { file_id: 'file-1' } });
  });
  it('recognizes a NapCat file segment filename while preserving its original locator and IDs', () => {
    const segment = { type: 'file', data: { file: '合成实验操作说明.docx', file_id: '/synthetic-file-id', file_size: '2318065', url: 'https://example.com/synthetic-download' } };
    const message = normalizeMessage({ group_id: '200', message_id: 'synthetic-docx', time: 1792713600, message: [segment] }, '100', new Map());
    expect(message).toMatchObject({ messageId: 'synthetic-docx', groupId: '200', segments: [segment], attachments: [{ kind: 'file', name: '合成实验操作说明.docx', size: 2318065, locator: segment }] });
  });
  it('keeps explicit name variants ahead of the NapCat file fallback', () => {
    for (const field of ['name', 'file_name', 'filename']) {
      const message = normalizeMessage({ group_id: '200', message_id: field, time: 1792713600, message: [{ type: 'file', data: { [field]: '原有文件名.pdf', file: '备用文件名.docx', file_id: '/synthetic-id' } }] }, '100', new Map());
      expect(message?.attachments?.[0]?.name).toBe('原有文件名.pdf');
    }
  });
  it('does not interpret file URLs, paths, encoded payloads or opaque IDs as display filenames', () => {
    for (const file of ['https://example.com/file.docx', 'file:///C:/synthetic/file.docx', 'C:\\synthetic\\file.docx', 'C:file.docx', '/synthetic/file.docx', '../file.docx', 'folder/file.docx',
      'data:application/pdf;base64,c3ludGhldGlj', 'base64://c3ludGhldGlj', 'c3ludGhldGlj', '/synthetic-id', 'file\u0000.docx', 'file\n.docx', `${'x'.repeat(1000)}.pdf`]) {
      const segment = { type: 'file', data: { file, file_id: '/synthetic-id' } };
      const message = normalizeMessage({ group_id: '200', message_id: 'unsafe-name', time: 1792713600, message: [segment] }, '100', new Map());
      expect(message?.attachments?.[0], file).toMatchObject({ name: '未命名文件', locator: segment });
    }
  });
  it('keeps image, voice and video file locators from changing their existing fallback names', () => {
    const segments = ['image', 'record', 'video'].map(type => ({ type, data: { file: 'synthetic-file.pdf' } }));
    const message = normalizeMessage({ group_id: '200', message_id: 'media-names', time: 1792713600, message: segments }, '100', new Map());
    expect(message?.attachments?.map(attachment => attachment.name)).toEqual(['群图片.jpg', '语音', '视频']);
    expect(message?.attachments?.map(attachment => attachment.locator)).toEqual(segments);
  });
  it('catches up newest disconnected messages before resuming a saved older cursor', async () => {
    let resumed = false; const cursors: unknown[] = []; const now = Date.now() / 1000;
    const { service, store } = await setup(undefined, {}, request => {
      if (!resumed || request.action !== 'get_group_msg_history') return undefined;
      cursors.push(request.params.message_seq);
      return { messages: request.params.message_seq === 'older-frontier' ? [{ group_id: '200', message_id: 'ancient', time: now - 8 * 86400, message: [] }] : [
        { group_id: '200', message_id: 'newest', time: now - 60, message: [{ type: 'text', data: { text: '断线期间新通知' } }] },
        { group_id: '200', message_id: 'head-overlap', time: now - 7200, message: [] },
      ] };
    });
    await service.configure({ ...store.config(), enabled: true, groupIds: ['200'] }); await waitFor(() => !service.busy());
    store.saveCoverage({ accountId: '100', groupId: '200', status: 'partial', windowStart: fromUnix(now - 7 * 86400)!, windowEnd: fromUnix(now - 3600)!, earliestAt: null, cursor: 'older-frontier', fetchedCount: 0, updatedAt: fromUnix(now)!, error: 'synthetic partial' });
    resumed = true; service.action({ action: 'backfill' }); await waitFor(() => !service.busy());
    expect(cursors).toEqual([undefined, 'older-frontier']); expect(store.messageByKey('100', '200', 'newest')?.text).toBe('断线期间新通知'); expect(store.listCoverage()[0]?.status).toBe('complete');
  });
  it('keeps paused preparation pending and resumes it without a hidden request during the pause', async () => {
    let release: ((value: string) => void) | undefined, calls = 0, pauseKey = true;
    const { service, store, send } = await setup(async () => { calls++; return new Response(JSON.stringify({ choices: [{ message: { content: '{"candidates":[]}' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })); }, { getApiKey: async () => pauseKey ? new Promise<string>(resolve => { release = resolve; }) : 'synthetic' });
    await service.configure({ ...store.config(), enabled: true, groupIds: ['200'] }); send('paused-analysis'); await waitFor(() => store.stats().messages === 1 && !service.busy());
    await service.configure({ ...store.config(), enabled: false, analysisEnabled: true }); await waitFor(() => !service.busy());
    service.action({ action: 'analyze' }); await waitFor(() => !!release);
    expect(() => service.action({ action: 'disconnect' })).toThrow('仍在处理');
    expect(() => service.cleanAttachments({ retentionDays: 30, maxBytes: 1024 ** 3 })).toThrow('请等待当前采集/分析完成后再清理附件');
    expect(store.config().accountId).toBe('100');
    await service.configure({ ...store.config(), analysisEnabled: false }); release!('synthetic'); await waitFor(() => !service.busy());
    expect(calls).toBe(0); expect(store.listBatches().items[0]?.status).toBe('pending');
    pauseKey = false; await service.configure({ ...store.config(), analysisEnabled: true }); await waitFor(() => !service.busy());
    expect(calls).toBe(1); expect(store.listBatches().items[0]?.status).toBe('applied');
  });
  it('labels message and attachment limits rather than silently truncating them', () => {
    const message = normalizeMessage({ group_id: '200', message_id: 'long', time: Date.now() / 1000, message: Array.from({ length: 1001 }, () => ({ type: 'file', data: { name: 'x'.repeat(2000), file_id: 'file' } })) }, '100', new Map());
    expect(message?.attachments).toHaveLength(100); expect(message?.attachments?.[0]?.name.length).toBe(1000);
    expect(message?.text).toContain('超过 1000'); expect(message?.text).toContain('附件超过 100');
  });
  it('preserves safe attachment failure details and statuses through the capture UI data', async () => {
    const { service, store } = await setup(async () => new Response(JSON.stringify({ choices: [{ message: { content: '{"candidates":[]}' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })), {
      downloader: async () => { throw new AttachmentDownloadError('附件超过自动下载的大小上限', 'too-large'); },
    }, request => request.action === 'get_group_file_url' ? { url: 'https://gchat.qpic.cn/synthetic.pdf' } : undefined);
    await service.configure({ ...store.config(), enabled: true, groupIds: ['200'] }); await waitFor(() => !service.busy());
    store.ingest([normalizeMessage({ group_id: '200', message_id: 'file-failure', time: Date.now() / 1000, message: [{ type: 'text', data: { text: '合成文件通知' } }, { type: 'file', data: { file_id: 'file-1', name: '通知.pdf' } }] }, '100', new Map())!]);
    await service.configure({ ...store.config(), enabled: false, analysisEnabled: true }); await waitFor(() => !service.busy());
    service.action({ action: 'analyze' }); await waitFor(() => !service.busy());
    expect(store.listMessages().items[0]?.attachments[0]).toMatchObject({ status: 'too-large', error: '附件超过自动下载的大小上限' });
  });
});

it('finishes the current request during drain and resumes the next batch only after cancellation', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const fetcher = vi.fn(async () => { await gate; return successfulAnalysis(); });
  const { service, store, send, actions } = await setup(fetcher);
  await service.configure({ ...store.config(), enabled: true, groupIds: ['200'] });
  send('first'); send('second');
  await waitFor(() => store.stats().messages === 2 && !service.busy());
  store.sealBatches({ force: true, maxMessages: 1 });
  store.saveConfig({ ...store.config(), analysisEnabled: true });
  service.action({ action: 'analyze' });
  await waitFor(() => fetcher.mock.calls.length === 1);
  service.beginDrain();
  expect(service.activeOperation()).toMatch(/QQ.*分析/);
  release();
  await waitFor(() => !service.busy());
  expect(service.activeOperation()).toBeNull();
  expect(store.stats().pendingBatches).toBe(1);
  const count = actions.length;
  await service.connect(); service.action({ action: 'backfill' });
  expect(actions).toHaveLength(count);
  service.cancelDrain();
  await waitFor(() => !service.busy() && store.stats().pendingBatches === 0);
  expect(fetcher).toHaveBeenCalledTimes(2);
});
