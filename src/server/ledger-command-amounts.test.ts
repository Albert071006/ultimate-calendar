import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ApiResult, CommandResult } from '../shared/contracts';
import type { LedgerSnapshot } from '../shared/ledger';
import { createRemoteService } from './service';

type Purchase = { title: string; cents: number; account: string; itemPriceEvidence?: { itemText: string; priceText: string } };
const game = { title: '星港三十夜', cents: 2480, account: 'alipay' };
const keyboard = { title: '云桨K37键盘', cents: 8990, account: 'wechat' };
const tickets = { title: '船票', cents: 3000, account: 'wechat' };
const multi = '买游戏星港三十夜24.80支付宝，船票三十元微信';
const topUp = { title: '林海画卷8充值', cents: 1600, account: 'wechat' };
const secondKeyboard = { title: '白榆K7键盘', cents: 4500, account: 'alipay' };
const adjacent = '林海画卷8充值16微信 买白榆K7键盘花45支付宝';
const shipping = [
  { title: '样书运费', cents: 1240, account: 'family' },
  { title: '样书运费', cents: 3600, account: 'alipay' },
];
const shippingText = '样书运费12.4亲情卡加36支付宝';
const unresolvedShipping = [
  { role: 'user', text: shippingText },
  { role: 'assistant', text: '已给出12.40元和36元，请确认每笔金额和对应项目。',
    outcome: { domain: 'ledger', phase: 'clarification' } },
];

describe('ledger amount checks through the shared command RPC', () => {
  it.each([
    { scenario: 'Chinese numeral inside a game title', text: '买游戏星港三十夜24.80支付宝', proposal: [game], save: true },
    { scenario: 'alphanumeric keyboard model', text: '买云桨K37键盘89.90微信', proposal: [keyboard], save: true },
    { scenario: 'game number immediately before a top-up', text: '云港物语6充值45支付宝', proposal: [{ title: '云港物语6充值', cents: 4500, account: 'alipay' }], save: true },
    { scenario: 'current top-up after an unsaved amount clarification', text: '流光棋局2充值10支付宝',
      history: [
        { role: 'user', text: '流光棋局2充值9.9支付宝' },
        { role: 'assistant', text: '这笔尚未保存，请确认金额是9.9元还是2元。', outcome: { domain: 'ledger', phase: 'clarification' } },
      ], proposal: [{ title: '流光棋局2充值', cents: 1000, account: 'alipay' }], save: true },
    { scenario: 'abbreviated title with quoted product and price', text: '微光轨道9充值36元微信', proposal: [{ title: '游戏充值', cents: 3600, account: 'wechat',
      itemPriceEvidence: { itemText: '微光轨道9', priceText: '36元' } }], save: true },
    { scenario: 'game number wrongly quoted as a price', text: '微光轨道9充值36元微信', proposal: [{ title: '游戏充值', cents: 900, account: 'wechat',
      itemPriceEvidence: { itemText: '微光轨道9', priceText: '9' } }], save: false },
    { scenario: 'both purchases, including the Chinese currency amount', text: multi, proposal: [game, tickets], save: true },
    { scenario: 'one purchase omitted', text: multi, proposal: [game], save: false },
    { scenario: 'adjacent purchases with separate wallets', text: adjacent, proposal: [topUp, secondKeyboard], save: true },
    { scenario: 'swapped wallets on adjacent purchases', text: adjacent, proposal: [{ ...topUp, account: secondKeyboard.account }, { ...secondKeyboard, account: topUp.account }], save: false },
    { scenario: 'swapped prices on adjacent purchases', text: adjacent, proposal: [{ ...topUp, cents: secondKeyboard.cents }, { ...secondKeyboard, cents: topUp.cents }], save: false },
    { scenario: 'game named without any purchase price', text: '用支付宝买游戏星港三十夜', proposal: [{ ...game, cents: 3000 }], save: false },
    { scenario: 'a shared expense title and an account following each price', text: shippingText, proposal: shipping, save: true },
    { scenario: 'the wallet amounts are right but the proposal is in reverse order', text: shippingText, proposal: [...shipping].reverse(), save: true },
    { scenario: 'affirmation continues an unsaved request with both wallet amounts', text: '对', history: unresolvedShipping,
      parserOnly: true, proposal: shipping, save: true },
    { scenario: 'the user identifies both items after two failed clarifications', text: '都是运费', history: [
      ...unresolvedShipping, { role: 'user', text: '对' }, unresolvedShipping[1]!,
    ], parserOnly: true, proposal: shipping, save: true },
    { scenario: 'agreeing does not authorize charging the wrong wallets', text: '对', history: unresolvedShipping, parserOnly: true,
      proposal: [{ ...shipping[0]!, account: 'alipay' }, { ...shipping[1]!, account: 'family' }], save: false },
  ])('$scenario', async ({ text, history, proposal, save, parserOnly }) => {
    const directory = mkdtempSync(join(tmpdir(), 'planner-amount-rpc-'));
    const changes = proposal.map(({ title, cents, account, itemPriceEvidence }: Purchase, index) => ({
      type: 'createEntry', key: `new:${index}`,
      ...(itemPriceEvidence ? { itemPriceEvidence } : {}),
      values: { kind: 'expense', date: '2026-09-18', month: '2026-09', title, category: '购物',
        amountCents: cents, personalCents: cents, cashflows: [{ accountId: account, deltaCents: -cents }] },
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
      expect(result.data.conversationState?.phase, result.data.reply).toBe(save ? 'saved' : 'clarification');
      expect(await service.rpc('command', command, 'test-device')).toEqual(result);
      expect(responses).toHaveLength(0);
      const after = await readLedger();
      if (save) {
        expect(after.revision).toBe(before.revision + 1);
        expect(after.entries).toMatchObject(changes.map(change => change.values));
        expect(after.summary.personalCents - before.summary.personalCents).toBe(proposal.reduce((sum, item) => sum + item.cents, 0));
        const familyPaid = proposal.filter(item => item.account === 'family').reduce((sum, item) => sum + item.cents, 0);
        expect(after.summary.familyUsageCents - before.summary.familyUsageCents).toBe(familyPaid);
      } else {
        expect(after).toEqual(before);
      }
    } finally {
      await service.close();
      const child = relative(tmpdir(), directory);
      if (!child || child.startsWith('..') || isAbsolute(child)) throw Error('Unexpected temporary ledger directory');
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
