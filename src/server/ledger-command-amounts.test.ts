import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ApiResult, CommandResult } from '../shared/contracts';
import type { LedgerSnapshot } from '../shared/ledger';
import { createRemoteService } from './service';

type Purchase = { title: string; cents: number; account: string; sale?: boolean };
const lego = { title: '乐高', cents: 441800, account: 'alipay' };
const game = { title: '星港三十夜', cents: 2480, account: 'alipay' };
const keyboard = { title: '云桨K37键盘', cents: 8990, account: 'wechat' };
const tickets = { title: '船票', cents: 3000, account: 'wechat' };
const multi = '买游戏星港三十夜24.80支付宝，船票三十元微信';
const topUp = { title: '林海画卷8充值', cents: 1600, account: 'wechat' };
const secondKeyboard = { title: '白榆K7键盘', cents: 4500, account: 'alipay' };
const adjacent = '林海画卷8充值16微信 买白榆K7键盘花45支付宝';
const shipping = [
  { title: '样书邮费', cents: 1240, account: 'family' },
  { title: '样书邮费', cents: 3600, account: 'alipay' },
];
const shippingText = '样书邮费12.4亲情卡加36支付宝';
const unresolvedShipping = [
  { role: 'user', text: shippingText },
  { role: 'assistant', text: '已给出12.40元和36元，请确认每笔金额和对应项目。',
    outcome: { domain: 'ledger', phase: 'clarification' } },
];

describe('structured ledger writes through the shared command RPC', () => {
  it.each([
    { scenario: 'compact purchase', text: '乐高4418支付宝', proposal: [lego] },
    { scenario: 'digits retained in title', text: '乐高4418支付宝', proposal: [{ ...lego, title: '乐高4418' }] },
    ...['金额', '保存账目'].map(text => ({ scenario: 'continue with ' + text, text, parserOnly: true, proposal: [lego],
      history: [{ role: 'user', text: '乐高4418支付宝' },
        { role: 'assistant', text: '4418是金额吗？', outcome: { domain: 'ledger', phase: 'clarification' } }] })),
    { scenario: 'asset sale', text: 'iPhone17卖二手3387到支付宝', proposal: [{ title: 'iPhone17', cents: 338700, account: 'alipay', sale: true }] },
    { scenario: 'decimal top-up', text: '星屿2充值9.9支付宝', proposal: [{ title: '星屿2充值', cents: 990, account: 'alipay' }] },
    { scenario: 'abbreviated title', text: '微光轨道9充值36元微信', proposal: [{ title: '游戏充值', cents: 3600, account: 'wechat' }] },
    { scenario: 'Chinese numeral inside a game title', text: '买游戏星港三十夜24.80支付宝', proposal: [game] },
    { scenario: 'alphanumeric keyboard model', text: '买云桨K37键盘89.90微信', proposal: [keyboard] },
    { scenario: 'game number immediately before a top-up', text: '云港物语6充值45支付宝', proposal: [{ title: '云港物语6充值', cents: 4500, account: 'alipay' }] },
    { scenario: 'current top-up after an unsaved amount clarification', text: '流光棋局2充值10支付宝',
      history: [
        { role: 'user', text: '流光棋局2充值9.9支付宝' },
        { role: 'assistant', text: '这笔尚未保存，请确认金额是9.9元还是2元。', outcome: { domain: 'ledger', phase: 'clarification' } },
      ], proposal: [{ title: '流光棋局2充值', cents: 1000, account: 'alipay' }] },
    { scenario: 'both purchases, including the Chinese currency amount', text: multi, proposal: [game, tickets] },
    { scenario: 'adjacent purchases with separate wallets', text: adjacent, proposal: [topUp, secondKeyboard] },
    { scenario: 'a shared expense title and an account following each price', text: shippingText, proposal: shipping },
    { scenario: 'the wallet amounts are right but the proposal is in reverse order', text: shippingText, proposal: [...shipping].reverse() },
    { scenario: 'affirmation continues an unsaved request with both wallet amounts', text: '对', history: unresolvedShipping,
      parserOnly: true, proposal: shipping },
    { scenario: 'the user identifies both items after two failed clarifications', text: '都是邮费', history: [
      ...unresolvedShipping, { role: 'user', text: '对' }, unresolvedShipping[1]!,
    ], parserOnly: true, proposal: shipping },
  ])('$scenario', async scenario => {
    const { text, history, proposal } = scenario;
    const parserOnly = 'parserOnly' in scenario && scenario.parserOnly;
    const directory = mkdtempSync(join(tmpdir(), 'planner-amount-rpc-'));
    const changes = proposal.map(({ title, cents, account, sale }: Purchase, index) => ({
      type: 'createEntry', key: `new:${index}`,
      values: { kind: sale ? 'asset_sale' : 'expense', date: '2026-09-18', month: '2026-09', title, category: sale ? '资产变现' : '购物',
        amountCents: cents, personalCents: sale ? 0 : cents, assetSaleCents: sale ? cents : 0,
        cashflows: [{ accountId: account, deltaCents: sale ? cents : -cents }] },
    }));
    const responses = [...(parserOnly ? [] : [{ kind: 'ledger', reply: '记账' }]), { kind: 'mutate', changes }];
    const service = createRemoteService({
      dataDirectory: join(directory, 'data'), backupDirectory: join(directory, 'backups'),
      getApiKey: async () => 'synthetic-key', scheduleMonthlyAllowance: false,
      controller: { fetch: async () => {
        const response = responses.shift();
        if (!response) throw Error('Unexpected model call');
        return Response.json({ choices: [{ message: { content: JSON.stringify(response) }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } });
      } },
    });
    try {
      const identity = service.state.identity();
      const readLedger = async () => {
        const result = await service.rpc('ledgerSnapshot', { requestId: 'read-ledger', identity, input: { month: '2026-09' } }, 'test-device') as ApiResult<LedgerSnapshot>;
        if (!result.ok) throw Error(result.error.message);
        return result.data;
      };
      const before = await readLedger();
      const command = { requestId: 'save-purchase', identity, input: { operationId: 'record-purchase', text, history } };
      const result = await service.rpc('command', command, 'test-device') as ApiResult<CommandResult>;
      if (!result.ok) throw Error(result.error.message);
      expect(result.data.conversationState?.phase, result.data.reply).toBe('saved');
      expect(await service.rpc('command', command, 'test-device')).toEqual(result);
      expect(responses).toHaveLength(0);
      const after = await readLedger();
      expect(after.revision).toBe(before.revision + 1);
      expect(after.entries).toMatchObject(changes.map(change => change.values));
      expect(after.summary.personalCents - before.summary.personalCents).toBe(changes.reduce((sum, item) => sum + item.values.personalCents, 0));
      const familyPaid = proposal.filter(item => item.account === 'family').reduce((sum, item) => sum + item.cents, 0);
      expect(after.summary.familyUsageCents - before.summary.familyUsageCents).toBe(familyPaid);
    } finally {
      await service.close();
      const child = relative(tmpdir(), directory);
      if (!child || child.startsWith('..') || isAbsolute(child)) throw Error('Unexpected temporary ledger directory');
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
