import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelRequestRunner } from '../ai/request-queue';
import { nowInstant } from '../domain/time';
import { createRepository } from '../storage/repository';
import { analyzeCapture } from './analysis';
import { createCaptureService } from './service';
import type { BridgeHealth, BridgeOptions } from './bridge';
import type { CaptureAttachmentLocation } from './download';
import { createCaptureStore } from './store';

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); vi.useRealTimers(); });

function fixture(time: string, options: { runModel?: ModelRequestRunner; offPeakOnly?: boolean; onChanged?: () => void } = {}) {
  vi.useFakeTimers(); vi.setSystemTime(new Date(time));
  const repository = createRepository(':memory:'), store = createCaptureStore(':memory:');
  store.saveConfig({ ...store.config(), enabled: true, accountId: '100', groupIds: ['200'], offPeakOnly: options.offPeakOnly ?? true });
  const texts: string[] = [];
  const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
    const body = JSON.parse(JSON.parse(String(init?.body)).messages[1].content[0].text);
    texts.push(...body.units.map((unit: { text: string }) => unit.text));
    return new Response(JSON.stringify({ choices: [{ message: { content: '{"candidates":[]}' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
  });
  const downloader = vi.fn(async () => Buffer.from('synthetic attachment'));
  const extract = vi.fn(async () => ({ status: 'ready' as const, warnings: [], parts: [{ text: '合成文档正文', locator: '正文' }] }));
  const getApiKey = vi.fn(async () => 'synthetic-api');
  let bridge!: BridgeOptions;
  const service = createCaptureService({ store, repository, onChanged: options.onChanged, getApiKey, fetch: fetcher, extract, downloader, runModel: options.runModel,
    credentials: { get: async () => 'synthetic-token', set: async () => {}, status: () => ({ configured: true }) },
    bridgeFactory: config => {
      bridge = config;
      return {
        async start() {
          const health: BridgeHealth = { online: true, connected: true, state: 'online', accountId: '100', maskedAccount: 'QQ ***', nickname: '合成账号', error: null, lastEventAt: null };
          config.onHealth?.(health); return health;
        },
        stop() {}, async getGroups() { return [{ id: '200', name: '合成群' }]; },
        async history() { return { messages: [], nextCursor: null, complete: false as const }; },
        rememberMessage() { return true; }, async getReferencedMessage() { return {}; }, async getForward() { return []; },
        async getFileUrl() { return { url: 'https://example.test/synthetic.txt' } as CaptureAttachmentLocation; },
        async getImage() { throw Error('No image in fixture'); },
      };
    },
  });
  cleanups.push(() => { service.stop(); store.close(); repository.close(); });
  function ingest(messageId: string, text: string, at = nowInstant()) {
    return store.ingest([{ accountId: '100', groupId: '200', messageId, sentAt: at, importedAt: at, text }], at).ids[0]!;
  }
  function liveFile() {
    bridge.onMessage?.({ group_id: '200', message_id: 'synthetic-live-file', time: Date.now() / 1000,
      message: [{ type: 'text', data: { text: '合成附件通知' } }, { type: 'file', data: { id: 'synthetic-file', name: '合成.txt' } }] });
  }
  return { service, store, repository, fetcher, texts, getApiKey, downloader, extract, ingest, liveFile };
}

describe('automatic capture scheduling', () => {
  it('does not notify observers on idle ticks', async () => {
    const onChanged = vi.fn();
    const { service, store } = fixture('2026-10-23T12:00:00+08:00', { onChanged, offPeakOnly: false });
    store.saveConfig({ ...store.config(), enabled: false, analysisEnabled: true });
    const seal = vi.spyOn(store, 'sealBatches');
    await service.start();
    await vi.advanceTimersByTimeAsync(10_500);
    expect(seal).toHaveBeenCalledTimes(2);
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('seals automatically five minutes after arrival without another message or user action', async () => {
    const f = fixture('2026-12-07T12:30:00+08:00');
    await f.service.start(); f.ingest('first', '合成课程明天交报告');
    await vi.advanceTimersByTimeAsync(299_999);
    expect(f.store.stats()).toMatchObject({ pendingMessages: 1, batches: 0 });
    expect(f.fetcher).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.fetcher).toHaveBeenCalledOnce();
    expect(f.store.listBatches().items[0]?.status).toBe('applied');
  });

  it('downloads incoming files and applies saved results during the peak, then wakes exactly at noon', async () => {
    const f = fixture('2026-12-07T11:59:52+08:00');
    f.ingest('saved', '收到');
    const [saved] = f.store.sealBatches({ force: true });
    const markApplied = vi.spyOn(f.store, 'markApplied').mockImplementationOnce(() => { throw Error('synthetic interruption'); });
    await expect(analyzeCapture({ store: f.store, repository: f.repository, batch: f.store.claimBatch()!,
      getApiKey: f.getApiKey, canContinue: () => true, fetch: f.fetcher })).rejects.toThrow('synthetic interruption');
    markApplied.mockRestore();
    expect(f.store.batch(saved!.id)?.status).toBe('result-ready');
    f.ingest('awaiting-noon', '合成课程周五交报告', '2026-12-07T11:50:00+08:00');
    f.store.sealBatches();
    await f.service.start(); f.liveFile();
    await vi.advanceTimersByTimeAsync(7999);
    expect(f.store.batch(saved!.id)?.status).toBe('applied');
    expect(f.store.stats()).toMatchObject({ messages: 3, pendingMessages: 1, pendingBatches: 1 });
    expect(f.downloader).toHaveBeenCalledOnce(); expect(f.extract).toHaveBeenCalledOnce();
    expect(f.getApiKey).not.toHaveBeenCalled(); expect(f.fetcher).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.texts).toEqual(['合成课程周五交报告']);
  });

  it.each([
    ['午休', '2026-12-07T12:30:00+08:00', true], ['晚间', '2026-12-07T18:30:00+08:00', true],
    ['周末', '2026-12-12T10:30:00+08:00', true], ['未启用半价限制', '2026-12-07T10:30:00+08:00', false],
  ] as const)('allows automatic requests at %s', async (_period, time, offPeakOnly) => {
    const f = fixture(time, { offPeakOnly });
    f.ingest('notice', '合成课程后天交报告'); f.store.sealBatches({ force: true });
    await f.service.start(); await vi.advanceTimersByTimeAsync(5000);
    expect(f.fetcher).toHaveBeenCalledOnce();
  });

  it('rechecks the peak boundary after waiting in the shared model queue', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const f = fixture('2026-12-07T08:59:53+08:00', { runModel: async work => { await gate; return work(); } });
    f.ingest('notice', '合成课程后天交报告');
    const [batch] = f.store.sealBatches({ force: true });
    await f.service.start(); await vi.advanceTimersByTimeAsync(5000);
    expect(f.store.batch(batch!.id)?.status).toBe('preparing');
    await vi.advanceTimersByTimeAsync(2000); release(); await vi.advanceTimersByTimeAsync(0);
    expect(f.getApiKey).not.toHaveBeenCalled(); expect(f.fetcher).not.toHaveBeenCalled();
    expect(f.store.batch(batch!.id)).toMatchObject({ status: 'pending', attempts: [] });
  });

  it('retries only the requested batch and force-seals fresh messages on Analyze Now during a peak', async () => {
    const f = fixture('2026-12-07T14:30:00+08:00');
    f.ingest('automatic', '普通合成课程通知');
    const [automatic] = f.store.sealBatches({ force: true });
    f.ingest('retry', '指定重试的合成通知');
    const [retry] = f.store.sealBatches({ force: true }); f.store.failBatch(retry!.id, 'synthetic failure');
    await f.service.start(); await vi.advanceTimersByTimeAsync(5000);
    expect(f.fetcher).not.toHaveBeenCalled();
    f.service.action({ action: 'retry', batchId: retry!.id }); await vi.advanceTimersByTimeAsync(0);
    expect(f.texts).toEqual(['指定重试的合成通知']);
    expect(f.store.batch(automatic!.id)?.status).toBe('pending');
    f.ingest('fresh', '刚收到的合成通知');
    f.service.action({ action: 'analyze' }); await vi.advanceTimersByTimeAsync(0);
    expect(f.texts.slice(1)).toEqual(['普通合成课程通知', '刚收到的合成通知']);
    expect(f.store.stats()).toMatchObject({ pendingMessages: 0, pendingBatches: 0 });
  });
});

const noon = '2026-12-07T12:30:00+08:00';
function seedBatch(f: ReturnType<typeof fixture>, id: string, status: 'pending' | 'failed' | 'uncertain' = 'failed') {
  f.ingest(id, '请于明天交合成材料 ' + id);
  const [batch] = f.store.sealBatches({ force: true });
  if (status !== 'pending') f.store.failBatch(batch!.id, 'synthetic', status === 'uncertain');
  return batch!.id;
}
it('filters inclusively across pages and pauses, drains and resumes only between paid batches', async () => {
  const f = fixture(noon);
  for (let i = 0; i < 7; i++) seedBatch(f, String(i));
  const unknown = seedBatch(f, 'u', 'uncertain');
  const filter = { accountId: '100', groupId: '200', status: 'failed' as const, from: noon, to: noon, limit: 2, offset: 1 };
  expect(f.store.listBatches(filter)).toMatchObject({ total: 7, items: [expect.anything(), expect.anything()] });
  expect(f.store.listBatchIds(filter)).toHaveLength(7);
  expect(f.store.listBatchIds({ ...filter, groupId: 'other' })).toEqual([]);
  f.service.action({ action: 'bulk-retry', groupId: '200', from: noon, to: noon });
  f.service.action({ action: 'bulk-pause' });
  await vi.advanceTimersByTimeAsync(0);
  expect(f.service.snapshot().bulkQueue).toMatchObject({ completed: 1, remaining: 6, paused: true });
  f.service.action({ action: 'bulk-resume' });
  f.service.beginDrain();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.fetcher).toHaveBeenCalledTimes(2);
  f.service.cancelDrain();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.service.snapshot().bulkQueue).toMatchObject({ completed: 7, remaining: 0, failed: 0 });
  expect(f.store.batch(unknown)?.status).toBe('uncertain');
});
it('skips unsafe retries, deduplicates IDs and cancels without interrupting the current request', async () => {
  const f = fixture(noon);
  const a = seedBatch(f, 'a'), b = seedBatch(f, 'b'), u = seedBatch(f, 'u', 'uncertain'), p = seedBatch(f, 'p', 'pending');
  f.service.action({ action: 'bulk-retry', batchIds: [u, p, a, a] });
  await vi.advanceTimersByTimeAsync(0);
  expect(f.service.snapshot().bulkQueue).toMatchObject({ completed: 1, skipped: 2 });
  f.service.action({ action: 'bulk-retry', batchIds: [a, u, b], includeUncertain: true });
  f.service.action({ action: 'bulk-cancel' });
  await vi.advanceTimersByTimeAsync(0);
  expect(f.store.batch(u)?.status).toBe('applied');
  expect(f.store.batch(b)?.status).toBe('failed');
  expect(f.fetcher).toHaveBeenCalledTimes(2);
  expect(f.service.snapshot().bulkQueue).toBeNull();
});
it('continues explicit reanalysis past deleted messages', async () => {
  const f = fixture(noon);
  const deleted = seedBatch(f, 'old');
  f.store.cleanup({ accountId: '100', groupId: '200' });
  const next = seedBatch(f, 'next');
  f.service.action({ action: 'bulk-reanalyze', batchIds: [deleted, next] });
  await vi.advanceTimersByTimeAsync(0);
  expect(f.service.snapshot().bulkQueue).toMatchObject({ completed: 1, failed: 1, remaining: 0 });
  expect(f.fetcher).toHaveBeenCalledOnce();
});
it('leaves skipped files untouched and analyzes exactly one on demand with an independent checkpoint', async () => {
  const f = fixture(noon);
  f.store.saveConfig({ ...f.store.config(), analysisScope: { defaultRule: { mode: 'text-only' } } });
  await f.service.start(); await vi.advanceTimersByTimeAsync(0);
  const [id] = f.store.ingest([{ accountId: '100', groupId: '200', messageId: 'a', sentAt: noon, text: '明天提交合成作业',
    attachments: ['first.pdf', 'second.pdf'].map(name => ({ kind: 'file' as const, name, locator: { data: { id: name } } })) }]).ids;
  f.service.action({ action: 'analyze' }); await vi.advanceTimersByTimeAsync(0);
  expect(f.downloader).not.toHaveBeenCalled();
  expect(f.texts).toEqual(['明天提交合成作业']);
  const [first, second] = f.store.attachments(id!);
  expect(first?.locator).toBeTruthy();
  const original = f.store.listBatches().items[0]!;
  f.fetcher.mockImplementationOnce(async (_url, init) => {
    const wire = JSON.parse(JSON.parse(String(init?.body)).messages[1].content[0].text);
    f.texts.push(wire.units[0].text);
    const candidate = { title: '提交合成文档', action: '提交合成文档', benefit: '', benefitKind: 'unknown', potentialBenefit: '',
      conditions: [], uncertainties: [], sourceIds: [wire.units[0].id], sourceQuote: wire.units[0].text, deadline: null,
      eventStart: null, eventEnd: null, location: '', temporalEvidence: [], relation: { kind: 'new', candidateId: null } };
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ candidates: [candidate] }) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
  });
  await f.service.action({ action: 'analyze-attachment', attachmentId: first!.id });
  expect(f.repository.snapshot().candidates).toHaveLength(1);
  expect(f.repository.snapshot().sources[0]?.captureRef?.attachmentId).toBe(first!.id);
  const body = String(f.fetcher.mock.calls[1]![1]?.body);
  expect(body).not.toContain('second.pdf');
  expect(body).toContain('明天提交合成作业');
  expect(f.downloader).toHaveBeenCalledOnce();
  expect(f.texts).toEqual(['明天提交合成作业', '合成文档正文']);
  expect(f.store.attachment(second!.id)?.status).toBe('pending');
  expect(f.store.batch(original.id)?.attempts).toHaveLength(1);
  f.store.replaceState(f.store.exportState().state);
  expect(f.store.listBatches().total).toBe(2);
});
it('does not send disabled text via context, recipient annotations or empty batches', async () => {
  const f = fixture(noon);
  f.store.saveConfig({ ...f.store.config(), analysisScope: { defaultRule: { mode: 'custom', text: false } } });
  f.ingest('a', 'excluded-private-text');
  f.service.action({ action: 'analyze' }); await vi.advanceTimersByTimeAsync(0);
  expect(f.store.listBatches().items[0]?.status).toBe('applied');
  expect(f.getApiKey).not.toHaveBeenCalled();
  const [id] = f.store.ingest([{ accountId: '100', groupId: '200', messageId: 'b', sentAt: noon, text: 'excluded-private-text',
    attachments: [{ kind: 'file', name: 'test.pdf' }] }]).ids;
  f.store.saveExtraction(f.store.attachments(id!)[0]!.id, { extractorVersion: 'test', chunks: [
    { ordinal: 0, location: '正文', text: '请交合成作业', imageDataUrl: null, error: null, status: 'ready' }] });
  f.service.action({ action: 'analyze' }); await vi.advanceTimersByTimeAsync(0);
  expect(f.texts).toEqual(['请交合成作业']);
  expect(String(f.fetcher.mock.calls[0]?.[1]?.body)).not.toContain('excluded-private-text');
});

it('rejects unavailable, foreign and unreadable attachments without paying', async () => {
  const f = fixture(noon);
  for (const [accountId, kind] of [['100', 'voice'], ['100', 'video'], ['200', 'file'], ['100', 'file']] as const) {
    f.store.saveConfig({ ...f.store.config(), accountId });
    const [id] = f.store.ingest([{ accountId, groupId: '200', messageId: kind, sentAt: noon, text: '本条不发送',
      attachments: [{ kind, name: 'synthetic.pdf' }] }]).ids;
    const attachmentId = f.store.attachments(id!)[0]!.id;
    f.store.saveConfig({ ...f.store.config(), accountId: '100' });
    await expect(f.service.action({ action: 'analyze-attachment', attachmentId })).rejects.toThrow();
  }
  expect(f.fetcher).not.toHaveBeenCalled();
  expect(f.store.listBatches({ accountId: '100' }).items).toMatchObject([{ status: 'failed', singleAttachment: true }]);
});
