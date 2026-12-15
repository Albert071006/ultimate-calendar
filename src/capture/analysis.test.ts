import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRepository, type Repository } from '../storage/repository';
import { createCaptureStore, type CapturedMessageInput, type CaptureStore } from './store';
import { ANALYSIS_VERSION, analyzeCapture, applyCaptureResult, batchMessages, hashInput, prepareAnalysis } from './analysis';
import type { ExtractedCandidate } from '../ai/schemas';
import { locationProfile } from '../ai/prompts';
import { createLocalEvidenceResolver } from '../electron/local-evidence';
import { CLEARED_CAPTURE_TEXT } from '../shared/capture-evidence';

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });
function setup(text = '明天18点提交报告', input: Partial<CapturedMessageInput> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'calendar-capture-ai-')); const path = join(dir, 'planner.sqlite');
  const repository = createRepository(path); const store = createCaptureStore(path);
  cleanups.push(() => { store.close(); repository.close(); rmSync(dir, { recursive: true, force: true }); });
  store.saveConfig({ ...store.config(), enabled: true, accountId: '100', groupIds: ['200'] });
  const message = store.ingest([{ accountId: '100', groupId: '200', messageId: '1', sentAt: '2026-10-23T12:00:00+08:00', text, ...input }]).ids[0]!;
  const batch = () => { store.sealBatches({ force: true }); return store.claimBatch()!; };
  return { store, repository, message, batch };
}
function candidate(sourceId: string): ExtractedCandidate {
  return { title: '提交报告', action: '提交报告', benefit: '', benefitKind: 'unknown', potentialBenefit: '', conditions: [], uncertainties: [], sourceIds: [sourceId], sourceQuote: '明天18点提交报告', deadline: { date: '2026-10-24', time: '18:00' }, eventStart: null, eventEnd: null, location: '', temporalEvidence: [{ field: 'deadline', basis: 'relative', quote: '明天18点提交报告' }], relation: { kind: 'new', candidateId: null } };
}
function response(value: unknown) { return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(value) }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })); }
const options = (store: CaptureStore, repository: Repository) => ({ store, repository, getApiKey: async () => 'synthetic', canContinue: () => true });
describe('capture analysis and durable candidate application', () => {
  it.each([[undefined, undefined], ['low', 'low'], ['high', 'high'], ['max', 'max']] as const)('uses the capture effort %s independently of global AI settings', async (effort, expected) => {
    const { store, repository, batch } = setup();
    repository.saveSettings({ model: 'deepseek-v4-pro', reasoningEffort: 'high' });
    if (effort) store.saveConfig({ ...store.config(), analysisReasoningEffort: effort });
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      expect(body.thinking).toEqual({ type: expected ? 'enabled' : 'disabled' });
      expect(body.reasoning_effort).toBe(expected);
      return response({ candidates: [] });
    });
    await analyzeCapture({ ...options(store, repository), batch: batch(), fetch: fetcher });
    expect(fetcher).toHaveBeenCalledOnce();
    expect(repository.snapshot().settings.reasoningEffort).toBe('high');
  });

  it('commits a pure acknowledgement and emoji slice locally without a key, model queue or API usage', async () => {
    const text = '收到，谢谢！👍', { store, repository, batch, message } = setup(text);
    store.ingest([{ accountId: '100', groupId: '200', messageId: 'emoji', sentAt: '2026-10-23T12:01:00+08:00', text: '[动画表情] 🤣', segments: [{ type: 'face', data: {} }] }]);
    const saved = batch(), getApiKey = vi.fn(async () => 'synthetic'), fetcher = vi.fn(async () => response({ candidates: [] }));
    await analyzeCapture({ ...options(store, repository), batch: saved, getApiKey, fetch: fetcher });
    expect(getApiKey).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
    expect(repository.snapshot()).toMatchObject({ candidates: [], tokenUsage: [] });
    expect(store.batch(saved.id)).toMatchObject({ status: 'applied', attempts: [], result: { final: true, completed: [{ value: { candidates: [] } }] } });
    expect(store.message(message)?.text).toBe(text);
  });

  it.each<{ text: string; input?: Partial<CapturedMessageInput> }>([
    { text: '9:00' }, { text: '交作业' }, { text: '楼下集合' }, { text: '1/1' },
    { text: '收到', input: { attachments: [{ kind: 'file', name: '合成通知.txt' }] } },
    { text: '收到', input: { segments: [{ type: 'at', data: { qq: 'all' } }] } },
    { text: '收到', input: { segments: [{ type: 'json', data: { data: 'synthetic-card' } }] } },
  ])('sends notices and original evidence even when the text is short: $text', async ({ text, input }) => {
    const { store, repository, batch } = setup(text, input);
    const fetcher = vi.fn(async () => response({ candidates: [] }));
    await analyzeCapture({ ...options(store, repository), batch: batch(), fetch: fetcher });
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it('persists a bounded detail request and resumes it within the next paid-request budget', async () => {
    const { store, repository, batch, message } = setup(); const saved = batch(); let calls = 0;
    await analyzeCapture({ ...options(store, repository), batch: saved, requestBudget: 1, fetch: async () => {
      calls++; return response({ needsDetails: { context: ['m1'], candidates: [] } });
    } });
    expect(calls).toBe(1); expect(store.batch(saved.id)?.status).toBe('pending');
    expect(store.batch(saved.id)?.result).toMatchObject({ completed: [], detailRequests: [{ context: [message], candidates: [] }] });
    store.saveConfig({ ...store.config(), analysisReasoningEffort: 'high' });
    await analyzeCapture({ ...options(store, repository), batch: store.claimBatch()!, requestBudget: 1, fetch: async (_url, request) => {
      calls++; const input = JSON.parse(JSON.parse(String(request?.body)).messages[1].content[0].text);
      expect(input.detailsExpanded).toBe(true);
      return response({ candidates: [candidate(input.units[0].id)] });
    } });
    expect(calls).toBe(2); expect(repository.snapshot().candidates).toHaveLength(1);
    expect(repository.snapshot().sources[0]?.captureRef?.messageId).toBe(message);
    expect(repository.snapshot().tokenUsage).toHaveLength(2);
    expect(store.batch(saved.id)?.status).toBe('applied');
    const card = repository.snapshot().candidates[0]!, source = repository.snapshot().sources[0]!;
    const evidenceReceipt = repository.read().operations.find(row => row.id.startsWith('qq-evidence:'))!;
    expect(JSON.stringify(evidenceReceipt.result)).toContain('明天18点提交报告');
    repository.writeInternal({ operationId: 'synthetic-edit', changes: [{ entity: 'candidate', id: card.id,
      expectedVersion: card.version, values: { title: '用户修改的报告标题' } }] });
    expect(store.cleanup({ accountId: '100', groupId: '200' }).messages).toBe(1);
    const cleaned = repository.read().operations.find(row => row.id === evidenceReceipt.id)!;
    expect(cleaned.fingerprint).toBe(evidenceReceipt.fingerprint);
    expect(cleaned.result).toMatchObject({ entities: [{ id: source.id, text: CLEARED_CAPTURE_TEXT }] });
    expect(JSON.stringify(repository.read())).not.toContain('明天18点提交报告');
    expect(store.batch(saved.id)?.result).toEqual({ cleaned: true });
    expect(repository.snapshot().candidates[0]).toMatchObject({ id: card.id, title: '用户修改的报告标题', action: card.action,
      deadline: card.deadline, sourceQuote: '', temporalEvidence: [], sourceIds: [source.id] });
    expect(createLocalEvidenceResolver(repository)({ sourceId: source.id }).sources[0]).toMatchObject({
      text: CLEARED_CAPTURE_TEXT, captureRef: { messageId: message, cleared: true },
    });
  });

  it('retains a second detail request for review instead of looping or paying a third time', async () => {
    const { store, repository, batch } = setup(); const saved = batch(); let calls = 0;
    await expect(analyzeCapture({ ...options(store, repository), batch: saved, fetch: async () => {
      calls++; return response({ needsDetails: { context: ['m1'], candidates: [] } });
    } })).rejects.toMatchObject({ code: 'AI_RESPONSE' });
    expect(calls).toBe(2); expect(repository.snapshot().candidates).toHaveLength(0);
    expect(store.batch(saved.id)?.result).toHaveProperty('pendingResponse');
    await expect(analyzeCapture({ ...options(store, repository), batch: store.batch(saved.id)!, fetch: async () => {
      calls++; return response({ candidates: [] });
    } })).rejects.toMatchObject({ code: 'AI_RESPONSE' });
    expect(calls).toBe(2);
  });

  it('saves an unknown detail reference for review without a repeated request', async () => {
    const { store, repository, batch } = setup(); const saved = batch(); let calls = 0;
    await expect(analyzeCapture({ ...options(store, repository), batch: saved, fetch: async () => {
      calls++; return response({ needsDetails: { context: ['m999'], candidates: [] } });
    } })).rejects.toMatchObject({ code: 'AI_RESPONSE' });
    expect(store.batch(saved.id)?.result).toMatchObject({ pendingResponse: { value: { needsDetails: { context: ['invalid-wire-id:m999'] } } } });
    await expect(analyzeCapture({ ...options(store, repository), batch: store.batch(saved.id)!, fetch: async () => {
      calls++; return response({ candidates: [] });
    } })).rejects.toMatchObject({ code: 'AI_RESPONSE' });
    expect(calls).toBe(1);
  });
  it('does not pay for detail expansion when the referenced original has changed', async () => {
    const { store, repository, batch, message } = setup(); const saved = batch(); let calls = 0;
    await analyzeCapture({ ...options(store, repository), batch: saved, requestBudget: 1, fetch: async () => {
      calls++; return response({ needsDetails: { context: ['m1'], candidates: [] } });
    } });
    store.markMessageChanged(message);
    await expect(analyzeCapture({ ...options(store, repository), batch: store.claimBatch()!, fetch: async () => {
      calls++; return response({ candidates: [] });
    } })).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(calls).toBe(1); expect(repository.snapshot().candidates).toEqual([]);
  });
  it('keeps all system instructions stable across batches while retaining current source IDs and evidence in user data', () => {
    const { store, batch } = setup();
    const plan = prepareAnalysis(store, batch());
    const first = batchMessages(plan.units, plan.context, [], [], { campus: '合成北校区' });
    const units = [
      { ...plan.units[0]!, id: 'second-batch-text', messageId: 'second-message', sentAt: '2026-10-25T12:00:00+08:00', text: '后天18点提交另一份报告' },
      { ...plan.units[0]!, id: 'second-batch-image', messageId: 'image-message', text: '', imageDataUrl: 'data:image/png;base64,c3ludGhldGlj' },
    ];
    const context = [{ id: 'context-only-source', sentAt: units[0]!.sentAt, text: '合成前文，仅作背景' }];
    const second = batchMessages(units, context, [], [{ kind: 'attachment-incomplete', messageId: units[1]!.messageId, attachmentId: 'synthetic-file' }], { campus: '合成南校区' });
    expect(second[0]).toEqual(first[0]);
    expect(second[0]!.content).toContain('当前允许来源只取 allowedSourceIds');
    expect(second[0]!.content).not.toContain(plan.units[0]!.id);
    expect(second[0]!.content).not.toContain(units[0]!.id);
    const content = second[1]!.content;
    if (typeof content === 'string' || content[0]?.type !== 'text') throw Error('Expected capture evidence parts');
    expect(JSON.parse(content[0].text)).toMatchObject({
      allowedSourceIds: ['second-batch-text', 'second-batch-image'],
      units: [{ id: units[0]!.id, sentAt: units[0]!.sentAt, text: units[0]!.text, hasImage: false, warnings: [] },
        { id: units[1]!.id, hasImage: true, warnings: ['该来源的附件未完整读取，请在本机核对'] }],
      context: [{ ...context[0], contextOnly: true }],
      userProfile: { campus: '合成南校区' },
    });
    expect(content.at(-1)).toEqual({ type: 'image_url', image_url: { url: units[1]!.imageDataUrl } });
  });
  it('refreshes the cloud model before preparing an unpaid batch and uses the latest effort after key sync',async()=>{
    const {store,repository,batch}=setup();let refreshed=0,calls=0;
    store.saveConfig({ ...store.config(), analysisReasoningEffort: 'inherit' });
    await analyzeCapture({...options(store,repository),batch:batch(),refreshModelSettings:async()=>{refreshed++;repository.saveSettings({...repository.snapshot().settings,model:'deepseek-v4-pro',reasoningEffort:'low'});},getApiKey:async()=>{repository.saveSettings({...repository.snapshot().settings,reasoningEffort:'high'});return 'synthetic';},fetch:async(_url,init)=>{
      calls++;expect(JSON.parse(String(init?.body))).toMatchObject({model:'deepseek-v4-pro',thinking:{type:'enabled'},reasoning_effort:'high',max_tokens:32768});return response({candidates:[]});
    }});expect(refreshed).toBe(1);expect(calls).toBe(1);
  });
  it('keeps ordinary, self and all notifications but excludes another recipient within the same batch', async () => {
    const { store, repository, batch, message: ordinary } = setup();
    ['999', '100', 'all'].map((qq, index) => store.ingest([{
      accountId: '100', groupId: '200', messageId: `recipient-${index}`, senderId: '300',
      sentAt: '2026-10-23T12:00:00+08:00', text: `@群成员 明天18点提交报告 ${index}`,
      segments: [{ type: 'at', data: { qq } }, { type: 'text', data: { text: ` 明天18点提交报告 ${index}` } }],
    }]).ids[0]!);
    const saved = batch(); const normalUnit = prepareAnalysis(store, saved).units.find(unit => unit.messageId === ordinary)!;
    let calls = 0;
    await analyzeCapture({ ...options(store, repository), batch: saved, fetch: async (_url, request) => {
      calls++;
      const messages = JSON.parse(String(request?.body)).messages;
      expect(messages.find((message: { role: string }) => message.role === 'system').content).toContain('不复制网址（URL）、本机路径、附件文件名或 QQ 账号/群号');
      expect(messages.find((message: { role: string }) => message.role === 'system').content).toContain('sourceQuote、supportingSources[].quote、temporalEvidence[].quote 必须保留对应来源的连续原文');
      const input = JSON.parse(messages.find((message: { role: string }) => message.role === 'user').content[0].text);
      expect(input.units.map((unit: { messageId: string }) => unit.messageId)).toEqual(['m1', 'm2', 'm3']);
      expect(input.units.map((unit: { recipient: { audience: string } }) => unit.recipient.audience)).toEqual(['unspecified', 'self', 'all']);
      expect(input.context.find((item: { id: string }) => item.id === 'm4')).toMatchObject({ recipient: { audience: 'others', sender: 'other' } });
      expect(input.units[1].recipient.addressedText).toContain('@我');
      return response({ candidates: [candidate(normalUnit.id)] });
    } });
    expect(calls).toBe(1);
    expect(repository.snapshot().candidates).toHaveLength(1);
    expect(repository.snapshot().sources[0]?.captureRef?.messageId).toBe(ordinary);
  });
  it('finishes an other-recipient-only batch without asking for a key or paying for analysis', async () => {
    const { store, repository, batch } = setup('');
    store.ingest([{ accountId: '100', groupId: '200', messageId: 'only-other', senderId: '300', sentAt: '2026-10-23T12:00:00+08:00', text: '@群成员 明天18点提交报告', segments: [{ type: 'at', data: { qq: '999' } }] }]);
    const saved = batch(); let keys = 0, calls = 0;
    await analyzeCapture({ ...options(store, repository), batch: saved, getApiKey: async () => { keys++; return null; }, fetch: async () => { calls++; return response({ candidates: [] }); } });
    expect(keys).toBe(0); expect(calls).toBe(0);
    expect(store.batch(saved.id)?.status).toBe('applied');
    expect(store.batch(saved.id)?.attempts).toEqual([]);
    expect(repository.snapshot()).toMatchObject({ candidates: [], sources: [], tokenUsage: [] });
  });
  it('rejects a model candidate sourced from an excluded message even when another message in the batch targets the user', async () => {
    const { store, repository, batch } = setup();
    const other = store.ingest([{ accountId: '100', groupId: '200', messageId: 'excluded', sentAt: '2026-10-23T12:00:00+08:00', text: '@群成员 明天18点提交报告', segments: [{ type: 'at', data: { qq: '999' } }] }]).ids[0]!;
    store.ingest([{ accountId: '100', groupId: '200', messageId: 'included', sentAt: '2026-10-23T12:00:00+08:00', text: '@群成员 明天18点提交报告', segments: [{ type: 'at', data: { qq: '100' } }] }]);
    const saved = batch(), excludedUnit = prepareAnalysis(store, saved).units.find(unit => unit.messageId === other)!;
    await expect(analyzeCapture({ ...options(store, repository), batch: saved, fetch: async () => response({ candidates: [candidate(excludedUnit.id)] }) })).rejects.toMatchObject({ code: 'AI_RESPONSE' });
    expect(repository.snapshot().candidates).toEqual([]);
  });
  it('reuses a legacy mixed-recipient paid checkpoint without regrouping or charging again and suppresses its other-recipient result', async () => {
    const { store, repository, batch, message: ordinary } = setup();
    const oldWarning = '合成旧文件.pdf：附件未完整解析，请手动查看';
    const other = store.ingest([{ accountId: '100', groupId: '200', messageId: 'legacy-other', sentAt: '2026-10-23T12:00:00+08:00', text: '@群成员 明天18点提交报告',
      segments: [{ type: 'at', data: { qq: '999' } }], attachments: [{ kind: 'file', name: '合成旧文件.pdf', locator: {} }] }]).ids[0]!;
    const saved = batch(), prepared = prepareAnalysis(store, saved, { deduplicateAttachments: false, documentGrouping: false, passiveQuestionFilter: false, noticeFirst: false, attachmentContext: false, sharedCards: false });
    const units = prepared.units.map(({ text, imageDataUrl, ...unit }) => ({ ...unit, textHash: hashInput(text), imageHash: imageDataUrl ? hashInput(imageDataUrl) : null }));
    const profile = locationProfile(repository.snapshot().settings);
    const profileFingerprint = profile.campus || profile.locationContext ? { userProfile: profile } : {};
    const originalGroupKey = hashInput(prepared.units.map(unit => unit.id));
    const oldResult = {
      ...prepared, units, warnings: [oldWarning],
      planFingerprint: hashInput({ version: ANALYSIS_VERSION, model: repository.snapshot().settings.model, ...profileFingerprint, units, context: prepared.context, warnings: [oldWarning] }),
      completed: [{ key: originalGroupKey, value: { candidates: prepared.units.map(unit => ({ ...candidate(unit.id), uncertainties: [oldWarning] })) } }], final: false,
    };
    store.startAttempt(saved.id, 'legacy-paid-request'); store.checkpointResult(saved.id, oldResult);
    let calls = 0;
    await analyzeCapture({ ...options(store, repository), batch: store.batch(saved.id)!, refreshModelSettings:async()=>{throw Error('Paid checkpoint must not depend on cloud refresh');}, fetch: async () => { calls++; return response({ candidates: [] }); } });
    expect(calls).toBe(0); expect(store.batch(saved.id)?.attempts).toHaveLength(1);
    const snapshot = repository.snapshot();
    expect(snapshot.candidates).toHaveLength(1);
    expect(snapshot.sources.map(source => source.captureRef?.messageId)).toEqual([ordinary]);
    expect(snapshot.candidates[0]!.uncertainties).not.toContain(oldWarning);
    expect(snapshot.sources.some(source => source.captureRef?.messageId === other)).toBe(false);
    applyCaptureResult(store, repository, store.batch(saved.id)!);
    expect(repository.snapshot().candidates).toHaveLength(1);
  });
  it('provides sender identity so another member\'s first-person promise is not treated as the user\'s task', async () => {
    const { store, repository, batch } = setup('');
    store.ingest([{ accountId: '100', groupId: '200', messageId: 'someone-volunteers', senderId: '300', sentAt: '2026-10-23T12:00:00+08:00', text: '我来负责收集表格', segments: [{ type: 'text', data: { text: '我来负责收集表格' } }] }]);
    await analyzeCapture({ ...options(store, repository), batch: batch(), fetch: async (_url, request) => {
      const messages = JSON.parse(String(request?.body)).messages;
      const input = JSON.parse(messages.find((message: { role: string }) => message.role === 'user').content[0].text);
      expect(input.units[0]).toMatchObject({ text: '我来负责收集表格', recipient: { sender: 'other', audience: 'unspecified' } });
      const system = messages.find((message: { role: string }) => message.role === 'system').content;
      expect(system).toContain('发送者的自述，不是用户的承诺');
      expect(system).toContain('普通没有@的公开通知照常提取');
      expect(system).toContain('不能仅凭“负责人”“部长”等角色称谓假定用户担任该角色');
      return response({ candidates: [] });
    } });
    expect(repository.snapshot().candidates).toEqual([]);
  });
  it('includes campus background in QQ analysis and refuses to mix changed context into paid checkpoints', async () => {
    const { store, repository, batch } = setup('a'.repeat(100_000));
    repository.saveSettings({ campus: '示例大学北校区', locationContext: '校内地点保留原名' });
    const saved = batch(); let calls = 0;
    await expect(analyzeCapture({ ...options(store, repository), batch: saved, fetch: async (_url, request) => {
      calls++;
      const sent = JSON.parse(String(request?.body));
      const user = sent.messages.find((message: { role: string }) => message.role === 'user');
      expect(JSON.parse(user.content[0].text).userProfile).toEqual({ campus: '示例大学北校区', locationContext: '校内地点保留原名' });
      if (calls === 2) throw Error('network');
      return response({ candidates: [] });
    } })).rejects.toMatchObject({ code: 'NETWORK' });
    store.recoverInterrupted(); store.retryBatch(saved.id);
    repository.saveSettings({ campus: '另一校区' });
    await expect(analyzeCapture({ ...options(store, repository), batch: store.claimBatch()!, fetch: async () => { calls++; return response({ candidates: [] }); } })).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(calls).toBe(2); expect(repository.snapshot().tokenUsage).toHaveLength(1);
  });
  it('passes personal-only context to capture and protects paid fragments when the role changes', async () => {
    const { store, repository, batch } = setup('a'.repeat(100_000));
    repository.saveSettings({ personalContext: '姓名：合成同学；学号：SYN-001；职务：示例协会资料组组长' });
    const saved = batch(); let calls = 0;
    await expect(analyzeCapture({ ...options(store, repository), batch: saved, fetch: async (_url, request) => {
      calls++;
      const messages = JSON.parse(String(request?.body)).messages;
      expect(JSON.parse(messages[1].content[0].text).userProfile).toEqual({ campus: '', locationContext: '', personalContext: repository.snapshot().settings.personalContext });
      expect(messages[0].content).not.toContain('SYN-001');
      expect(messages[0].content).toContain('匹配时提取该角色需要执行的职责');
      expect(messages[0].content).toContain('不是完整身份清单');
      expect(messages[0].content).toContain('同名但学号或班级矛盾');
      if (calls === 2) throw Error('network');
      return response({ candidates: [] });
    } })).rejects.toMatchObject({ code: 'NETWORK' });
    store.recoverInterrupted(); store.retryBatch(saved.id);
    repository.saveSettings({ personalContext: '仅负责示例协会摄影，不负责资料收集' });
    await expect(analyzeCapture({ ...options(store, repository), batch: store.claimBatch()!, fetch: async () => { calls++; return response({ candidates: [] }); } })).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(calls).toBe(2); expect(repository.snapshot().tokenUsage).toHaveLength(1);
  });
  it('does not send a paid request if key refresh changed personal background after planning', async () => {
    const { store, repository, batch } = setup(); let calls = 0;
    await expect(analyzeCapture({ ...options(store, repository), batch: batch(), getApiKey: async () => {
      repository.saveSettings({ personalContext: '合成协会资料组组长' }); return 'synthetic';
    }, fetch: async () => { calls++; return response({ candidates: [] }); } })).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(calls).toBe(0); expect(repository.snapshot().tokenUsage).toHaveLength(0);
  });
  it('keeps each message timestamp and creates only pending candidates; replay never pays or duplicates', async () => {
    const { store, repository, batch } = setup(); const saved = batch(); const unit = prepareAnalysis(store, saved).units[0]!;
    let calls = 0;
    await analyzeCapture({ ...options(store, repository), batch: saved, fetch: async () => { calls++; return response({ candidates: [candidate(unit.id)] }); } });
    expect(calls).toBe(1); expect(store.batch(saved.id)?.status).toBe('applied');
    let snapshot = repository.snapshot(); expect(snapshot.tasks).toEqual([]); expect(snapshot.candidates[0]).toMatchObject({ status: 'pending', deadline: { date: '2026-10-24', time: '18:00' } });
    expect(snapshot.sources[0]?.captureRef?.messageId).toBe(unit.messageId);
    applyCaptureResult(store, repository, store.batch(saved.id)!); snapshot = repository.snapshot(); expect(snapshot.candidates).toHaveLength(1); expect(snapshot.sources).toHaveLength(1);
  });
  it.each(['primary', 'supporting'] as const)('rejects invented or cross-part %s source IDs before creating any candidates', async kind => {
    const { store, repository, batch } = setup(); const saved = batch();
    const unit = prepareAnalysis(store, saved).units[0]!;
    const result = kind === 'primary' ? candidate('unselected-source') : {
      ...candidate(unit.id), supportingSources: [{ sourceId: 'unselected-source', quote: '明天18点提交报告' }],
    };
    await expect(analyzeCapture({ ...options(store, repository), batch: saved, fetch: async () => response({ candidates: [result] }) })).rejects.toMatchObject({ code: 'AI_RESPONSE' });
    expect(repository.snapshot()).toMatchObject({ candidates: [], sources: [] });
    expect(store.batch(saved.id)?.status).toBe('requesting');
  });
  it('does not automatically retry a paid request whose network outcome is unknown', async () => {
    const { store, repository, batch } = setup(); let calls = 0; const saved = batch();
    await expect(analyzeCapture({ ...options(store, repository), batch: saved, fetch: async () => { calls++; throw Error('network'); } })).rejects.toMatchObject({ code: 'NETWORK' });
    expect(calls).toBe(1); store.recoverInterrupted(); expect(store.batch(saved.id)?.status).toBe('uncertain'); expect(store.claimBatch()).toBeNull();
  });
  it('resumes later document fragments without reissuing already checkpointed paid requests', async () => {
    const { store, repository, batch } = setup('a'.repeat(100_000)); const saved = batch(); let calls = 0;
    await expect(analyzeCapture({ ...options(store, repository), batch: saved, fetch: async () => { calls++; if (calls === 2) throw Error('network'); return response({ candidates: [] }); } })).rejects.toMatchObject({ code: 'NETWORK' });
    expect(calls).toBe(2); store.recoverInterrupted(); store.retryBatch(saved.id);
    await analyzeCapture({ ...options(store, repository), batch: store.claimBatch()!, fetch: async () => { calls++; return response({ candidates: [] }); } });
    expect(calls).toBe(4); expect(store.batch(saved.id)?.status).toBe('applied'); expect(repository.snapshot().tokenUsage).toHaveLength(3);
  });
  it('preserves original referenced-message time, and unknown reference time stays unknown', () => {
    const { store, batch } = setup();
    const ids = store.ingest([{ accountId: '100', groupId: '200', messageId: '2', sentAt: '2026-10-23T12:00:00+08:00', text: '引用', attachments: [{ kind: 'other', name: '引用消息' }] }]).ids;
    const a = store.attachments(ids[0]!)[0]!;
    store.saveExtraction(a.id, { extractorVersion: 'test', chunks: [{ ordinal: 0, location: '引用', text: '明天交', status: 'ready', error: null, imageDataUrl: null, sentAt: '2026-10-20T08:00:00+08:00' }, { ordinal: 1, location: '未知引用', text: '明天去', status: 'ready', error: null, imageDataUrl: null }] });
    const units = prepareAnalysis(store, batch()).units;
    expect(units.find(u => u.text === '明天交')?.sentAt).toBe('2026-10-20T08:00:00+08:00'); expect(units.find(u => u.text === '明天去')?.sentAt).toBe('');
  });
  it('keeps image data out of durable checkpoints and splits requests below the encoded-image cap', async () => {
    const { store, repository, batch } = setup('');
    const ids = store.ingest([{ accountId: '100', groupId: '200', messageId: 'pictures', sentAt: '2026-10-23T12:00:00+08:00', attachments: [{ kind: 'image', name: '合成扫描页.png' }] }]).ids;
    const attachment = store.attachments(ids[0]!)[0]!;
    const image = 'data:image/png;base64,' + 'A'.repeat(13 * 1024 * 1024);
    store.saveExtraction(attachment.id, { extractorVersion: 'synthetic', chunks: [0, 1].map(ordinal => ({ ordinal, location: `第 ${ordinal + 1} 页`, text: '', imageDataUrl: image, status: 'ready', error: null })) });
    const saved = batch(); let calls = 0;
    await analyzeCapture({ ...options(store, repository), batch: saved, fetch: async (_url, request) => {
      calls++; expect(String(request?.body).length).toBeLessThan(24 * 1024 * 1024 + 100_000);
      const persisted = JSON.stringify(store.batch(saved.id)?.result); expect(persisted.length).toBeLessThan(10_000); expect(persisted).not.toContain('base64');
      return response({ candidates: [] });
    } });
    expect(calls).toBe(2); expect(JSON.stringify(store.batch(saved.id)?.result).length).toBeLessThan(10_000);
  });
  it('rechecks a pause after async credential recovery before starting a paid request', async () => {
    const { store, repository, batch } = setup(); let allowed = true, calls = 0;
    const saved = batch();
    await expect(analyzeCapture({ ...options(store, repository), batch: saved, canContinue: () => allowed, getApiKey: async () => { allowed = false; return 'synthetic'; }, fetch: async () => { calls++; return response({ candidates: [] }); } })).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(calls).toBe(0); expect(store.batch(saved.id)?.attempts).toEqual([]);
  });
  it('does not mark queued work requesting until its global model turn is available', async () => {
    const { store, repository, batch } = setup(); const saved = batch(); let allowed = true, calls = 0;
    await expect(analyzeCapture({ ...options(store, repository), batch: saved, canContinue: () => allowed, runModel: async work => {
      expect(store.batch(saved.id)?.status).toBe('preparing'); expect(store.batch(saved.id)?.attempts).toEqual([]); allowed = false; return work();
    }, fetch: async () => { calls++; return response({ candidates: [] }); } })).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(calls).toBe(0);
  });
  it('stops before charging a known text-only model for image input', async () => {
    const { store, repository, batch } = setup();
    const ids = store.ingest([{ accountId: '100', groupId: '200', messageId: 'image', sentAt: '2026-10-23T12:00:00+08:00', attachments: [{ kind: 'image', name: '合成.png' }] }]).ids;
    store.saveExtraction(store.attachments(ids[0]!)[0]!.id, { extractorVersion: 'synthetic', chunks: [{ ordinal: 0, location: '图片', text: '', imageDataUrl: 'data:image/png;base64,AAAA', status: 'ready', error: null }] });
    const saved = batch(); let calls = 0;
    await expect(analyzeCapture({ ...options(store, repository), batch: saved, getModelInputModalities: () => ['text'], fetch: async () => { calls++; return response({ candidates: [] }); } })).rejects.toMatchObject({ code: 'VALIDATION' });
    expect(calls).toBe(0); expect(store.batch(saved.id)?.result).toBeNull();
  });
  it('reports an oversized batch before any paid request instead of dropping document text', async () => {
    const { store, repository, batch } = setup('a'.repeat(210_000)); const saved = batch(); let calls = 0;
    await expect(analyzeCapture({ ...options(store, repository), batch: saved, fetch: async () => { calls++; return response({ candidates: [] }); } })).rejects.toMatchObject({ code: 'VALIDATION' });
    expect(calls).toBe(0); expect(store.batch(saved.id)?.result).toBeNull();
  });
  it('does not use an old model if the selected model changes while queued', async () => {
    const { store, repository, batch } = setup(); const saved = batch(); let calls = 0;
    await expect(analyzeCapture({ ...options(store, repository), batch: saved, runModel: async work => { repository.saveSettings({ ...repository.snapshot().settings, model: 'changed-model' }); return work(); }, fetch: async () => { calls++; return response({ candidates: [] }); } })).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(calls).toBe(0); expect(store.batch(saved.id)?.attempts).toEqual([]);
  });
});

it('saves ChatGPT capture usage and the paid checkpoint without fetching a cloud key', async () => {
  const { completeChatgptJson } = await import('../ai/chatgpt-responses');
  const { store, repository, batch } = setup();
  const active = batch(), getApiKey = vi.fn(async () => null), refreshModelSettings = vi.fn(async () => {});
  store.saveConfig({ ...store.config(), analysisReasoningEffort: 'inherit' });
  await analyzeCapture({ ...options(store, repository), batch: active, getApiKey, refreshModelSettings,
    getAiProvider: () => ({ provider: 'chatgpt', model: 'test', supportsImages: true }),
    completeModel: (request, effort) => {
      expect(effort).toBe('inherit');
      return completeChatgptJson({ ...request, model: 'test', getAccessToken: async () => 'fake',
        fetchImpl: async () => new Response('data: ' + JSON.stringify({ type: 'response.completed', response: {
          output: [{ type: 'message', content: [{ type: 'output_text', text: '{"candidates":[]}' }] }],
          usage: { input_tokens: 4, output_tokens: 6, total_tokens: 10 } } }) + '\n\n') });
    } });
  expect(getApiKey).not.toHaveBeenCalled();
  expect(refreshModelSettings).not.toHaveBeenCalled();
  expect(store.batch(active.id)?.status).toBe('applied');
  expect(repository.snapshot().tokenUsage[0]).toMatchObject({ model: 'test', costMode: 'off', estimatedCost: null });
});
