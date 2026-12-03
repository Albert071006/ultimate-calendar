import type { LedgerMutationRequest } from '../shared/ledger';
import type { LedgerItemPriceEvidence } from '../shared/ledger-command';

export type ItemPrices = ReadonlyMap<string, LedgerItemPriceEvidence>;
type Occurrence = { start: number; end: number; cents: number; currency: boolean; prefix: string };
type Item = { name: string; cents: number; price?: string };
type Span = { start: number; end: number; item: Item; numbers: Occurrence[]; neighbors: (Occurrence | undefined)[]; complex: boolean };

// Only a price expression or a short transaction phrase may join a name and
// its price. Crossing another item's words would hide a separate payment.
const paymentWord = /(?:实际|合计|总计|共计|共|实付|实收|付款|支付|付|金额|价钱|价格|售价|花费|花|消费|充值|充|购买|买|卖|转账|转入|转出|收入|收|扣款|扣费|扣|用|了|为|是|到|人民币|支付宝|微信|银行卡|饭卡)/;
const joiner = new RegExp('^(?:[\\s,：:《》“”「」()（）\\-]|' + paymentWord.source + ')*$');
const pricePrefix = /(?:实付|实收|支付|付款|收款|价格|金额|原价|优惠|花费|花了?|充值|转账|扣款|合计|总共|改为|改成|不是)\s*[:为是]?\s*$/;
const itemDelimiter = /[,;。!！?？\n、]|(?:另(?:外|加|付|买)|又(?:买|付)|以及|分别)/;
const paymentTrail = /(?:支付宝|微信|云闪付|银行|银行卡|亲情卡|饭卡|校园卡|信用卡|借记卡|储蓄卡|现金|刷卡|到账|扣款|付款|收款|支付|实付|实收|[收付]了)/;
const lexical = /[\p{L}]/u;

export function ledgerItems(changes: LedgerMutationRequest['changes'], prices: ItemPrices): Item[] {
  return changes.flatMap(change => {
    if (change.type !== 'putEntry' || change.entry.kind === 'adjustment') return [];
    const { id, title, amountCents: cents } = change.entry;
    const hint = prices.get(id);
    const items: Item[] = [{ name: title.normalize('NFKC').trim(), cents }];
    if (hint) items.push({ name: hint.itemText.normalize('NFKC').trim(), cents, price: hint.priceText.normalize('NFKC').trim() });
    return items;
  });
}

function occurrences(text: string, value: string): number[] {
  const positions: number[] = [];
  if (!value) return positions;
  for (let i = text.indexOf(value); i >= 0; i = text.indexOf(value, i + value.length)) positions.push(i);
  return positions;
}

function cutsWord(left: string, right: string): boolean {
  return /[a-z0-9]$/i.test(left) && /^[a-z0-9]/i.test(right) || /\d$/.test(left) && /^\.\d/.test(right);
}

function firstStartingAt(amounts: Occurrence[], offset: number): number {
  let lo = 0, hi = amounts.length;
  while (lo < hi) {
    const middle = Math.floor((lo + hi) / 2);
    if (amounts[middle]!.start < offset) lo = middle + 1;
    else hi = middle;
  }
  return lo;
}

export function itemNumberEvidence(
  text: string, amounts: Occurrence[], items: Item[], exactPrice: (text: string, cents: number) => boolean,
): { hidden: Set<Occurrence>; unpriced: boolean } {
  const spans: Span[] = [];
  let namedWithoutAmount = false;
  for (const item of items) {
    const { name } = item;
    if (!name || name.length > 200 || itemDelimiter.test(name) || joiner.test(name) ||
        !lexical.test(name.replace(/[零〇一二两三四五六七八九十百千万亿]/g, ''))) continue;
    for (const start of occurrences(text, name)) {
      const end = start + name.length;
      if (cutsWord(text.slice(start - 1, start), name.slice(0, 2)) ||
          cutsWord(name.slice(-1), text.slice(end, end + 2))) continue;
      if (!amounts.length && (/\d|[十百千万亿]/.test(name) ||
          /买|购|充|付|花|新记|另记/.test(text.slice(Math.max(0, start - 24), start) + text.slice(end, end + 24)))) namedWithoutAmount = true;
      const first = firstStartingAt(amounts, start), last = firstStartingAt(amounts, end);
      const numbers = amounts.slice(first, last).filter(a => a.end <= end);
      if (!numbers.length) continue;
      // A title may accidentally copy a price, or even the whole command.
      // Currency and payment words in the original always outrank that title.
      if (numbers.some(a => a.currency || pricePrefix.test(a.prefix.slice(-24)))) continue;
      const quoted = /[《“「]/.test(text[start - 1] ?? '') && /[》”」]/.test(text[end] ?? '');
      if (!quoted && numbers.some(a => {
        const tail = text.slice(a.end, end);
        return paymentTrail.test(tail) || /^\s*(?:[+&和与及]|加上|再|还要)/.test(tail);
      })) continue;
      const complex = !quoted && (numbers.length !== 1 || numbers.some(a => {
        const tail = text.slice(a.end, end);
        const letterCode = /(?:^|[^a-z])[a-z]$/i.test(text.slice(start, a.start));
        return /\s|[+&和与及]/.test(tail) ||
          (!letterCode && /\d/.test(text.slice(a.start, a.end)) && /^\p{Script=Han}/u.test(tail) && !joiner.test(tail));
      }));
      // With several plausible numbers in an unquoted name, require an
      // independent item/price quote. A model-generated title alone could
      // just be a concatenation of two purchases and their prices.
      if (complex && item.price === undefined && numbers.length !== amounts.length) continue;
      spans.push({ start, end, item, numbers, complex, neighbors: [amounts[first - 1], amounts[last]] });
    }
  }
  const interior = new Set(spans.flatMap(span => span.numbers));
  const hidden = new Set<Occurrence>(), unpaired = new Set<Occurrence>();
  const validQuote = new Map<Item, boolean>();
  for (const { start, end, numbers, item, complex, neighbors } of spans) {
    const linked = neighbors.some(amount => {
      if (!amount || interior.has(amount) || (amount.start < end && amount.end > start)) return false;
      const bridge = amount.end <= start ? text.slice(amount.end, start) : text.slice(end, amount.start);
      if (bridge.length > 80 || /\n/.test(bridge) || !joiner.test(bridge)) return false;
      if (complex && !paymentWord.test(bridge) && !(amount.currency && /\s|,/.test(bridge))) return false;
      if (item.price === undefined) return true;
      if (amount.cents !== item.cents) return false;
      if (!validQuote.has(item)) validQuote.set(item, exactPrice(item.price, item.cents));
      if (!validQuote.get(item)) return false;
      const windowStart = Math.max(0, amount.start - item.price.length + 1);
      const window = text.slice(windowStart, amount.end + item.price.length - 1);
      return occurrences(window, item.price).some(relative => {
        const offset = windowStart + relative;
        const last = offset + item.price!.length;
        return offset < amount.end && last > amount.start && (last <= start || offset >= end) &&
          !cutsWord(text.slice(offset - 1, offset), item.price!.slice(0, 2)) &&
          !cutsWord(item.price!.slice(-1), text.slice(last, last + 2));
      });
    });
    for (const number of numbers) (linked ? hidden : unpaired).add(number);
  }
  const unpriced = namedWithoutAmount || [...unpaired].some(amount => !hidden.has(amount));
  for (const amount of unpaired) hidden.add(amount);
  return { hidden, unpriced };
}
