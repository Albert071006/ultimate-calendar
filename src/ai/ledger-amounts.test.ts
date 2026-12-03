import { describe, expect, it } from 'vitest';
import { LedgerService } from '../ledger/service';
import { LedgerEntryDraftSchema, type LedgerMutationRequest } from '../shared/ledger';
import { amountsIn, ledgerAmountQuestion, ledgerItemAmountReader } from './ledger-amounts';
import { ledgerCashflowQuestion } from './ledger-cashflow-evidence';

const ledger = new LedgerService(':memory:');
const snapshot = ledger.snapshot('2026-01');
ledger.close();
function payment(cents: number, accountId = 'alipay', title = '合成消费'): LedgerMutationRequest['changes'][number] {
  const entry = LedgerEntryDraftSchema.parse({ id: 'synthetic-' + accountId, kind: 'expense', title, category: '其他',
    date: '2026-01-01', month: '2026-01', amountCents: cents, personalCents: cents, cashflows: [{ accountId, deltaCents: -cents }] });
  return { type: 'putEntry', entry, expectedVersion: null, note: '', confirmDuplicate: false };
}
const check = (text: string, cents: number) => ledgerAmountQuestion({ operationId: 'synthetic-check', text }, [payment(cents)], snapshot);
const statedCents = (text: string) => amountsIn(text).map(amount => amount.cents);

describe('original item names and their prices', () => {
  const request = (text: string) => ({ operationId: 'synthetic-named-price', text });
  const change = (cents: number, title: string) => payment(cents, 'alipay', title);
  const hint = (itemText: string, priceText: string) => new Map([['synthetic-alipay', { itemText, priceText }]]);

  it.each([
    ['星屿2充值9.9支付宝', '星屿2充值', 990],
    ['星屿2充值10支付宝', '星屿2', 1000],
    ['星屿２ １０元', '星屿2', 1000],
    ['付18元买《远航5：返程》', '远航5：返程', 1800],
    ['《岚湾4：下一站》6元', '岚湾4：下一站', 600],
    ['买墨湾三十夜花8块', '墨湾三十夜', 800],
    ['买霁云 QX7，实付26.50元', '霁云 QX7', 2650],
    ['买岚坂T47键盘89.90微信', '岚坂T47键盘', 8990],
    ['星屿2充值2元', '星屿2', 200],
    ['9.9买星屿2', '星屿2', 990],
    ['付款23元买2件霁云T6', '霁云T6', 2300],
  ] as const)('verifies the price in %s without a model dictionary', (text, title, cents) => {
    expect(ledgerAmountQuestion(request(text), [change(cents, title)], snapshot)).toBeUndefined();
    expect(ledgerAmountQuestion(request(text), [change(cents + 100, title)], snapshot)).toBeTruthy();
  });

  it('binds the amount to a quoted original item when the display title is a summary', () => {
    const text = request('晴港3充值16.75支付宝');
    const rows = [change(1675, '合成文娱支出')];
    expect(ledgerAmountQuestion(text, rows, snapshot, hint('晴港3', '16.75'))).toBeUndefined();
    for (const [item, price] of [['晴港', '3'], ['晴港3', '3'], ['晴港3', '6.75'], ['幻港3', '16.75']]) {
      expect(ledgerAmountQuestion(text, rows, snapshot, hint(item!, price!))).toBeTruthy();
    }
  });

  it.each(['虚构星城2远征', '群岛2049续章2'])('accepts embedded numbers in an original item quote: %s', item => {
    const text = request('购买' + item + '实付36.5元');
    const rows = [change(3650, '合成商品')];
    expect(ledgerAmountQuestion(text, rows, snapshot, hint(item, '36.5元'))).toBeUndefined();
  });

  it('does not reuse a prior pending price for a newly named product', () => {
    const history = [{ role: 'user' as const, text: '合成铅笔23元' }, { role: 'assistant' as const,
      text: '用哪个账户？', outcome: { domain: 'ledger' as const, phase: 'clarification' as const } }];
    for (const name of ['云岚7', '月湾三十夜', '幻云笔刷']) {
      expect(ledgerAmountQuestion({ ...request('买' + name), history }, [change(2300, name)], snapshot)).toContain('实际金额');
    }
  });

  it.each(['合成午饭', '云岚2'])('allows the item name %s to answer an explicit question about the purchase', name => {
    const history = [{ role: 'user' as const, text: '微信付了20' }, { role: 'assistant' as const,
      text: '买的什么？', outcome: { domain: 'ledger' as const, phase: 'clarification' as const } }];
    const rows = [payment(2000, 'wechat', name)];
    expect(ledgerAmountQuestion({ ...request(name), history }, rows, snapshot)).toBeUndefined();
    expect(ledgerAmountQuestion({ ...request('另外买了' + name), history }, rows, snapshot)).toContain('实际金额');
  });

  it.each(['微信买星桥三十夜', '买星桥3', '买霁云T7'])('cannot pay with the number in the name: %s', text => {
    const name = text.split('买')[1]!;
    for (const cents of [300, 700, 3000, 8800]) {
      expect(ledgerAmountQuestion(request(text), [change(cents, name)], snapshot)).toContain('实际金额');
      expect(ledgerAmountQuestion(request(text), [change(cents, '合成购买')], snapshot, hint(name, String(cents / 100)))).toContain('实际金额');
    }
  });

  it('keeps real payments copied into titles and rejects swallowing an additional purchased item', () => {
    expect(ledgerAmountQuestion(request('合成餐实付20元'), [change(2000, '合成餐实付20元')], snapshot)).toBeUndefined();
    for (const [text, title] of [
      ['午间餐20晚间餐30', '午间餐20晚间餐'],
      ['午间餐20，晚间餐30', '午间餐20'],
      ['札记实付20另买封套30', '札记实付20另买封套'],
      ['购入墨盒18元，水彩30元', '购入墨盒18元'],
    ]) expect(ledgerAmountQuestion(request(text!), [change(3000, title!)], snapshot)).toBeTruthy();
    expect(ledgerAmountQuestion(request('远星28实付9元'), [change(900, '远星2')], snapshot)).toBeTruthy();
    const merged = request('合成点心8微信画材实付20支付宝');
    expect(ledgerAmountQuestion(merged, [change(2000, '合成消费')], snapshot, hint('合成点心8微信画材', '20'))).toBeTruthy();
  });

  it('matches items, real prices and their accounts in a compact list', () => {
    const text = '墨湾4充值17微信 霁云8充值26支付宝';
    const rows = [payment(2600, 'alipay', '霁云8'), payment(1700, 'wechat', '墨湾4')];
    expect(ledgerItemAmountReader(rows)(text).map(a => [a.cents, a.between]))
      .toEqual([[1700, '墨湾4充值'], [2600, '微信 霁云8充值']]);
    expect(ledgerAmountQuestion(request(text), rows, snapshot)).toBeUndefined();
    expect(ledgerAmountQuestion(request(text), rows.slice(0, 1), snapshot)).toBeTruthy();
    const swapped = [payment(1700, 'alipay', '霁云8'), payment(2600, 'wechat', '墨湾4')];
    expect(ledgerAmountQuestion(request(text), swapped, snapshot)).toBeTruthy();
    const other = request('墨湾4充值17；霁云8充值26');
    const summaries = [payment(1700, 'alipay', '合成首单'), payment(2600, 'wechat', '合成次单')];
    const crossed = new Map([
      ['synthetic-alipay', { itemText: '霁云8', priceText: '17' }],
      ['synthetic-wechat', { itemText: '墨湾4', priceText: '26' }],
    ]);
    expect(ledgerAmountQuestion(other, summaries, snapshot, crossed)).toBeTruthy();
    const misleading = new Map([
      ['synthetic-alipay', { itemText: '墨湾4', priceText: '17' }],
      ['synthetic-wechat', { itemText: '霁云8', priceText: '26' }],
    ]);
    expect(ledgerAmountQuestion(other, swapped, snapshot, misleading)).toBeTruthy();
  });
});

describe('device numbers in user-stated amounts', () => {
  it.each([
    'iPhone 17', 'iPhone17', 'iPhone 17 Pro Max', 'iPhone 16e', 'iPhone SE 3', 'iPad Air 6', 'iPad Pro 11',
    'iPad mini 7', 'MacBook Pro 14', 'MacBook Air 15', 'AirPods Pro 2', 'AirPods 4', 'Apple Watch S10',
    'Apple Watch Ultra 2', 'M4', 'M3 Pro', 'Mate 70', 'Mate70 Pro', 'Pura 70', 'Nova 13', 'Redmi K80',
    '红米K80', '红米Note 14', 'Galaxy S25', 'Galaxy S25 Ultra', 'Galaxy Z Fold 6', 'Galaxy Z Flip 6',
    'Pixel 9', 'OnePlus 13', '一加13', 'Find X8', 'Reno 13', 'Magic 7', 'iQOO 13', 'Neo 10', '真我GT7',
    'Turbo 4', 'Ace 5', 'vivo X200', 'Switch 2', 'PS5', 'RTX 5070', 'RTX5080', 'GTX 1660', 'ThinkPad X1',
    'Surface Pro 11', 'Pocket 3', 'Osmo Action 5', 'XM5', 'WH-1000XM5', 'A7M4', 'gALAXy-Z-fold-6',
    '华为Mate70', '荣耀Magic7', '三星S25', '索尼XM5', '苹果17ProMax', '小米15 ultra', '魅族21版',
    'Apple-Watch-Series-10', '华为P60', '荣耀X60', 'Redmi13', 'OPPOReno13', 'iQOONeo10',
    '苹果17 Plus', '苹果17 Air', '小米15 Mini', '小米15 SE', '三星15 FE', '魅族21e',
    '华为15代', '三星17手机壳', '回收联想15', '大疆3机身', '索尼7镜头', '荣耀17换屏', '苹果17换电池',
    '小米15贴膜', '魅族21维修', '苹果17置换', '小米15主板', '出二手苹果17', '苹果17 256G', '小米15 16+512',
    '8+128', '12+256', '16+512', '16+1T', '16GB+512GB', '12 GB + 256 GB', '256G', '512G',
    '1T', '2T', '5G', '4G', '256MB', '1TB', '5000mAh', '120Hz', '65W', '6.7寸', '11英寸',
    '第3代', '42mm', '15cm', '500ml', '250mL', '2号线', 'iOS 18', 'Android 15', 'Win11',
    'Wi-Fi 7', 'WiFi 7', 'USB4', 'USB 3.2', '蓝牙5.4',
  ])('keeps %s out of the amounts even when a price follows', device => {
    expect(statedCents(device)).toEqual([]);
    expect(statedCents(device + ' 实付68支付宝')).toEqual([6800]);
  });

  it.each([
    ['KFC35', 3500], ['KFC 35', 3500], ['Steam68', 6800], ['Steam 68', 6800], ['AA50', 5000],
    ['AA 50', 5000], ['VPN30', 3000], ['iCloud6', 600], ['ChatGPT140', 14000], ['Netflix35', 3500],
    ['App Store 18', 1800], ['卖iPhone 3387到支付宝', 338700], ['买iPhone3387支付宝', 338700],
    ['iPhone 17.5', 1750], ['买苹果15微信', 1500], ['买小米15支付宝', 1500], ['iPhone 17元', 1700],
    ['卖二手苹果17块', 1700], ['iPhone 17圆', 1700], ['Mate70角', 700], ['PS5毛', 50],
    ['iPhone17分', 17], ['小米手机15万', 15000000], ['Switch 2千', 200000], ['AirPods 4百', 40000],
    ['iPhone ¥17', 1700], ['苹果￥17代', 1700], ['手机人民币256GB', 25600], ['iPhone17元5角', 1750],
    ['￥17号线', 1700], ['数据线2元 5G模块', 200], ['买苹果15代付', 1500], ['二手iPhone 3,387', 338700],
    ['iPhone17卖二手3387到支付宝', 338700],
  ] as const)('retains the stated price in %s', (text, cents) => {
    expect(statedCents(text)).toEqual([cents]);
    expect(check(text, cents)).toBeUndefined();
  });

  it.each(['买了iPhone17', '卖了Mate70', 'iPhone 17 Pro 256G'])('asks for the missing price in %s', text => {
    expect(statedCents(text)).toEqual([]);
    for (const cents of [1700, 599900]) {
      const change = payment(cents, 'alipay', '合成手机 ' + cents / 100 + '元');
      if (change.type !== 'putEntry') throw new Error('Expected a payment');
      change.entry.note = '实付' + cents / 100 + '元';
      expect(ledgerAmountQuestion({ operationId: 'synthetic-missing', text }, [change], snapshot)).toContain('没有说明实际金额');
    }
  });

  it('keeps ambiguous brand context local to its clause', () => {
    expect(statedCents('回收苹果17实收800，买小米15微信')).toEqual([80000, 1500]);
  });

  it.each([['8+128元', 12800], ['¥8+128', 12800], ['午餐8+28', 2800]] as const)('keeps both payments in %s', (text, second) => {
    expect(statedCents(text)).toEqual([800, second]);
    expect(check(text, 800)).toBeTruthy();
  });

  it('requires the stated resale price and an actual RMB amount for a foreign price', () => {
    expect(check('iPhone17卖二手3387到支付宝', 1700)).toBeTruthy();
    expect(check('iPhone17卖二手3387美元到支付宝', 338700)).toContain('人民币');
  });

  it('keeps the model names available to identify purchases within a clause', () => {
    const request = { operationId: 'synthetic-model-titles', text: 'iPhone17贴膜80 Mate70贴膜60' };
    const first = payment(8000, 'alipay', 'iPhone17贴膜');
    const second = payment(6000, 'wechat', 'Mate70贴膜');
    expect(ledgerAmountQuestion(request, [second, first], snapshot)).toBeUndefined();
    expect(ledgerAmountQuestion(request, [payment(6000, 'alipay', 'iPhone17贴膜'),
      payment(8000, 'wechat', 'Mate70贴膜')], snapshot)).toBeTruthy();
  });

  it.each(['微信买iPhone17花80支付宝买Mate70花60', 'iPhone17花80微信 Mate70花60支付宝'])(
    'binds the two prices to their wallets in %s', text => {
      const request = { operationId: 'synthetic-wallets', text };
      const correct = [payment(6000, 'alipay'), payment(8000, 'wechat')];
      const swapped = [payment(8000, 'alipay'), payment(6000, 'wechat')];
      expect(ledgerAmountQuestion(request, correct, snapshot)).toBeUndefined();
      expect(ledgerAmountQuestion(request, correct.slice(1), snapshot)).toBeTruthy();
      expect(ledgerCashflowQuestion(request, correct, snapshot)).toBeUndefined();
      expect(ledgerCashflowQuestion(request, swapped, snapshot)).toBeTruthy();
    });
});

describe('user-stated ledger amounts', () => {
  const freight = (cents: number, account: string, id = account) => {
    const row = payment(cents, account, '合成配送');
    if (row.type !== 'putEntry') throw new Error('Expected a payment');
    row.entry.id = 'synthetic-shipment-' + id;
    return row;
  };
  it.each(['合成配送12.6亲情卡加43支付宝', '合成配送43支付宝加12.6亲情卡', '合成配送亲情卡12.6加支付宝43'])(
    'binds each wallet independently of the common title in %s', text => {
      const request = { operationId: 'synthetic-shared-title', text };
      const correct = [freight(1260, 'family'), freight(4300, 'alipay')];
      for (const rows of [correct, [...correct].reverse()]) {
        expect(ledgerAmountQuestion(request, rows, snapshot)).toBeUndefined();
        expect(ledgerCashflowQuestion(request, rows, snapshot)).toBeUndefined();
      }
      const swapped = [freight(4300, 'family'), freight(1260, 'alipay')];
      const question = ledgerAmountQuestion(request, swapped, snapshot);
      expect(question).toContain(text);
      expect(question).toContain('¥43.00（亲情卡）');
      expect(question).toContain('¥12.60（支付宝余额）');
      expect(ledgerCashflowQuestion(request, swapped, snapshot)).toBeTruthy();
      expect(ledgerAmountQuestion(request, correct.slice(1), snapshot)).toBeTruthy();
      expect(ledgerAmountQuestion(request, [freight(1260, 'family'), freight(4400, 'alipay')], snapshot)).toBeTruthy();
    });
  it('keeps the priced request during confirmation and a shared-title clarification', () => {
    const clarification = { role: 'assistant' as const, text: '请确认对应项目', outcome: { domain: 'ledger' as const, phase: 'clarification' as const } };
    const request = { operationId: 'synthetic-freight-follow-up', text: '都是合成配送', history: [
      { role: 'user' as const, text: '合成配送12.6亲情卡加43支付宝' }, clarification, { role: 'user' as const, text: '对' }, clarification,
    ] };
    const rows = [freight(4300, 'alipay'), freight(1260, 'family')];
    expect(ledgerAmountQuestion(request, rows, snapshot)).toBeUndefined();
    expect(ledgerCashflowQuestion(request, rows, snapshot)).toBeUndefined();
  });
  it.each(['合成配送18亲情卡加18支付宝', '合成配送18亲情卡，18支付宝'])('uses each equal-priced occurrence once in %s', text => {
    const request = { operationId: 'synthetic-equal-freight', text };
    const correct = [freight(1800, 'alipay'), freight(1800, 'family')];
    expect(ledgerAmountQuestion(request, correct, snapshot)).toBeUndefined();
    expect(ledgerCashflowQuestion(request, correct, snapshot)).toBeUndefined();
    const sameWallet = [freight(1800, 'family', 'first'), freight(1800, 'family', 'second')];
    expect(ledgerCashflowQuestion(request, sameWallet, snapshot)).toBeTruthy();
    expect(ledgerAmountQuestion(request, correct.slice(1), snapshot)).toBeTruthy();
  });
  it.each([false, true])('checks each cashflow of a single split charge (swapped=%s)', swapped => {
    const request = { operationId: 'synthetic-split-freight', text: '合成配送12.6亲情卡加43支付宝' };
    const row = freight(5560, 'family');
    row.entry.cashflows = [{ accountId: 'alipay', deltaCents: swapped ? -1260 : -4300 }, { accountId: 'family', deltaCents: swapped ? -4300 : -1260 }];
    expect(!!ledgerAmountQuestion(request, [row], snapshot)).toBe(swapped);
    expect(!!ledgerCashflowQuestion(request, [row], snapshot)).toBe(swapped);
  });
  it.each([
    ['合成费用1万到支付宝', 1000000], ['合成费用2万3千', 2300000], ['合成付款三块五', 350],
    ['合成付款一元五角二分', 152], ['合成付款一千二', 120000], ['合成付款一千零二', 100200],
    ['合成付款1,234.19元', 123419], ['11月2日18点30分用尾号2345的银行卡付款73.16', 7316],
    ['原价80优惠10，实付70', 7000], ['原价80优惠10', 7000], ['10美元，折合人民币72.36', 7236],
  ] as const)('keeps exact units independently of the AI (%s)', (text, cents) => {
    expect(check(text, cents)).toBeUndefined();
    expect(check(text, 100)).toBeTruthy();
  });
  it('asks for the actual RMB amount when only foreign currency, a list price, or an identifier is stated', () => {
    for (const text of ['支付12美元', '合成消费原价90元', '合成消费用尾号2345的银行卡']) expect(check(text, 1200)).toBeTruthy();
  });
  it.each([false, true])('matches a split payment to its actual accounts (swapped=%s)', swapped => {
    const change = payment(10000);
    if (change.type !== 'putEntry') throw new Error('Expected a payment');
    change.entry.cashflows = [{ accountId: 'alipay', deltaCents: swapped ? -2000 : -8000 }, { accountId: 'wechat', deltaCents: swapped ? -8000 : -2000 }];
    for (const text of ['合成消费实付100元，微信20元，支付宝80元', 'iPhone17换屏实付100元，微信20元支付宝80元']) {
      const request = { operationId: 'synthetic-split', text };
      expect(!!ledgerAmountQuestion(request, [change], snapshot)).toBe(swapped);
      expect(!!ledgerCashflowQuestion(request, [change], snapshot)).toBe(swapped);
    }
  });
  it('checks separate payments even when one uses the words 实付', () => {
    expect(check('合成午饭实付20，合成晚饭30', 2000)).toBeTruthy();
  });
  it('ties each amount to its uniquely named account even when proposal order changes', () => {
    const request = { operationId: 'synthetic-batch', text: '第一项支出19元微信，第二项支出23元支付宝' };
    expect(ledgerAmountQuestion(request, [payment(2300), payment(1900, 'wechat')], snapshot)).toBeUndefined();
    expect(ledgerAmountQuestion(request, [payment(1900), payment(2300, 'wechat')], snapshot)).toBeTruthy();
  });
  it.each(['早餐微信10元晚餐20元', '10元早餐20元晚餐'])('checks the amount of each named purchase in one clause: %s', text => {
    const request = { operationId: 'synthetic-title-per-amount', text };
    expect(ledgerAmountQuestion(request, [payment(2000, 'alipay', '晚餐'), payment(1000, 'wechat', '早餐')], snapshot)).toBeUndefined();
    expect(ledgerAmountQuestion(request, [payment(1000, 'alipay', '晚餐'), payment(2000, 'wechat', '早餐')], snapshot)).toBeTruthy();
  });
});
