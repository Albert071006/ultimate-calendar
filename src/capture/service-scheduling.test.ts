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

function fixture(time: string, options: { runModel?: ModelRequestRunner; offPeakOnly?: boolean } = {}) {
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
  const service = createCaptureService({ store, repository, getApiKey, fetch: fetcher, extract, downloader, runModel: options.runModel,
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
