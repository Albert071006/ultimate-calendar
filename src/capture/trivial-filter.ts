import type { RecipientAudience } from './recipients';
import type { StoredCaptureMessage } from './store';

type Unit = { messageId: string; text: string; attachmentId: string | null; imageDataUrl: string | null };
type Original = Pick<StoredCaptureMessage, 'text' | 'segments' | 'changed' | 'deleted'> & {
  audience: RecipientAudience;
  hasAttachments: boolean;
};

const emoji = /[#*]\uFE0F?\u20E3|\p{Regional_Indicator}{2}|\p{Extended_Pictographic}(?:[\uFE0E\uFE0F]|\p{Emoji_Modifier}|[\u{E0020}-\u{E007F}])*(?:\u200D\p{Extended_Pictographic}(?:[\uFE0E\uFE0F]|\p{Emoji_Modifier})*)*/gu;
const faceLabel = /\[(?:表情|动画表情|点赞)\]|【(?:表情|动画表情|点赞)】/g;

function isTrivialText(text: string): boolean {
  const plain = text.replace(/([0-9])\uFE0F?\u20E3/g, '$1').replace(emoji, '').replace(faceLabel, '').trim();
  // A standalone +1 is an acknowledgement. Retain numeric punctuation in
  // anything else so a short date, time, room number or quantity stays eligible.
  if (/^[+＋]?[1１][。！!]?$/.test(plain)) return true;
  const words = plain.replace(/[\s\p{P}]/gu, '');
  return words.replace(/老师辛苦了|辛苦了|收到|好的|好哒|好滴|好嘞|好|[嗯哦哈呵嘻]+|谢谢|感谢|okay|ok|行|可以|没问题|明白了|知道了|了解|赞|牛|强|对|是的|笑死|加油|拜拜|晚安|早安/gi, '') === '';
}

export function isTrivialCaptureSlice(units: readonly Unit[], originalById: (id: string) => Original | undefined): boolean {
  const plainMessages = new Map<string, boolean>();
  return units.length > 0 && units.every(unit => {
    if (unit.attachmentId !== null || unit.imageDataUrl || !isTrivialText(unit.text)) return false;
    if (!plainMessages.has(unit.messageId)) {
      const original = originalById(unit.messageId);
      plainMessages.set(unit.messageId, !!original && !original.deleted && !original.changed && !original.hasAttachments && original.audience !== 'all'
        && original.segments.every(segment => segment && typeof segment === 'object' && 'type' in segment && (segment.type === 'text' || segment.type === 'face'))
        && isTrivialText(original.text));
    }
    return plainMessages.get(unit.messageId);
  });
}
