import { describe, expect, it } from 'vitest';
import type { CommandRequest } from '../shared/contracts';
import { isExplicitLedgerWrite } from './ledger-write-guard';

const request = (text: string): CommandRequest => ({ operationId: 'synthetic-write-guard', text });
const pending: CommandRequest['history'] = [
  { role: 'user', text: '合成社团报销27.8到微信' },
  { role: 'assistant', text: '请确认要冲减哪些消费。', outcome: { domain: 'ledger', phase: 'clarification' } },
];

describe('ledger write guard', () => {
  it.each([
    '合成社团报销27.8到微信', '退款12.50到支付宝', '商家退了4块', '退回二十元', '同学AA返我15', '朋友返款30元',
    '还给朋友50元', '归还借款200支付宝', '借给同学60微信', '借入400元', '今天收回了30块', '收回借款三十元',
    '从微信转到银行卡80元', '转入现金200元', '饭卡充值20', '帮我记一笔面包8块', '咖啡18元帮我记账',
    '到账45元', '材料费8.2到银行卡', '退款10元到微信余额', '核对微信余额为300元', '把那笔记成交通，更正分类',
    '上笔账户改成微信', '分类改为办公', '作废那笔账', '删除重复账目', '把上一笔删掉',
  ])('recognizes %s', text => expect(isExplicitLedgerWrite(request(text))).toBe(true));

  it.each([
    '报销了多少', '学生会花了多少', '看看退款明细', '待收回还有多少', '查询微信余额', '上个月转了多少',
    '20元报销了吗？', '报销20元到账了吗', '帮我查那笔20元退款', '查一下上月退款20元', '查下充值100元',
    '查查20元退款', '看一下还款100元', '看下报销20元', '列出合成项目30元的报销', '统计10月归还借款200元',
    '汇总微信50元转账', '这笔退款20元哪来的', '为什么报销了20元', '20元退款算在哪', '待收回的20元',
    '待还200元的借款', '微信余额还剩200元', '还欠银行200元', '10月总共花了200元', '报销走什么流程?',
    '不要记账，退款20元', '报销10月23日的材料费', '今天报销没说金额', '材料型号 iPhone 14 退款',
    '退款2026-10-23 12:30', '尾号1234退款', '订单号：AB-123退款', '单号123退款', '编号456退款',
    '上周20元退款流水', '100元还款记录', '微信余额', '上个月报销了几笔', '上周20元退款进度',
  ])('leaves %s out of the guard', text => expect(isExplicitLedgerWrite(request(text))).toBe(false));

  it.each(['是', '微信', '把今天打印4.5也算上，三笔全额冲减'])('uses the immediately pending ledger write for %s', text => {
    expect(isExplicitLedgerWrite({ ...request(text), history: pending })).toBe(true);
  });

  it('combines an amount answer with a pending write action', () => {
    const history: CommandRequest['history'] = [
      { role: 'user', text: '把合成交通费报销到微信' },
      { role: 'assistant', text: '实际到账多少？', outcome: { domain: 'ledger', phase: 'clarification' } },
    ];
    expect(isExplicitLedgerWrite({ ...request('27.8'), history })).toBe(true);
  });

  it.each(['saved', 'query', 'preview'] as const)('does not inherit a write through a %s reply', phase => {
    const history: CommandRequest['history'] = [pending[0]!, { ...pending[1]!, outcome: { domain: 'ledger', phase } }];
    expect(isExplicitLedgerWrite({ ...request('把今天打印4.5也算上，三笔全额冲减'), history })).toBe(false);
  });

  it('gives a new read-only intent precedence over the pending write', () => {
    expect(isExplicitLedgerWrite({ ...request('看看退款明细'), history: pending })).toBe(false);
    expect(isExplicitLedgerWrite({ ...request('微信余额'), history: pending })).toBe(false);
    expect(isExplicitLedgerWrite({ ...request('解释附件里的退款20元'), history: pending,
      documents: [{ label: '合成.txt', text: '退款20元' }] })).toBe(false);
  });

  it('never treats assistant suggestions or a read-only clarification as write evidence', () => {
    const history: CommandRequest['history'] = [...pending,
      { role: 'user', text: '查询微信余额' },
      { role: 'assistant', text: '是要记报销20元吗？', outcome: { domain: 'ledger', phase: 'clarification' } },
    ];
    expect(isExplicitLedgerWrite({ ...request('是'), history })).toBe(false);
  });
});
