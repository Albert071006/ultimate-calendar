import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from '../ai/deepseek';
import { locationProfile } from '../ai/prompts';
import { createRepository } from '../storage/repository';
import { ANALYSIS_VERSION, analyzeCapture, applyCaptureResult, hashInput, prepareAnalysis } from './analysis';
import type { CaptureExtraction } from './candidate-batch';
import { createCaptureStore, type CapturedMessageInput } from './store';

const notice = '合成课程作业请在2032年12月24日前完成。';
const imageQuote = '合成课程考核二维码，扫码提交';
const imageUrl = 'data:image/png;base64,c3ludGhldGlj';
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

function fixture(platform: 'qq' | 'wechat' = 'qq') {
  const repository = createRepository(':memory:', { automaticBackup: () => {} });
  const store = createCaptureStore(':memory:', { platform });
  cleanups.push(() => { store.close(); repository.close(); });
  const accountId = platform === 'wechat' ? 'wechat:synthetic-account' : 'synthetic-account';
  const groupId = 'synthetic-group';
  store.saveConfig({ ...store.config(), enabled: true, accountId, groupIds: [groupId], analysisReasoningEffort: 'none' });
  let ordinal = 0;
  function ingest(text: string, media: { kind: 'image' | 'file'; name: string }[] = []) {
    const at = `2032-12-20T12:00:${String(ordinal).padStart(2, '0')}+08:00`;
    const attachments: CapturedMessageInput['attachments'] = media.map(({ kind, name }) => ({ kind, name }));
    const id = store.ingest([{ accountId, groupId, messageId: `synthetic-${ordinal++}`, text, sentAt: at, importedAt: at, attachments }]).ids[0]!;
    const stored = store.attachments(id);
    for (const [index, attachment] of stored.entries()) {
      store.saveExtraction(attachment.id, { extractorVersion: 'synthetic', chunks: [{
        ordinal: 0, location: media[index]!.kind === 'image' ? '图片' : '第 1 页/页面图', text: '',
        imageDataUrl: imageUrl, status: 'ready', error: null,
      }] });
    }
    return { id, attachments: stored };
  }
  const claim = () => { store.sealBatches({ force: true }); return store.claimBatch()!; };
  return { repository, store, ingest, claim, getApiKey: async () => 'synthetic', canContinue: () => true };
}

const picture = { kind: 'image', name: '合成二维码.png' } as const;
function request(init?: RequestInit) {
  const body = JSON.parse(String(init?.body)) as { messages: ChatMessage[]; thinking?: { type: string } };
  const system = body.messages[0]!, user = body.messages[1]!;
  expect(system.role).toBe('system');
  expect(user.role).toBe('user');
  if (typeof user.content === 'string' || user.content[0]?.type !== 'text') throw Error('Missing capture evidence');
  const data = JSON.parse(user.content[0].text) as { units: { id: string; messageId: string; attachmentId: string | null; text: string; locator: string; hasImage?: boolean }[] };
  const images = user.content.slice(1).filter(part => part.type === 'image_url');
  return { ...data, system: system.content, thinking: body.thinking, images };
}
function response(candidates: CaptureExtraction['candidates'] = []) {
  return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ candidates }) }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }));
}
function task(sourceId: string): CaptureExtraction['candidates'][number] {
  return { title: '完成合成课程作业', action: '完成合成课程作业', benefit: '', benefitKind: 'unknown', potentialBenefit: '', conditions: [],
    uncertainties: [], sourceIds: [sourceId], sourceQuote: notice, deadline: { date: '2032-12-24', time: null },
    eventStart: null, eventEnd: null, location: '', temporalEvidence: [{ field: 'deadline', basis: 'explicit', quote: notice }],
    relation: { kind: 'new', candidateId: null } };
}

describe('inline group-chat image analysis', () => {
  it.each([
    { platform: 'qq', separate: false },
    { platform: 'wechat', separate: false },
    { platform: 'qq', separate: true },
  ] as const)('sends caption and image once and preserves both sources ($platform, separate message: $separate)', async ({ platform, separate }) => {
    const f = fixture(platform);
    const caption = f.ingest(notice, separate ? [] : [picture]);
    const photo = separate ? f.ingest('', [picture]) : caption;
    const batch = f.claim(), plan = prepareAnalysis(f.store, batch);
    const [textUnit, imageUnit] = plan.units;
    expect(plan.inlineImages).toBe(1);
    expect(imageUnit).toMatchObject({ inlineImage: 1, imageDataUrl: imageUrl });
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
      const sent = request(init);
      expect(sent.thinking).toEqual({ type: 'disabled' });
      expect(sent.system).toContain('“合成课程作业”和“合成课程考核二维码”');
      expect(sent.units).toMatchObject([
        { id: 'u1', messageId: 'm1', text: notice, attachmentId: null },
        { id: 'u2', messageId: separate ? 'm2' : 'm1', attachmentId: 'a1', hasImage: true },
      ]);
      expect(sent.images).toEqual([{ type: 'image_url', image_url: { url: imageUrl } }]);
      return response([{ ...task('u1'), action: '参照配图扫码提交合成课程作业', supportingSources: [{ sourceId: 'u2', quote: imageQuote }] }]);
    });
    await analyzeCapture({ ...f, batch, fetch });
    expect(fetch).toHaveBeenCalledOnce();
    const { candidates, sources } = f.repository.snapshot();
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({ deadline: { date: '2032-12-24', time: null }, action: '参照配图扫码提交合成课程作业',
      sourceQuote: notice, uncertainties: ['图片文字由 AI 转写，请对照原图核对'] });
    expect(candidates[0]!.sourceIds.map(id => sources.find(source => source.id === id))).toMatchObject([
      { text: expect.stringContaining(notice), captureRef: { messageId: caption.id, attachmentId: null, transcribed: false } },
      { text: imageQuote, captureRef: { messageId: photo.id, attachmentId: photo.attachments[0]!.id, transcribed: true } },
    ]);
    expect(f.store.batch(batch.id)).toMatchObject({ status: 'applied', result: { inlineImages: 1, completed: [{
      key: hashInput([textUnit!.id, imageUnit!.id]),
      value: { candidates: [{ sourceIds: [textUnit!.id], supportingSources: [{ sourceId: imageUnit!.id, quote: imageQuote }] }] },
    }] } });
  });

  it('analyzes an image even when the only text in the batch is an acknowledgement', async () => {
    const f = fixture();
    f.ingest('收到，谢谢！'); f.ingest('', [picture]);
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
      expect(request(init).units).toMatchObject([{ text: '收到，谢谢！' }, { hasImage: true }]);
      return response();
    });
    await analyzeCapture({ ...f, batch: f.claim(), fetch });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('prioritizes text and its own image over earlier standalone images in a large batch', async () => {
    const f = fixture();
    for (let i = 1; i <= 5; i++) f.ingest('', [{ ...picture, name: `合成群图${i}.png` }]);
    f.ingest(notice, [picture]);
    const calls: ReturnType<typeof request>[] = [];
    await analyzeCapture({ ...f, batch: f.claim(), fetch: async (_url, init) => {
      calls.push(request(init));
      return response();
    } });
    expect(calls.map(call => call.images.length)).toEqual([1, 4, 1]);
    expect(calls[0]!.units).toMatchObject([{ messageId: 'm1', text: notice }, { messageId: 'm1', hasImage: true }]);
    expect(calls.slice(1).flatMap(call => call.units.map(unit => unit.locator))).toEqual(
      [1, 2, 3, 4, 5].map(n => `合成群图${n}.png · 图片`));
  });

  it.each([1, 5])('keeps the caption with as many of its %i images as fit at the 30-unit boundary', async imageCount => {
    const f = fixture();
    for (let i = 0; i < 29; i++) f.ingest(`合成事项第${i + 1}条通知`);
    f.ingest(notice, Array.from({ length: imageCount }, () => picture));
    const calls: ReturnType<typeof request>[] = [];
    await analyzeCapture({ ...f, batch: f.claim(), fetch: async (_url, init) => {
      calls.push(request(init));
      return response();
    } });
    expect(calls.map(call => call.units.length)).toEqual(imageCount === 1 ? [29, 2] : [29, 5, 1]);
    expect(calls[1]!.units).toMatchObject([{ messageId: 'm1', text: notice },
      ...Array.from({ length: Math.min(imageCount, 4) }, () => ({ messageId: 'm1', hasImage: true }))]);
  });

  it('sends document page images after and separately from the caption and direct image', async () => {
    const f = fixture();
    const message = f.ingest(notice, [{ kind: 'file', name: '合成试卷.pdf' }, picture, { kind: 'file', name: '合成资料.docx' }]);
    const batch = f.claim(), plan = prepareAnalysis(f.store, batch);
    expect(plan.units.filter(unit => unit.inlineImage === 1).map(unit => unit.attachmentId)).toEqual([message.attachments[1]!.id]);
    const calls: ReturnType<typeof request>[] = [];
    await analyzeCapture({ ...f, batch, fetch: async (_url, init) => {
      calls.push(request(init));
      return response();
    } });
    expect(calls.map(call => call.images.length)).toEqual([1, 2]);
    expect(calls[0]!.units).toMatchObject([{ text: notice, attachmentId: null }, { locator: '合成二维码.png · 图片', hasImage: true }]);
    expect(calls[1]!.units).toMatchObject([
      { locator: '合成试卷.pdf · 第 1 页/页面图', hasImage: true },
      { locator: '合成资料.docx · 第 1 页/页面图', hasImage: true },
    ]);
  });

  it('replays both old notice-first group keys and their paid results without fetching again', async () => {
    const f = fixture();
    f.ingest(notice, [picture]);
    const batch = f.claim(), plan = prepareAnalysis(f.store, batch, { inlineImages: false });
    const [textUnit, imageUnit] = plan.units;
    const units = plan.units.map(({ text, imageDataUrl, ...unit }) => ({ ...unit, textHash: hashInput(text), imageHash: imageDataUrl ? hashInput(imageDataUrl) : null }));
    const settings = f.repository.snapshot().settings, profile = locationProfile(settings);
    const profileFingerprint = profile.campus || profile.locationContext || profile.personalContext ? { userProfile: profile } : {};
    const planFingerprint = hashInput({ version: ANALYSIS_VERSION, model: settings.model, ...profileFingerprint,
      attachmentDedupe: 1, documentGrouping: 1, passiveQuestionFilter: 1, noticeFirst: 1, attachmentContext: 1, sharedCards: 1,
      units, context: plan.context, warnings: plan.warnings });
    const textKey = hashInput([textUnit!.id]), imageKey = hashInput([imageUnit!.id]);
    const original = { key: textKey, value: { candidates: [task(textUnit!.id)] } };
    const stageId = 'qq-stage:' + hashInput([batch.operationId, textKey, 0]);
    const photoTask: CaptureExtraction['candidates'][number] = {
      ...task(imageUnit!.id), sourceQuote: imageQuote, action: '扫描配图二维码提交合成课程作业', deadline: null,
      temporalEvidence: [], relation: { kind: 'supplement', candidateId: stageId },
    };
    const pendingResponse = { key: imageKey, value: { candidates: [photoTask] }, candidateIds: [stageId] };
    f.store.startAttempt(batch.id, 'synthetic-paid-text'); f.store.checkpointResult(batch.id, { ...plan, units, planFingerprint, completed: [original], final: false });
    f.store.startAttempt(batch.id, 'synthetic-paid-image'); f.store.savePendingResponse(batch.id,
      { ...plan, units, planFingerprint, completed: [original], final: false, pendingResponse });
    expect(f.store.recoverInterrupted()).toMatchObject({ pending: 1, uncertain: 0 });
    const fetch = vi.fn<typeof globalThis.fetch>(), getApiKey = vi.fn(async () => null);
    await analyzeCapture({ ...f, batch: f.store.claimBatch()!, fetch, getApiKey });
    expect(fetch).not.toHaveBeenCalled();
    expect(getApiKey).not.toHaveBeenCalled();
    const applied = f.store.batch(batch.id)!;
    expect(applied.attempts.map(attempt => attempt.status)).toEqual(['succeeded', 'succeeded']);
    expect(applied.status).toBe('applied');
    expect(applied.result).toMatchObject({ units, planFingerprint, final: true, completed: [original, { key: imageKey }] });
    expect(applied.result).not.toHaveProperty('inlineImages');
    expect(applied.result).not.toHaveProperty('pendingResponse');
    const snapshot = f.repository.snapshot();
    expect(snapshot.candidates).toHaveLength(1);
    expect(snapshot.candidates[0]!.sourceIds).toHaveLength(2);
    applyCaptureResult(f.store, f.repository, applied);
    expect(f.repository.snapshot().candidates).toEqual(snapshot.candidates);
    expect(f.repository.snapshot().sources).toEqual(snapshot.sources);
  });
});
