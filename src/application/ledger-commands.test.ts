import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRepository, type Repository } from '../storage/repository';
import { createPlanner } from '../domain/planner';
import { createLedgerService, LedgerDuplicateRejection, LedgerError, type LedgerService } from '../ledger/service';
import { createController } from './controller';
import { WorkflowError } from '../ai/deepseek';
import { DEFAULT_LEDGER_RULES, LedgerEntryDraftSchema, LedgerEntrySchema, type LedgerEntry } from '../shared/ledger';
import { MutationRequestSchema, type CommandRequest } from '../shared/contracts';
import { ledgerEvidenceHistory } from '../shared/command-attachments';
import { pendingClarificationHistory } from '../shared/command-continuation';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const at = '2026-10-23T21:30:00+08:00';
const disposables: Array<Repository|LedgerService> = [];
const temporaryDirectories: string[] = [];
afterEach(()=>{for(const item of disposables.splice(0))item.close();for(const directory of temporaryDirectories.splice(0))rmSync(directory,{recursive:true,force:true});vi.restoreAllMocks();});
const envelope = (intent:unknown) => new Response(JSON.stringify({choices:[{message:{content:JSON.stringify(intent)},finish_reason:'stop'}],usage:{prompt_tokens:10,completion_tokens:10,total_tokens:20}}),{status:200});
function setup(intents: unknown[], ledgerDatabase = ':memory:') {
  const repository = createRepository(':memory:'); const ledger = createLedgerService(ledgerDatabase,{now:()=>new Date(at)});disposables.push(repository,ledger);
  const payloads: Array<{messages:Array<{role:string;content:string}>}> = [];
  const controller = createController({repository,planner:createPlanner(repository),ledger,now:()=>at,getApiKey:async()=>'synthetic-key',fetch:async(_url,init)=>{payloads.push(JSON.parse(String(init?.body)));const next=intents.shift();if(!next)throw Error('unexpected model call');return envelope(next);}});
  return {repository,ledger,controller,payloads,intents};
}
const route = {kind:'ledger',reply:'交由账本处理'};
function expense(accountId:'alipay'|null = null) {return {kind:'mutate',changes:[{type:'createEntry',key:'new:0',values:{kind:'expense',date:'2026-10-23',month:'2026-10',title:'午饭',category:'餐饮',amountCents:2000,personalCents:2000,cashflows:[{accountId,deltaCents:-2000}]}}]};}
function syntheticEntry(id: string, values: Partial<LedgerEntry> = {}): LedgerEntry {
  return LedgerEntrySchema.parse({ id, kind: 'expense', date: '2026-10-20', month: '2026-10', title: `合成记录 ${id}`, category: '其他', amountCents: 100, personalCents: 100,
    cashflows: [{ accountId: 'alipay', deltaCents: -100 }], version: 1, createdAt: at, updatedAt: at, ...values });
}
function importSynthetic(ledger: LedgerService, entries: LedgerEntry[]) {
  ledger.import({ format: 'ultimate-calendar-ledger', formatVersion: 1, entries, balanceSnapshots: [], rules: DEFAULT_LEDGER_RULES, audit: [], sources: [] }, 'synthetic-receivable-import');
}
describe('main assistant local ledger commands',()=>{
  function receiptProposal(cents: number, accountId = 'alipay', key = 'new:0') {
    return { type: 'createEntry', key, values: { kind: 'reimbursement', title: '合成差旅报销', category: '费用报销',
      date: '2026-10-23', month: '2026-10', amountCents: cents, personalCents: 0, incomeCents: 0, cashflows: [{ accountId, deltaCents: cents }] } };
  }
  it('clarifies a mistaken reimbursement query and saves one receipt after adding a cross-category expense', async () => {
    const { controller, ledger, intents, payloads } = setup([route, { kind: 'query', query: { search: '合成社团' }, detail: 'summary' }]);
    const entries = [
      { id: 'synthetic-club-materials', title: '合成社团', category: '活动材料', cents: 1550 },
      { id: 'synthetic-club-postage', title: '合成社团', category: '活动材料', cents: 780 },
      { id: 'synthetic-print', title: '打印', category: '学习', cents: 450 },
    ];
    importSynthetic(ledger, entries.map(({ id, title, category, cents }) => syntheticEntry(id, {
      title, category, date: '2026-10-23', amountCents: cents, personalCents: cents, cashflows: [{ accountId: 'alipay', deltaCents: -cents }],
    })));
    const before = ledger.snapshot();
    const write = vi.spyOn(ledger, 'mutate');
    const query = vi.spyOn(ledger, 'query');
    const initial = { operationId: 'synthetic-reimbursement-query', text: '合成社团报销27.8到微信' };
    const first = await controller.command(initial);
    expect(first).toMatchObject({ ok: true, data: { conversationState: { domain: 'ledger', phase: 'clarification' } } });
    if (!first.ok) throw Error('Expected a clarification');
    expect(first.data.reply).toMatch(/^本次账目尚未保存。/);
    expect(first.data.reply).toContain('关键词「合成社团」');
    expect(first.data.reply).toContain('找到 2 笔匹配账目');
    for (const amount of ['¥15.50', '¥7.80']) expect(first.data.reply).toContain(amount);
    expect(first.data.reply).toContain('只记实际到账');
    expect(query).toHaveBeenCalledExactlyOnceWith({ month: '2026-10', search: '合成社团', searchFields: ['title', 'note', 'counterparty'] });
    expect(await controller.command(initial)).toEqual(first);
    expect(write).not.toHaveBeenCalled();
    expect(ledger.snapshot()).toEqual(before);

    const history: NonNullable<CommandRequest['history']> = [
      { role: 'user', text: initial.text }, { role: 'assistant', text: first.data.reply, outcome: first.data.conversationState },
    ];
    const next: CommandRequest = { operationId: 'synthetic-reimbursement-supplement', text: '把今天打印4.5也算上，三笔全额冲减', history };
    expect(pendingClarificationHistory(next)).toEqual(history);
    expect(ledgerEvidenceHistory(next)).toEqual(history);
    const ids = entries.map(entry => entry.id);
    const proposal = (cents: number, accountId: string) => {
      const receipt = receiptProposal(cents, accountId);
      return { kind: 'mutate', changes: [{ ...receipt, values: { ...receipt.values,
        title: '合成社团报销', adjustments: [{ targetEntryIds: ids, amountCents: 2780 }],
      } }] };
    };
    // The added item's price cannot replace the receipt total or authorize a different wallet.
    const rejectedDrafts = [
      { draft: proposal(2880, 'wechat'), expected: '¥27.80', text: next.text },
      { draft: proposal(2780, 'alipay'), expected: '微信', text: next.text },
      { draft: proposal(2780, 'wechat'), expected: '分项金额', text: '把今天打印4.6也算上，三笔全额冲减' },
    ];
    for (const [index, { draft, expected, text }] of rejectedDrafts.entries()) {
      intents.push(route, draft);
      const rejected = await controller.command({ ...next, text, operationId: `synthetic-reimbursement-rejected-${index}` });
      expect(rejected).toMatchObject({ ok: true, data: { conversationState: { phase: 'clarification' },
        reply: expect.stringContaining(expected) } });
      expect(write).not.toHaveBeenCalled();
      expect(ledger.snapshot()).toEqual(before);
    }

    intents.push(route, proposal(2780, 'wechat'));
    const saved = await controller.command(next);
    expect(saved).toMatchObject({ ok: true, data: { conversationState: { domain: 'ledger', phase: 'saved' }, reply: expect.stringContaining('¥27.80') } });
    expect(JSON.stringify(payloads.at(-2)?.messages)).toContain(initial.text);
    expect(JSON.stringify(payloads.at(-1)?.messages)).toContain(initial.text);
    expect(write).toHaveBeenCalledTimes(1);
    const after = ledger.snapshot();
    expect(after.entries.filter(entry => entry.kind === 'expense')).toEqual(before.entries);
    expect(after.entries.filter(entry => entry.kind === 'reimbursement')).toEqual([expect.objectContaining({
      amountCents: 2780, incomeCents: 0, cashflows: [{ accountId: 'wechat', deltaCents: 2780 }],
      adjustments: entries.map(({ id, cents }) => expect.objectContaining({ targetEntryIds: [id], amountCents: cents })),
    })]);
    expect(after.summary.personalCents).toBe(0);
  });

  it('reports an empty reimbursement search and keeps an explicit read-only query terminal', async () => {
    const lookup = { kind: 'query', query: { search: '合成项目' }, detail: 'entries' };
    const { controller, ledger } = setup([route, lookup, route, lookup]);
    const before = ledger.snapshot();
    const first = await controller.command({ operationId: 'synthetic-empty-reimbursement', text: '合成项目退款20元到微信' });
    expect(first).toMatchObject({ ok: true, data: { conversationState: { phase: 'clarification' },
      reply: expect.stringMatching(/^本次账目尚未保存。[\s\S]*未找到对应原消费/) } });
    const read = await controller.command({ operationId: 'synthetic-explicit-read', text: '看看合成项目20元退款明细' });
    expect(read).toMatchObject({ ok: true, data: { conversationState: { phase: 'query' }, reply: expect.stringContaining('匹配 0 笔') } });
    expect(ledger.snapshot()).toEqual(before);
  });
  it('keeps a guarded query read-only even while an automatic allowance is due', async () => {
    const { controller, ledger } = setup([route, { kind: 'query', query: {}, detail: 'entries' }]);
    ledger.mutate({ operationId: 'synthetic-guarded-allowance', expectedRevision: 0, changes: [{ type: 'updateRules',
      rules: { ...ledger.snapshot().rules, monthlyAllowance: { enabled: true, amountCents: 5000, accountId: null, startMonth: '2026-10' } },
      note: '合成生活费规则',
    }] });
    const before = ledger.snapshot();
    const result = await controller.command({ operationId: 'synthetic-allowance-query-guard', text: '合成项目报销20元到微信' });
    expect(result).toMatchObject({ ok: true, data: { conversationState: { phase: 'clarification' } } });
    expect(ledger.snapshot()).toEqual(before);
  });
  it.each([
    { text: '合成差旅报销1000到支付宝', history: [], changes: [receiptProposal(10000)], routed: true },
    { text: '到支付宝', history: [
      { role: 'user', text: '合成差旅报销1000元' },
      { role: 'assistant', text: '报销款到了哪个账户？', outcome: { domain: 'ledger', phase: 'clarification' } },
    ], changes: [receiptProposal(10000)], routed: false },
    { text: '差旅报销1000到支付宝，材料报销35到微信', history: [], changes: [receiptProposal(10000), receiptProposal(3500, 'wechat', 'new:1')], routed: true },
  ] as const)('blocks the entire write when the model drops a zero: $text', async ({text, history, changes, routed}) => {
    const proposal = { kind: 'mutate', changes };
    const { controller, ledger } = setup(routed ? [route, proposal] : [proposal]);
    const before = ledger.snapshot();
    const write = vi.spyOn(ledger, 'mutate');
    const request = { text, operationId: 'amount-check', history: [...history] };
    const reply = await controller.command(request);
    expect(reply).toMatchObject({ ok: true, data: { conversationState: { phase: 'clarification' } } });
    if (!reply.ok) throw Error('Expected a clarification');
    expect(reply.data.reply.replaceAll(',', '')).toContain('1000');
    expect(await controller.command(request)).toEqual(reply);
    expect(write).not.toHaveBeenCalled();
    expect(ledger.snapshot()).toEqual(before);
  });
  it('saves the exact decimal amount and ignores the numeric date in the same request', async () => {
    const { controller, ledger } = setup([route, { kind: 'mutate', changes: [receiptProposal(6372)] }]);
    const result = await controller.command({ operationId: 'exact-decimal', text: '10月23日差旅报销63.72到支付宝' });
    expect(result).toMatchObject({ ok: true, data: { conversationState: { phase: 'saved' } } });
    expect(ledger.snapshot().entries).toContainEqual(expect.objectContaining({ amountCents: 6372, cashflows: [{accountId:'alipay', deltaCents:6372}] }));
  });
  it('saves the stated second-hand sale price to Alipay when the device name contains a number', async () => {
    const sale = { kind: 'asset_sale', title: '合成手机转让', category: '资产变现', date: '2026-10-23', month: '2026-10',
      amountCents: 338700, assetSaleCents: 338700, personalCents: 0, cashflows: [{ accountId: 'alipay', deltaCents: 338700 }] };
    const { controller, ledger } = setup([route, { kind: 'mutate', changes: [{ type: 'createEntry', key: 'new:0', values: sale }] }]);
    const result = await controller.command({ operationId: 'synthetic-device-sale', text: 'iPhone17卖二手3387到支付宝' });
    expect(result).toMatchObject({ ok: true, data: { conversationState: { phase: 'saved' } } });
    expect(ledger.snapshot().entries).toEqual([expect.objectContaining(sale)]);
  });
  it('asks how much was received when a text-only request gives no amount', async () => {
    const { controller, ledger } = setup([route, { kind: 'mutate', changes: [receiptProposal(3200)] }]);
    const before = ledger.snapshot();
    const result = await controller.command({ operationId: 'missing-receipt-amount', text: '差旅报销到支付宝，帮我记一下' });
    expect(result).toMatchObject({ ok: true, data: { conversationState: { phase: 'clarification' } } });
    expect(ledger.snapshot()).toEqual(before);
  });
  it.each(['是7.31不是7.63', '不是7.63元，是7.31元'])('edits only the receipted expense for %s, including on replay', async text => {
    const oldAmount = 763, newAmount = 731;
    const oldPayment = { amountCents: oldAmount, personalCents: oldAmount, cashflows: [{ accountId: 'wechat', deltaCents: -oldAmount }] };
    const savedExpense = expense();
    Object.assign(savedExpense.changes[0]!.values, oldPayment, { title: '合成装订' });
    const { controller, ledger, intents } = setup([route, savedExpense]);
    const other = syntheticEntry('synthetic-equal-payment', { title: '合成邮资', ...oldPayment });
    importSynthetic(ledger, [other]);
    const initial = '合成装订7.63微信';
    const saved = await controller.command({ operationId: 'save-for-correction', text: initial });
    if (!saved.ok || saved.data.conversationState?.phase !== 'saved') throw Error('Expected a saved expense');
    const id = ledger.snapshot().entries.find(entry => entry.title === '合成装订')!.id;
    const afterFirst = ledger.snapshot();
    const patch = { amountCents: newAmount, personalCents: newAmount, cashflows: [{ accountId: 'wechat', deltaCents: -newAmount }] };
    const edit = (target: string) => ({ kind: 'mutate', changes: [{ type: 'updateEntry', id: target, expectedVersion: 1, patch, note: '合成金额更正' }] });
    const request: CommandRequest = { operationId: 'apply-contrast', text, history: [
      { role: 'user', text: initial }, { role: 'assistant', text: saved.data.reply, outcome: saved.data.conversationState },
    ] };
    // The same old amount on an unrelated entry cannot authorize editing it.
    intents.push(route, edit(other.id));
    const wrong = await controller.command({ ...request, operationId: 'wrong-contrast-target' });
    expect(wrong).toMatchObject({ ok: true, data: { conversationState: { phase: 'clarification' } } });
    expect(ledger.snapshot()).toEqual(afterFirst);
    if (!wrong.ok) throw Error('Expected a clarification');
    intents.push({ kind: 'mutate', changes: [{ ...savedExpense.changes[0], values: { ...savedExpense.changes[0]!.values, ...patch } }] });
    const duplicate = await controller.command({ operationId: 'no-extra-contrast', text: '7.31元', history: [
      ...request.history!, { role: 'user', text }, { role: 'assistant', text: wrong.data.reply, outcome: wrong.data.conversationState },
    ] });
    expect(duplicate).toMatchObject({ ok: true, data: { conversationState: { phase: 'clarification' } } });
    expect(ledger.snapshot()).toEqual(afterFirst);
    intents.push(route, edit(id));
    const corrected = await controller.command(request);
    expect(corrected).toMatchObject({ ok: true, data: { conversationState: { phase: 'saved' } } });
    expect(await controller.command(request)).toEqual(corrected);
    const after = ledger.snapshot();
    expect(after.entries).toHaveLength(2);
    expect(after.entries.find(entry => entry.id === id)).toMatchObject({ version: 2, title: '合成装订', ...patch });
    expect(after.entries.find(entry => entry.id === other.id)).toEqual(other);
    expect(after.summary.personalCents - afterFirst.summary.personalCents).toBe(newAmount - oldAmount);
  });
  it('resumes after an amount mismatch and saves the confirmed amount exactly once', async () => {
    const { controller, ledger, intents } = setup([route, { kind: 'mutate', changes: [receiptProposal(10000)] }]);
    const text = '合成差旅报销1000到支付宝';
    const question = await controller.command({ operationId: 'receipt-question', text });
    expect(question).toMatchObject({ ok: true, data: { conversationState: { phase: 'clarification' } } });
    if (!question.ok) throw Error('Expected a clarification');
    intents.push({ kind: 'mutate', changes: [receiptProposal(100000)] });
    const answer: CommandRequest = { operationId: 'confirmed-receipt', text: '1000元', history: [
      { role: 'user', text }, { role: 'assistant', text: question.data.reply, outcome: question.data.conversationState },
    ] };
    const saved = await controller.command(answer);
    expect(saved).toMatchObject({ ok: true, data: { conversationState: { phase: 'saved' } } });
    expect(await controller.command(answer)).toEqual(saved);
    expect(ledger.snapshot().entries.filter(entry => entry.kind === 'reimbursement').map(entry => entry.amountCents)).toEqual([100000]);
  });
  it.each([100000, 90000])('uses the requested replacement total, not the difference (%i cents)', async cents => {
    const original = syntheticEntry('synthetic-reimbursement', { kind: 'reimbursement', title: '合成差旅报销', amountCents: 10000, personalCents: 0,
      cashflows: [{ accountId: 'alipay', deltaCents: 10000 }] });
    const patch = { type: 'updateEntry', id: original.id, expectedVersion: 1, note: '更正合成报销的到账金额',
      patch: { amountCents: cents, cashflows: [{ accountId: 'alipay', deltaCents: cents }] } };
    const { controller, ledger } = setup([route, { kind: 'mutate', changes: [patch] }]);
    importSynthetic(ledger, [original]);
    const before = ledger.snapshot();
    const request = { operationId: 'correct-in-place', text: '把差旅报销到支付宝的那笔从100改成1000，别再补一笔900' };
    if (cents === 100000) {
      const mutate = ledger.mutate.bind(ledger);
      vi.spyOn(ledger, 'mutate').mockImplementationOnce(input => {
        mutate(input);
        throw new WorkflowError('STORAGE', '合成提交后中断');
      });
      expect(await controller.command(request)).toMatchObject({ ok: false, error: { code: 'STORAGE' } });
    }
    const result = await controller.command(request);
    if (cents === 100000) {
      expect(result).toMatchObject({ ok: true, data: { conversationState: { phase: 'saved' } } });
      expect(ledger.snapshot().entries).toHaveLength(before.entries.length);
      expect(ledger.snapshot().entries).toContainEqual(expect.objectContaining({ id: original.id, version: 2, amountCents: cents }));
    } else {
      expect(result).toMatchObject({ ok: true, data: { conversationState: { phase: 'clarification' } } });
      expect(ledger.snapshot()).toEqual(before);
    }
  });
  it.each([90000, 100000])('rejects a separate receipt for an in-place amount correction (%i cents)', async cents => {
    const original = syntheticEntry('original-receipt', { kind: 'reimbursement', title: '差旅报销', amountCents: 10000,
      personalCents: 0, cashflows: [{ accountId: 'alipay', deltaCents: 10000 }] });
    const { controller, ledger } = setup([route, { kind: 'mutate', changes: [receiptProposal(cents)] }]);
    importSynthetic(ledger, [original]);
    const before = ledger.snapshot();
    const result = await controller.command({ operationId: 'no-extra-receipt', text: '差旅报销从100改成1000，别补一笔900' });
    expect(result).toMatchObject({ ok: true, data: { conversationState: { phase: 'clarification' } } });
    expect(ledger.snapshot()).toEqual(before);
  });
  it('keeps the in-place correction constraint when the user confirms only the amount', async () => {
    const original = syntheticEntry('confirmed-receipt-target', { kind: 'reimbursement', amountCents: 10000,
      personalCents: 0, cashflows: [{ accountId: 'alipay', deltaCents: 10000 }] });
    const { controller, ledger } = setup([{ kind: 'mutate', changes: [receiptProposal(100000)] }]);
    importSynthetic(ledger, [original]);
    const before = ledger.snapshot();
    const result = await controller.command({ operationId: 'confirmed-replacement-only', text: '1000元', history: [
      { role: 'user', text: '把原来的支付宝报销从100改成1000，别新增' },
      { role: 'assistant', text: '请确认原账要改为多少元？', outcome: { domain: 'ledger', phase: 'clarification' } },
    ] });
    expect(result).toMatchObject({ ok: true, data: { conversationState: { phase: 'clarification' } } });
    expect(ledger.snapshot()).toEqual(before);
  });
  it('hydrates a summary-only target before accepting a proposed correction, and commits once', async () => {
    const edit = { kind: 'mutate', changes: [{ type: 'updateEntry', id: 'index-19', expectedVersion: 1, patch: { note: '核对后的说明' }, note: '用户要求更正' }] };
    const { controller, ledger, payloads } = setup([route, edit, edit]);
    importSynthetic(ledger, Array.from({ length: 20 }, (_, i) => syntheticEntry(`index-${String(i).padStart(2, '0')}`, { title: '合成交通费', originalText: `私人原文标记-${i}` })));
    const before = ledger.snapshot().revision;
    const result = await controller.command({ operationId: 'hydrate-target', text: '更正之前那笔说明' });
    expect(result.ok).toBe(true);
    expect(payloads).toHaveLength(3);
    const first = JSON.parse(payloads[1]!.messages[1]!.content).context;
    const second = JSON.parse(payloads[2]!.messages[1]!.content).context;
    expect(first.entryIndex.rows).toHaveLength(20);
    expect(first.entries).toHaveLength(8);
    expect(first.entries.some((entry: { id: string }) => entry.id === 'index-19')).toBe(false);
    expect(JSON.stringify(first)).not.toContain('私人原文标记-19');
    expect(second.entries.find((entry: { id: string }) => entry.id === 'index-19').originalText).toBe('私人原文标记-19');
    expect(ledger.snapshot().entries.find(entry => entry.id === 'index-19')?.note).toBe('核对后的说明');
    expect(ledger.snapshot().revision).toBe(before + 1);
  });
  it('bounds explicit detail reads and never turns a read request into a write', async () => {
    const { controller, ledger, payloads } = setup([route, { kind: 'read_entries', ids: ['index-19'] }, { kind: 'read_entries', ids: ['index-19'] }]);
    importSynthetic(ledger, Array.from({ length: 20 }, (_, i) => syntheticEntry(`index-${String(i).padStart(2, '0')}`, { title: '合成交通费' })));
    const before = ledger.snapshot();
    const result = await controller.command({ operationId: 'read-only-detail', text: '那笔账目怎么回事' });
    expect(result.ok && result.data.conversationState?.phase).toBe('clarification');
    expect(payloads).toHaveLength(3);
    expect(ledger.snapshot().entries).toEqual(before.entries);
    expect(ledger.snapshot().revision).toBe(before.revision);
  });

  it.each(['initial', 'requested'] as const)('includes related refunds and AA returns with %s details, and saves the new refund once', async mode => {
    const originalId = mode === 'initial' ? 'index-00' : 'index-16';
    const refund = { kind: 'mutate', changes: [{ type: 'createEntry', key: 'new:0', values: {
      kind: 'refund', date: '2026-10-23', month: '2026-10', title: '合成追加退款', category: '退款', amountCents: 1000, personalCents: 0,
      cashflows: [{ accountId: 'alipay', deltaCents: 1000 }], relatedEntryIds: [originalId], adjustments: [{ targetEntryIds: [originalId], amountCents: 1000 }],
    } }] };
    const { controller, ledger, payloads } = setup(mode === 'initial' ? [route, refund] : [route, refund, refund]);
    const entries = Array.from({ length: 20 }, (_, i) => syntheticEntry(`index-${String(i).padStart(2, '0')}`, { title: '合成交通费' }));
    entries[mode === 'initial' ? 0 : 16] = syntheticEntry(originalId, { title: '合成交通费', amountCents: 10000, personalCents: 8000,
      cashflows: [{ accountId: 'alipay', deltaCents: -10000 }], relatedEntryIds: ['index-19'] });
    entries[18] = syntheticEntry('index-18', { title: '合成回款甲', kind: 'refund', amountCents: 3000, personalCents: 0,
      cashflows: [{ accountId: 'alipay', deltaCents: 3000 }], adjustments: [{ targetEntryIds: [originalId], amountCents: 3000, note: '' }] });
    entries[19] = syntheticEntry('index-19', { title: '合成回款乙', kind: 'aa_return', amountCents: 2000, personalCents: 0,
      cashflows: [{ accountId: 'wechat', deltaCents: 2000 }], relatedEntryIds: [originalId] });
    importSynthetic(ledger, entries);
    const before = ledger.snapshot();
    const request = { operationId: `linked-refund-${mode}`, text: '给之前那笔再记10元退款到支付宝' };
    const result = await controller.command(request);
    expect(result).toMatchObject({ ok: true, data: { conversationState: { phase: 'saved' } } });
    const first = JSON.parse(payloads[1]!.messages[1]!.content).context;
    const provided = JSON.parse(payloads.at(-1)!.messages[1]!.content).context;
    if (mode === 'requested') expect(first.entries.some((entry: { id: string }) => [originalId, 'index-18', 'index-19'].includes(entry.id))).toBe(false);
    expect(provided.entries.find((entry: { id: string }) => entry.id === 'index-18').adjustments).toEqual([{ targetEntryIds: [originalId], amountCents: 3000, note: '' }]);
    expect(provided.entries.find((entry: { id: string }) => entry.id === 'index-19').relatedEntryIds).toEqual([originalId]);
    expect(provided.entries.find((entry: { id: string }) => entry.id === originalId).personalCents).toBe(8000);
    const after = ledger.snapshot();
    expect(after.entries).toHaveLength(before.entries.length + 1);
    expect(after.entries.filter(entry => entries.some(original => original.id === entry.id))).toEqual(before.entries);
    expect(after.summary.personalCents).toBe(before.summary.personalCents - 1000);
    expect(after.revision).toBe(before.revision + 1);
    expect(await controller.command(request)).toEqual(result);
    expect(ledger.snapshot()).toEqual(after);
    expect(payloads).toHaveLength(mode === 'initial' ? 2 : 3);
  });

  it('routes a text expense without sending calendar records, and retains earlier facts for the full ledger parser', async () => {
    const { controller, repository, payloads } = setup([route, expense('alipay')]);
    const planner = createPlanner(repository);
    planner.mutate(MutationRequestSchema.parse({ operationId: 'seed-schedule', origin: 'manual', confirmed: false,
      mutations: [{ type: 'create', entity: 'task', values: { title: '保密合成日程' } }] }));
    const request: CommandRequest = { operationId: 'compact-bookkeeping', text: '午饭20元支付宝', history: [
      { role: 'user', text: '先解释合成旧问题' }, { role: 'assistant', text: '合成旧答复' },
      { role: 'user', text: '午饭已付款' }, { role: 'assistant', text: '多少钱？', outcome: { domain: 'ledger', phase: 'clarification' } },
    ] };
    expect(await controller.command(request)).toMatchObject({ ok: true, data: { conversationState: { domain: 'ledger', phase: 'saved' } } });
    expect(payloads).toHaveLength(2);
    const routePayload = JSON.stringify(payloads[0]);
    expect(routePayload).not.toContain('保密合成日程');
    expect(routePayload).not.toContain('合成旧答复');
    expect(routePayload).toContain('多少钱？');
    expect(JSON.stringify(payloads[1])).toContain('合成旧答复');
  });

  it('defers an uncertain financial cue to the full calendar context before answering', async () => {
    const { repository, ledger, controller, payloads } = setup([{ kind: 'full_context' }, { kind: 'query', reply: '合成讲座在周二举行' }]);
    createPlanner(repository).mutate(MutationRequestSchema.parse({ operationId: 'seed-talk', origin: 'manual', confirmed: false,
      mutations: [{ type: 'create', entity: 'task', values: { title: '合成支付研究讲座' } }] }));
    const before = ledger.snapshot();
    const request = { operationId: 'ambiguous-bank-talk', text: '支付宝那场在周几？' };
    const result = await controller.command(request);
    expect(result).toMatchObject({ ok: true, data: { conversationState: { domain: 'calendar', phase: 'query' } } });
    expect(JSON.stringify(payloads[0])).not.toContain('合成支付研究讲座');
    expect(JSON.stringify(payloads[1])).toContain('合成支付研究讲座');
    expect(await controller.command(request)).toEqual(result);
    expect(payloads).toHaveLength(2);
    expect(ledger.snapshot()).toEqual(before);
  });

  it('keeps explicit reminders containing a payment amount on the single calendar call', async () => {
    const { controller, ledger, payloads } = setup([{ kind: 'clarification', reply: '请补充时间', questions: ['几点提醒？'] }]);
    const before = ledger.snapshot();
    expect(await controller.command({ operationId: 'payment-reminder', text: '提醒我明天还款100元', domain: 'ledger' }))
      .toMatchObject({ ok: true, data: { conversationState: { domain: 'calendar', phase: 'clarification' } } });
    expect(payloads).toHaveLength(1);
    expect(ledger.snapshot()).toEqual(before);
  });

  it.each([false, true])('keeps a fully rolled-back duplicate batch as the latest clarification (existing=%s)', async existing => {
    const values = { ...expense('alipay').changes[0]!.values, date: null, dateNote: '具体日期待确认', title: '合成饮用水', amountCents: 500, personalCents: 500,
      cashflows: [{ accountId: 'alipay', deltaCents: -500 }] };
    const batch = { kind: 'mutate', changes: [0, 1].map(index => ({ type: 'createEntry', key: `new:${index}`, values, confirmDuplicate: true })) };
    const { controller, ledger, payloads } = setup([route, batch]);
    if (existing) importSynthetic(ledger, [syntheticEntry('existing-synthetic-water', { ...values, kind: 'expense', category: '餐饮' })]);
    const before = ledger.snapshot();
    const undo = vi.spyOn(ledger, 'undo');
    const oldHistory: CommandRequest['history'] = [
      { role: 'user', text: '撤销上一笔合成记录' },
      { role: 'assistant', text: '已撤销上一笔合成记录', outcome: { domain: 'ledger', phase: 'saved' } },
    ];
    const request: CommandRequest = { operationId: `synthetic-duplicate-batch-${existing}`, text: '合成饮用水5元、合成饮用水5元，都是支付宝支出，只确定10月', history: oldHistory };
    const first = await controller.command(request);
    expect(first).toMatchObject({ ok: true, data: { conversationState: { domain: 'ledger', phase: 'clarification' } } });
    if (!first.ok) throw Error('Expected a duplicate clarification');
    expect(first.data.reply).toContain('本次整批账目均未保存');
    expect(first.data.reply).toContain('相同月份（日期待确认）');
    expect(first.data.reply).toContain('各自真实发生的不同笔交易');
    expect(first.data.reply).toMatch(/^重复核对单号 [a-f0-9]{16}/u);
    expect(first.data.reply).toContain(existing ? '原账（编号末段' : '本批第1笔');
    expect(ledger.snapshot()).toEqual(before);
    expect(await controller.command(request)).toEqual(first);
    expect(payloads).toHaveLength(2);

    // Only an explicit reply to the actual stored review can release this batch.
    const confirmation: CommandRequest = { operationId: `synthetic-confirm-duplicate-${existing}`, text: '是', history: [
      ...oldHistory, { role: 'user', text: request.text }, { role: 'assistant', text: first.data.reply, outcome: first.data.conversationState },
    ] };
    const altered = { ...confirmation, operationId: 'synthetic-altered-review', history: confirmation.history!.map(turn =>
      turn.role === 'assistant' && turn.text === first.data.reply ? { ...turn, text: turn.text.replace('5.00', '9.00') } : turn) };
    expect(await controller.command(altered)).toMatchObject({ ok: false, error: { code: 'CONFLICT' } });
    expect(ledger.snapshot()).toEqual(before);
    const saved = await controller.command(confirmation);
    expect(saved).toMatchObject({ ok: true, data: { conversationState: { domain: 'ledger', phase: 'saved' } } });
    const after = ledger.snapshot();
    expect(after.revision).toBe(before.revision + 1);
    expect(after.entries).toHaveLength(before.entries.length + 2);
    expect(after.summary.personalCents).toBe(before.summary.personalCents + 1000);
    expect(after.entries.filter(entry => !before.entries.some(old => old.id === entry.id))).toEqual([
      expect.objectContaining({ title: '合成饮用水', date: null, month: '2026-10', amountCents: 500, personalCents: 500, cashflows: [{ accountId: 'alipay', deltaCents: -500 }] }),
      expect.objectContaining({ title: '合成饮用水', date: null, month: '2026-10', amountCents: 500, personalCents: 500, cashflows: [{ accountId: 'alipay', deltaCents: -500 }] }),
    ]);
    expect(undo).not.toHaveBeenCalled();
    expect(await controller.command(confirmation)).toEqual(saved);
    expect(await controller.command({ ...confirmation, operationId: 'synthetic-repeat-confirmation' })).toMatchObject({ ok: true, data: { conversationState: { phase: 'saved' } } });
    expect(ledger.snapshot()).toEqual(after);
    expect(payloads).toHaveLength(2);
  });

  it('requires a fresh duplicate review after an intervening ledger change', async () => {
    const proposal = expense('alipay');
    const { controller, ledger, payloads } = setup([route, proposal]);
    const original = syntheticEntry('synthetic-original-lunch', { ...proposal.changes[0]!.values, kind: 'expense' });
    importSynthetic(ledger, [original]);
    const request = { operationId: 'synthetic-stale-review', text: '合成午饭20元支付宝' };
    const review = await controller.command(request);
    if (!review.ok || review.data.conversationState?.phase !== 'clarification') throw Error('Expected a duplicate review');
    ledger.mutate({ operationId: 'synthetic-new-ledger-state', expectedRevision: ledger.snapshot().revision, changes: [
      { type: 'voidEntry', id: original.id, expectedVersion: 1, note: '合成核销' },
    ] });
    const before = ledger.snapshot();
    expect(await controller.command({ operationId: 'synthetic-confirm-obsolete-review', text: '是', history: [
      { role: 'user', text: request.text }, { role: 'assistant', text: review.data.reply, outcome: review.data.conversationState },
    ] })).toMatchObject({ ok: false, error: { code: 'CONFLICT' } });
    expect(ledger.snapshot()).toEqual(before);
    expect(payloads).toHaveLength(2);
  });

  it.each([false, true])('does not present an unproven or mismatched duplicate as a safe clarification (mismatch=%s)', async mismatch => {
    const { controller, ledger } = setup([route, expense('alipay')]);
    const before = ledger.snapshot();
    vi.spyOn(ledger, 'mutate').mockImplementation(() => {
      throw mismatch ? new LedgerDuplicateRejection('another-operation', '合成重复异常') : new LedgerError('DUPLICATE', '合成重复异常');
    });
    expect(await controller.command({ operationId: `unproven-duplicate-${mismatch}`, text: '合成午饭20元支付宝' })).toMatchObject({ ok: false, error: { code: 'CONFLICT' } });
    expect(ledger.snapshot()).toEqual(before);
  });

  it('adds and persists a new courier category with only dining history, without replaying a saved command', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'uc-ledger-category-')); temporaryDirectories.push(directory);
    const database = join(directory, 'ledger.sqlite');
    const intent = expense('alipay');
    Object.assign(intent.changes[0]!.values, { title: '合成快递费', category: '快递物流', amountCents: 1200, personalCents: 1200, cashflows: [{ accountId: 'alipay', deltaCents: -1200 }] });
    const { controller, ledger, payloads } = setup([route, intent], database);
    const original = syntheticEntry('synthetic-breakfast', { title: '合成早餐', category: '餐饮' });
    importSynthetic(ledger, [original]);
    const request = { operationId: 'synthetic-courier-category', text: '合成快递费12元支付宝' };
    const saved = await controller.command(request);
    expect(saved).toMatchObject({ ok: true, data: { conversationState: { domain: 'ledger', phase: 'saved' } } });
    const after = ledger.snapshot('2026-10');
    expect(after.entries).toHaveLength(2);
    expect(after.entries.find(entry => entry.id === original.id)).toEqual(original);
    expect(after.entries.find(entry => entry.title === '合成快递费')).toMatchObject({ category: '快递物流', amountCents: 1200, personalCents: 1200, cashflows: [{ accountId: 'alipay', deltaCents: -1200 }] });
    expect(after.summary.categories).toEqual([{ category: '快递物流', cents: 1200 }, { category: '餐饮', cents: 100 }]);
    const modelContext = JSON.parse(payloads[1]!.messages[1]!.content).context;
    expect(modelContext.categories).toEqual(['餐饮']);
    expect(payloads[1]!.messages[0]!.content).toContain('分类是开放文本');
    expect(payloads[1]!.messages[0]!.content).toContain('“快递费12元支付宝”应归快递物流');
    expect(await controller.command(request)).toEqual(saved);
    expect(ledger.snapshot('2026-10')).toEqual(after);
    expect(payloads).toHaveLength(2);
    disposables.splice(disposables.indexOf(ledger), 1); ledger.close();
    const reopened = createLedgerService(database, { now: () => new Date(at) }); disposables.push(reopened);
    expect(reopened.snapshot('2026-10').entries).toEqual(after.entries);
    expect(reopened.query({ category: '快递物流' }).entries).toEqual(after.entries.filter(entry => entry.category === '快递物流'));
    expect(reopened.snapshot('2026-10').summary.categories).toEqual(after.summary.categories);
  });

  it('accepts an explicitly chosen custom category outside both history and common suggestions', async () => {
    const intent = expense('alipay');
    Object.assign(intent.changes[0]!.values, { title: '合成赛用模型材料', category: '合成赛事材料' });
    const { controller, ledger } = setup([route, intent]);
    const saved = await controller.command({ operationId: 'synthetic-custom-category', text: '合成赛用模型材料20元支付宝，分类记合成赛事材料' });
    expect(saved).toMatchObject({ ok: true, data: { conversationState: { phase: 'saved' } } });
    expect(ledger.snapshot().entries).toEqual([expect.objectContaining({ category: '合成赛事材料', amountCents: 2000, personalCents: 2000, cashflows: [{ accountId: 'alipay', deltaCents: -2000 }] })]);
    expect(ledger.snapshot().summary.categories).toEqual([{ category: '合成赛事材料', cents: 2000 }]);
  });

  it('retains an existing custom category when correcting the authorized amount fields', async () => {
    const original = syntheticEntry('synthetic-existing-category', { title: '合成模型材料', category: '合成赛事材料' });
    const { controller, ledger } = setup([route, { kind: 'mutate', changes: [{ type: 'updateEntry', id: original.id, expectedVersion: 1,
      patch: { amountCents: 300, personalCents: 300, cashflows: [{ accountId: 'alipay', deltaCents: -300 }] }, note: '用户更正实际金额' }] }]);
    importSynthetic(ledger, [original]);
    const saved = await controller.command({ operationId: 'synthetic-keep-category', text: '合成模型材料实际是3元，改一下金额' });
    expect(saved).toMatchObject({ ok: true, data: { conversationState: { phase: 'saved' } } });
    expect(ledger.snapshot().entries).toEqual([expect.objectContaining({ id: original.id, version: 2, category: '合成赛事材料', amountCents: 300, personalCents: 300, cashflows: [{ accountId: 'alipay', deltaCents: -300 }] })]);
    expect(ledger.snapshot().summary.categories).toEqual([{ category: '合成赛事材料', cents: 300 }]);
  });

  it('changes only the category when the user explicitly corrects it, preserving amounts and cashflows', async () => {
    const original = syntheticEntry('synthetic-category-correction', { title: '合成快递费', category: '餐饮' });
    const { controller, ledger } = setup([route, { kind: 'mutate', changes: [{ type: 'updateEntry', id: original.id, expectedVersion: 1,
      patch: { category: '快递物流' }, note: '用户明确更正分类' }] }]);
    importSynthetic(ledger, [original]);
    const before = ledger.snapshot();
    const saved = await controller.command({ operationId: 'synthetic-category-only', text: '把合成快递费这笔的分类改为快递物流，金额不动' });
    expect(saved).toMatchObject({ ok: true, data: { conversationState: { phase: 'saved' } } });
    const after = ledger.snapshot();
    expect(after.entries).toHaveLength(1);
    expect(after.entries[0]).toMatchObject({ ...original, category: '快递物流', version: 2, updatedAt: new Date(at).toISOString() });
    expect(after.audit.at(-1)?.note).toBe('用户明确更正分类');
    expect(after.summary.personalCents).toBe(before.summary.personalCents);
    expect(after.summary.accounts).toEqual(before.summary.accounts);
    expect(after.summary.categories).toEqual([{ category: '快递物流', cents: 100 }]);
  });

  it('saves an AA receipt and corrects a fully charged original atomically without another AI call on retry', async () => {
    const { controller, ledger, payloads } = setup([route, { kind: 'mutate', changes: [{ type: 'createEntry', key: 'new:0', values: {
      kind: 'aa_return', date: '2026-10-23', month: '2026-10', title: '合成拼车返款', category: '返款', amountCents: 1200, personalCents: 0,
      cashflows: [{ accountId: 'wechat', deltaCents: 1200 }], adjustments: [{ targetEntryIds: ['synthetic-ride'], amountCents: 1200 }],
    } }] }]);
    importSynthetic(ledger, [syntheticEntry('synthetic-ride', { title: '合成拼车', category: '交通', amountCents: 3050, personalCents: 3050,
      cashflows: [{ accountId: 'alipay', deltaCents: -3050 }] })]);
    const before = ledger.snapshot();
    const request = { operationId: 'synthetic-aa-receipt', text: '合成拼车同伴AA给我12到微信' };
    const saved = await controller.command(request);
    expect(saved).toMatchObject({ ok: true, data: { conversationState: { domain: 'ledger', phase: 'saved' } } });
    if (!saved.ok) throw Error('Expected saved AA receipt');
    expect(saved.data.reply).toContain('个人开销 ¥18.50');
    const after = ledger.snapshot();
    expect(after.revision).toBe(before.revision + 1);
    expect(after.entries).toHaveLength(2);
    expect(after.entries.find(entry => entry.id === 'synthetic-ride')).toMatchObject({ version: 2, personalCents: 1850, amountCents: 3050, cashflows: [{ accountId: 'alipay', deltaCents: -3050 }] });
    expect(after.entries.find(entry => entry.kind === 'aa_return')).toMatchObject({ amountCents: 1200, incomeCents: 0, adjustments: [], relatedEntryIds: ['synthetic-ride'], cashflows: [{ accountId: 'wechat', deltaCents: 1200 }] });
    expect(ledger.query({ month: '2026-10' }).receivables.cents).toBe(0);
    expect(await controller.command(request)).toEqual(saved);
    expect(ledger.snapshot()).toEqual(after);
    expect(payloads).toHaveLength(2);
    ledger.undo({ operationId: 'undo-synthetic-aa', expectedRevision: after.revision });
    expect(ledger.snapshot().entries).toEqual(before.entries);
  });

  it('rolls back every proposed entry on business validation failure and explicitly reanalyzes with a new operation only once', async () => {
    const items = ['早餐', '午餐', '晚餐', '夜宵'];
    const corrected = { kind: 'mutate', changes: items.map((title, index) => ({ ...expense('alipay').changes[0]!, key: `new:${index}`, values: { ...expense('alipay').changes[0]!.values, title } })) };
    const invalid = structuredClone(corrected);
    invalid.changes[3]!.values.cashflows[0]!.deltaCents = 2000;
    const { controller, ledger, repository, payloads } = setup([route, invalid, route, corrected]);
    const before = ledger.snapshot();
    const request = { operationId: 'rejected-business-batch', text: items.map(title => `${title}20元支付宝`).join('，') };
    const failed = await controller.command(request);
    expect(failed).toMatchObject({ ok: false, error: { code: 'AI_RESPONSE', retryable: false, message: expect.stringContaining('账本校验失败') } });
    if (failed.ok) throw Error('expected rejection');
    expect(failed.error.message).toContain('本次整批账目均未保存');
    expect(failed.error.message).toContain('AI_LEDGER_VALIDATION');
    expect(ledger.snapshot()).toEqual(before);
    expect(repository.snapshot().tokenUsage).toHaveLength(2);
    expect(await controller.command(request)).toEqual(failed);
    expect(payloads).toHaveLength(2);
    const retry = { ...request, operationId: 'reanalyzed-business-batch' };
    const saved = await controller.command(retry);
    expect(saved).toMatchObject({ ok: true, data: { conversationState: { domain: 'ledger', phase: 'saved' } } });
    expect(ledger.snapshot().entries).toHaveLength(4);
    expect(ledger.snapshot().revision).toBe(before.revision + 1);
    expect(await controller.command(retry)).toEqual(saved);
    expect(payloads).toHaveLength(4);
    expect(repository.snapshot().tokenUsage).toHaveLength(4);
  });
  it.each(['VALIDATION', 'CONFLICT', 'STORAGE'] as const)('does not reclassify an unproven %s failure as safely reanalyzable', async code => {
    const { controller, ledger } = setup([route, expense('alipay')]);
    vi.spyOn(ledger, 'mutate').mockImplementation(() => { throw new LedgerError(code, '合成未确认错误'); });
    expect(await controller.command({ operationId: `unproven-${code}`, text: '合成午饭20元支付宝' })).toMatchObject({ ok: false, error: { code } });
  });
  it.each(['命令理解', '账本解析'] as const)('labels %s schema failures without saving a transaction or losing billable usage', async stage => {
    const malformed = expense('alipay'); malformed.changes[0]!.values.amountCents = 2000.5;
    const { controller, ledger, repository, payloads } = setup(stage === '命令理解' ? [{ kind: 'private-invalid-intent', reply: 'private model contents' }] : [route, malformed]);
    const before = ledger.snapshot();
    const result = await controller.command({ operationId: 'synthetic-schema-failure', text: '合成午饭20元支付宝' });
    expect(result).toMatchObject({ ok: false, error: { code: 'AI_RESPONSE', retryable: false, message: expect.stringContaining(`${stage}失败：`) } });
    if (result.ok) throw Error('expected schema rejection');
    expect(result.error.message).toContain('AI_SCHEMA'); expect(result.error.message).not.toContain('private');
    expect(ledger.snapshot().entries).toEqual(before.entries); expect(ledger.snapshot().revision).toBe(before.revision);
    expect(payloads).toHaveLength(stage === '命令理解' ? 1 : 2);
    expect(repository.snapshot().tokenUsage).toHaveLength(payloads.length);
    expect(repository.snapshot().tokenUsage.every(usage => usage.totalTokens === 20)).toBe(true);
  });
  it('continues the screenshot domain clarification with the original purchase facts and saves exactly once',async()=>{
    const clarification = {kind:'clarification',reply:'需要确认操作类型',questions:['这是记账还是安排日历事项？']};
    const {controller,ledger,intents,payloads}=setup([{kind:'full_context'},clarification]);
    const first=await controller.command({operationId:'vpn-ambiguous',text:'vpn14 支付宝'});
    expect(first.ok).toBe(true);if(!first.ok)throw Error('failed');
    expect(first.data.conversationState?.phase).toBe('clarification');
    expect(ledger.snapshot().entries.filter(entry=>!entry.ruleKey)).toHaveLength(0);
    intents.push(route,{kind:'mutate',changes:[{type:'createEntry',key:'new:0',values:{kind:'expense',date:'2026-10-23',month:'2026-10',title:'VPN',category:'软件服务',amountCents:1400,personalCents:1400,cashflows:[{accountId:'alipay',deltaCents:-1400}]}}]});
    const secondRequest={operationId:'vpn-bookkeeping-answer',text:'记账',history:[
      {role:'user' as const,text:'vpn14 支付宝'},
      {role:'assistant' as const,text:first.data.reply,outcome:first.data.conversationState},
    ]};
    const second=await controller.command(secondRequest);
    expect(second.ok).toBe(true);if(!second.ok)throw Error('failed');
    expect(second.data.conversationState).toEqual({domain:'ledger',phase:'saved'});
    const entries=ledger.snapshot().entries.filter(entry=>!entry.ruleKey);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({title:'VPN',date:'2026-10-23',amountCents:1400,personalCents:1400,cashflows:[{accountId:'alipay',deltaCents:-1400}]});
    for(const payload of payloads.slice(2)){
      expect(payload.messages.map(message=>message.role)).toEqual(['system','user','user','assistant','user']);
      expect(payload.messages.at(-3)?.content).toBe('vpn14 支付宝');
      expect(payload.messages.at(-2)?.content).toContain('这是记账还是安排日历事项？');
      expect(JSON.parse(payload.messages.at(-1)!.content)).toMatchObject({userCommand:'记账'});
    }
    expect(await controller.command(secondRequest)).toEqual(second);
    expect(payloads).toHaveLength(4);
    expect(ledger.snapshot().entries.filter(entry=>!entry.ruleKey)).toHaveLength(1);
  });

  it('saves unknown-account consumption, then patches that original on a short answer',async()=>{
    const {controller,ledger,intents,payloads}=setup([route,expense()]);
    const first=await controller.command({operationId:'lunch',text:'午饭20元'});
    expect(first.ok).toBe(true);if(!first.ok)throw Error('failed');
    expect(first.data.reply).toContain('用哪个账户');expect(first.data.mutationResult).toBeNull();
    expect(first.data.conversationState).toEqual({domain:'ledger',phase:'saved'});
    const entry=ledger.snapshot().entries.find(e=>e.title==='午饭')!;
    expect(entry.cashflows[0]?.accountId).toBeNull();expect(ledger.snapshot().summary.personalCents).toBe(2000);
    intents.push(route,{kind:'mutate',changes:[{type:'updateEntry',id:entry.id,expectedVersion:entry.version,patch:{cashflows:[{accountId:'alipay',deltaCents:-2000}]},note:'用户补充支付宝'}]});
    const second=await controller.command({operationId:'account-answer',text:'支付宝',history:[{role:'user',text:'午饭20元'},{role:'assistant',text:first.data.reply,outcome:first.data.conversationState}]});
    expect(second.ok).toBe(true);expect(ledger.snapshot().entries.filter(e=>e.title==='午饭')).toHaveLength(1);
    if(second.ok)expect(second.data.conversationState).toEqual({domain:'ledger',phase:'saved'});
    expect(ledger.snapshot().entries.find(e=>e.id===entry.id)).toMatchObject({version:2,personalCents:2000,cashflows:[{accountId:'alipay',deltaCents:-2000}],originalText:'午饭20元'});
    expect(payloads[1]!.messages[0]!.content).toContain('不能重复扣减');
  });
  it('distinguishes an unfinished ledger question from a saved transaction and does not replay a completed purchase on thanks',async()=>{
    const {controller,ledger,intents,payloads}=setup([route,{kind:'clarification',question:'VPN实际付了多少钱？'}]);
    const question=await controller.command({operationId:'vpn-missing-amount',text:'支付宝买了VPN，记账'});
    expect(question.ok).toBe(true);if(!question.ok)throw Error('failed');
    expect(question.data.conversationState).toEqual({domain:'ledger',phase:'clarification'});
    expect(ledger.snapshot().entries.filter(entry=>!entry.ruleKey)).toHaveLength(0);
    intents.push(route,expense('alipay'));
    const saved=await controller.command({operationId:'separate-lunch',text:'先不记VPN了，午饭20元支付宝'});
    expect(saved.ok).toBe(true);if(!saved.ok)throw Error('failed');
    expect(saved.data.conversationState).toEqual({domain:'ledger',phase:'saved'});
    intents.push({kind:'query',reply:'不客气'});
    const thanks=await controller.command({operationId:'thanks',text:'谢谢',history:[
      {role:'user',text:'先不记VPN了，午饭20元支付宝'},
      {role:'assistant',text:saved.data.reply,outcome:saved.data.conversationState},
    ]});
    expect(thanks.ok).toBe(true);if(!thanks.ok)throw Error('failed');
    expect(thanks.data.conversationState).toEqual({domain:'calendar',phase:'query'});
    expect(payloads).toHaveLength(5);
    expect(payloads.at(-1)!.messages.at(-2)?.content).toContain('saved');
    expect(ledger.snapshot().entries.filter(entry=>!entry.ruleKey)).toHaveLength(1);
  });
  it('does not send bookkeeping records on ordinary calendar requests',async()=>{
    const {ledger,controller,payloads}=setup([{kind:'query',reply:'没有课程'}]);
    ledger.mutate({operationId:'seed',expectedRevision:0,changes:[{type:'putEntry',expectedVersion:null,confirmDuplicate:false,note:'fixture',entry:LedgerEntryDraftSchema.parse({id:'private-entry',kind:'expense',date:'2026-10-22',month:'2026-10',title:'合成保密消费',category:'其他',amountCents:500,personalCents:500,cashflows:[{accountId:'alipay',deltaCents:-500}]})}]});
    expect((await controller.command({operationId:'calendar',text:'明天有什么课'})).ok).toBe(true);
    expect(payloads).toHaveLength(1);expect(JSON.stringify(payloads)).not.toContain('合成保密消费');
  });
  it('retries a commit whose controller receipt was interrupted without another model call or entry',async()=>{
    const {controller,ledger,payloads}=setup([route,expense('alipay')]);
    const real=ledger.mutate.bind(ledger);let didFail=false;
    vi.spyOn(ledger,'mutate').mockImplementation(input=>{const result=real(input);if(input.operationId.startsWith('ai-ledger:')&&!didFail){didFail=true;throw new WorkflowError('STORAGE','合成提交后中断');}return result;});
    const request={operationId:'retry-lunch',text:'午饭20元支付宝'};
    expect(await controller.command(request)).toMatchObject({ ok: false, error: { code: 'STORAGE', retryable: false } });
    expect(ledger.snapshot().entries.filter(e=>e.title==='午饭')).toHaveLength(1);
    expect((await controller.command(request)).ok).toBe(true);
    expect(payloads).toHaveLength(2);expect(ledger.snapshot().entries.filter(e=>e.title==='午饭')).toHaveLength(1);
  });
  it('rejects fabricated original references without writing partial records',async()=>{
    const {controller,ledger}=setup([route,{kind:'mutate',changes:[{type:'updateEntry',id:'not-provided',expectedVersion:1,patch:{title:'changed'},note:'fixture'}]}]);
    const before=ledger.snapshot().entries;
    const result=await controller.command({operationId:'bad-reference',text:'改一下午饭'});
    expect(result).toMatchObject({ok:false,error:{code:'AI_RESPONSE'}});
    expect(ledger.snapshot().entries.filter(e=>!e.ruleKey)).toEqual(before.filter(e=>!e.ruleKey));
  });
  it('queries complete local totals rather than trusting model arithmetic and reuses durable requests',async()=>{
    const {controller,ledger,payloads}=setup([route,expense(),route,{kind:'query',query:{month:'2026-10'},detail:'summary'}]);
    ledger.mutate({operationId:'configure-synthetic-allowance',expectedRevision:0,changes:[{type:'updateRules',rules:{...ledger.snapshot().rules,monthlyAllowance:{enabled:true,amountCents:100_000,accountId:null,startMonth:'2026-10'}},note:'Explicit synthetic allowance fixture'}]});
    await controller.command({operationId:'new-expense',text:'午饭20元'});
    const input={operationId:'summary',text:'这个月一共花了多少钱'};
    const result=await controller.command(input);expect(result.ok).toBe(true);
    if(result.ok){expect(result.data.reply).toContain('个人开销 ¥20.00');expect(result.data.reply).toContain('普通收入 ¥1000.00');expect(result.data.conversationState).toEqual({domain:'ledger',phase:'query'});}
    await controller.command(input);expect(payloads).toHaveLength(4);expect(ledger.snapshot().summary.personalCents).toBe(2000);
  });
  it('explains a visible historical month from the full ledger beyond the model entry window and includes later repayments without changing the ledger', async () => {
    const { controller, ledger, payloads } = setup([route, { kind: 'query', query: {}, detail: 'receivables' }]);
    const old = { date: '2026-09-02', month: '2026-09', createdAt: '2026-09-02T12:00:00+08:00', updatedAt: '2026-09-02T12:00:00+08:00' };
    importSynthetic(ledger, [
      syntheticEntry('old-advance', { ...old, title: '合成活动材料甲', amountCents: 54800, personalCents: 16000, cashflows: [{ accountId: 'alipay', deltaCents: -54800 }] }),
      syntheticEntry('settled-advance', { ...old, title: '合成活动材料乙', amountCents: 12000, personalCents: 2000, cashflows: [{ accountId: 'alipay', deltaCents: -12000 }] }),
      syntheticEntry('later-return', { kind: 'aa_return', title: '合成跨月返款甲', amountCents: 7600, personalCents: 0, cashflows: [{ accountId: 'wechat', deltaCents: 7600 }], relatedEntryIds: ['old-advance'], createdAt: '2026-10-20T12:00:00+08:00', updatedAt: '2026-10-20T12:00:00+08:00' }),
      syntheticEntry('settled-return', { kind: 'aa_return', title: '合成跨月返款乙', amountCents: 10000, personalCents: 0, cashflows: [{ accountId: 'wechat', deltaCents: 10000 }], relatedEntryIds: ['settled-advance'], createdAt: '2026-10-20T12:00:00+08:00', updatedAt: '2026-10-20T12:00:00+08:00' }),
      ...Array.from({ length: 55 }, (_, index) => syntheticEntry(`recent-${index}`)),
    ]);
    const before = ledger.snapshot('2026-09');
    const query = vi.spyOn(ledger, 'query');
    const input: CommandRequest = { operationId: 'historical-receivables', text: '这里待收回的约300块是哪来的', domain: 'ledger', ledgerView: { month: '2026-09', tab: 'flows' }, fromDate: '2026-10-23', toDate: '2026-10-23' };
    const result = await controller.command(input);
    expect(result.ok).toBe(true); if (!result.ok) throw Error('query failed');
    expect(query).toHaveBeenCalledWith({ month: '2026-09' });
    const routing = JSON.parse(payloads[0]!.messages.at(-1)!.content).context;
    expect(JSON.parse(payloads[0]!.messages[1]!.content).context.availableServices).toEqual({ ledger: true });
    expect(routing).toMatchObject({ currentLedgerView: input.ledgerView });
    expect(JSON.stringify(payloads[0])).not.toContain('合成活动材料甲');
    const context = JSON.parse(payloads[1]!.messages.at(-1)!.content).context;
    expect(context).toMatchObject({ now: at, currentView: input.ledgerView, defaultQueryMonth: '2026-09', summary: { month: '2026-09' } });
    expect(JSON.parse(payloads[1]!.messages[1]!.content).context.entries.some((entry: { id: string }) => entry.id === 'old-advance')).toBe(false);
    for (const evidence of ['合成活动材料甲', '548.00', '160.00', '76.00', '312.00', '合成活动材料乙', '已结清']) expect(result.data.reply).toContain(evidence);
    expect(result.data.reply).not.toContain('待收回 ¥300.00');
    expect(result.data.items).toEqual([]);
    expect(result.data.conversationState).toEqual({ domain: 'ledger', phase: 'query' });
    expect(ledger.snapshot('2026-09')).toEqual(before);
    expect(await controller.command(input)).toEqual(result);
    expect(payloads).toHaveLength(2);
    expect(ledger.snapshot('2026-09')).toEqual(before);
  });
  it.each([
    { query: { month: '2026-10' }, text: '查十月的待收回', title: '合成十月代垫', excluded: '合成九月代垫', cents: '20.00' },
    { query: { from: '2026-09-01', to: '2026-09-30' }, text: '查九月一日至三十日的待收回', title: '合成九月代垫', excluded: '合成十月代垫', cents: '10.00' },
  ])('lets an explicit query range override the visible month: $text', async ({ query, text, title, excluded, cents }) => {
    const { controller, ledger } = setup([route, { kind: 'query', query, detail: 'receivables' }]);
    importSynthetic(ledger, [
      syntheticEntry('sept', { date: '2026-09-12', month: '2026-09', title: '合成九月代垫', amountCents: 1000, personalCents: 0, cashflows: [{ accountId: 'alipay', deltaCents: -1000 }] }),
      syntheticEntry('oct', { title: '合成十月代垫', amountCents: 2000, personalCents: 0, cashflows: [{ accountId: 'alipay', deltaCents: -2000 }] }),
    ]);
    const queryCall = vi.spyOn(ledger, 'query');
    const result = await controller.command({ operationId: `explicit-${title}`, text, domain: 'ledger', ledgerView: { month: '2026-08', tab: 'flows' } });
    expect(result.ok).toBe(true); if (!result.ok) throw Error('query failed');
    expect(queryCall).toHaveBeenCalledWith(query);
    expect(result.data.reply).toContain(title); expect(result.data.reply).toContain(cents); expect(result.data.reply).not.toContain(excluded);
  });
  it('keeps a new expense on today while the user is browsing an earlier ledger month', async () => {
    const { controller, ledger, payloads } = setup([route, expense('alipay')]);
    const result = await controller.command({ operationId: 'today-from-history', text: '今天午饭20元支付宝', domain: 'ledger', ledgerView: { month: '2026-09', tab: 'flows' } });
    expect(result.ok).toBe(true);
    expect(ledger.snapshot().entries).toEqual([expect.objectContaining({ title: '午饭', date: '2026-10-23', month: '2026-10', amountCents: 2000 })]);
    expect(JSON.parse(payloads[1]!.messages.at(-1)!.content).context).toMatchObject({ now: at, defaultQueryMonth: '2026-09' });
    expect(ledger.snapshot('2026-09').summary.personalCents).toBe(0);
  });
  it('still answers a calendar question from the ledger page in one model call without sending bookkeeping records', async () => {
    const { controller, ledger, payloads } = setup([{ kind: 'query', reply: '合成课表查询', fromDate: '2026-10-24', toDate: '2026-10-24' }]);
    importSynthetic(ledger, [syntheticEntry('private-context', { title: '合成隐私账目' })]);
    const before = ledger.snapshot();
    const result = await controller.command({ operationId: 'calendar-on-ledger', text: '明天有什么课', domain: 'ledger', ledgerView: { month: '2026-09', tab: 'accounts' } });
    expect(result.ok).toBe(true); if (!result.ok) throw Error('query failed');
    expect(result.data.conversationState).toEqual({ domain: 'calendar', phase: 'query' });
    expect(payloads).toHaveLength(1);
    expect(JSON.stringify(payloads)).not.toContain('合成隐私账目');
    expect(ledger.snapshot()).toEqual(before);
  });
  it.each([
    { label: 'old client', context: {} },
    { label: 'cross-page query', context: { domain: 'calendar' as const, ledgerView: { month: '2026-09', tab: 'flows' as const } } },
  ])('defaults $label to the current month instead of an absent or stale ledger view', async ({ context }) => {
    const { controller, ledger, payloads } = setup([route, { kind: 'query', query: {}, detail: 'receivables' }]);
    importSynthetic(ledger, [syntheticEntry('current-advance', { title: '合成本月代垫', amountCents: 5000, personalCents: 0, cashflows: [{ accountId: 'alipay', deltaCents: -5000 }] })]);
    const queryCall = vi.spyOn(ledger, 'query');
    const result = await controller.command({ operationId: `current-month-${context.domain ?? 'legacy'}`, text: '我还有哪些代垫没收回', ...context });
    expect(result.ok).toBe(true); if (!result.ok) throw Error('query failed');
    expect(result.data.reply).toContain('合成本月代垫');
    expect(queryCall).toHaveBeenCalledTimes(1);
    const effectiveQuery = queryCall.mock.calls[0]![0];
    expect(effectiveQuery?.month ?? '2026-10').toBe('2026-10');
    const routing = JSON.parse(payloads[0]!.messages.at(-1)!.content).context;
    const ledgerView = JSON.parse(payloads[1]!.messages.at(-1)!.content).context;
    expect(routing.currentLedgerView == null).toBe(true);
    expect(ledgerView.currentView == null).toBe(true);
    expect(ledgerView.defaultQueryMonth).toBe('2026-10');
  });
});
