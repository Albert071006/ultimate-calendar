import { describe, expect, it } from 'vitest';
import { LedgerService } from '../ledger/service';
import { LedgerEntryDraftSchema, type LedgerMutationRequest } from '../shared/ledger';
import { amountsIn, ledgerAmountQuestion } from './ledger-amounts';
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
