import { ledgerEvidenceHistory, readOnlyAttachmentTurn } from '../shared/command-attachments';
import { isLedgerClarificationAnswer } from '../shared/command-continuation';
import type { CommandRequest } from '../shared/contracts';

const readOnly = /[?？]|多少|还剩|还欠|查询|查一下|查下|查查|查看|查账|(?:^|帮我|请|给我)查|看看|看一下|看下|列出|明细|详情|统计|汇总|哪来的|为什么|怎么|如何|算在哪|待收回|待还|总共花了|(?:有|共|了)几笔|(?:还款|退款|报销)进度|是否|有没有|是不是|(?:吗|了没)[。！!\s]*$/;
const edit = /更正|改成|改为|作废|删除|删掉|(?:修改|改一下|改下)(?:这|那|原|上|账)/;
const book = /记一笔|记[账帐]|记一下|入账/;
const movement = /报销|退款|退了|退回|退到|返款|返了|AA\s*返|还给|还了|还钱|还款|归还|借给|借入|借出|借了|收回|转账|转到|转入|充值|到账|到微信|到支付宝|到银行卡/i;
const balance = /余额核对|核对.{0,12}余额/;
const declinesWrite = /(?:别|不要|不用|取消|先不|暂不)(?:再|给我|帮我)?(?:记[账帐]|登记|入账|保存|报销|退款|还款|转账|充值|更正|作废|删除)|^(?:算了|不用了|取消|不记了|先不|停止)/;
const write = (text: string) => book.test(text) || balance.test(text) || movement.test(text);
const isReadOnly = (text: string) => readOnly.test(text) ||
  (/(?:余额|流水|记录|账单)[。！!\s]*$/.test(text) && !book.test(text) && !balance.test(text) && !edit.test(text) &&
    !/到(?:微信|支付宝|银行卡)余额[。！!\s]*$/.test(text));

function hasAmountHint(text: string): boolean {
  const rest = text
    .replace(/(?:\d{4}[-/年])?\d{1,2}[-/月]\d{1,2}[日号]?|\d{1,2}[:：]\d{2}(?:[:：]\d{2})?/g, ' ')
    .replace(/(?:型号|尾号|编号|订单号|单号)\s*[:：]?\s*(?:[a-z]+\s*)?[a-z\d-]+/gi, ' ');
  return /\d|[零一二两三四五六七八九十百千万亿]+(?:元|块|角|毛|分)/.test(rest);
}

/** Only intercept a mistaken query when the user gave affirmative write evidence. */
export function isExplicitLedgerWrite(request: CommandRequest): boolean {
  const text = request.text.trim();
  if (!text || isReadOnly(text) || declinesWrite.test(text) || readOnlyAttachmentTurn(request)) return false;
  let hasWrite = write(text), hasAmount = hasAmountHint(text);
  if (edit.test(text) || (hasWrite && hasAmount)) return true;

  const pending = ledgerEvidenceHistory(request);
  if (pending.at(-1)?.outcome?.domain !== 'ledger' ||
      !(hasWrite || isLedgerClarificationAnswer(request) || /也(?:一起)?算上|全额冲减/.test(text))) return false;
  for (let index = pending.length - 2; index >= 0; index -= 2) {
    const user = pending[index]!;
    if (pending[index + 1]?.outcome?.ledgerQueryChoices || isReadOnly(user.text) || declinesWrite.test(user.text)) break;
    if (edit.test(user.text)) return true;
    hasWrite ||= write(user.text);
    hasAmount ||= hasAmountHint(user.text);
    if (hasWrite && hasAmount) return true;
  }
  return false;
}
