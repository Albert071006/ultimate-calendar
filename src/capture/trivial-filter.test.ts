import { describe, expect, it } from 'vitest';
import { isTrivialCaptureSlice } from './trivial-filter';

const unit = (text: string) => ({ messageId: 'synthetic-message', text, attachmentId: null, imageDataUrl: null });
const original = (text: string) => ({ text, segments: [], audience: 'unspecified' as const, hasAttachments: false, deleted: false, changed: false });

describe('conservative zero-token capture filter', () => {
  it.each(['  ', '！？……', '👍🏽 👩‍💻 🇨🇳', '收到，谢谢！👍', '嗯嗯……好哒', '老师辛苦了，[表情][动画表情][点赞]', '+1', '１', '1️⃣', 'OK！可以，没问题', '哈哈哈哈呵呵，笑死'])('recognizes only full acknowledgements or emoji %j', text => {
    expect(isTrivialCaptureSlice([unit(text)], () => original(text))).toBe(true);
  });

  it.each(['明天', '9点', '9:00', '1/1', '1️⃣/1️⃣', '1.1', '1%', '一号楼', 'A101', '上课', '补考', '交作业', '提前半小时', '收到，周五', '好的 https://example.test', '@全体 收到', '收到？合成楼门口', '[CQ:json,data={}]'])('retains even a short notice or timing cue %j', text => {
    expect(isTrivialCaptureSlice([unit('收到'), unit(text)], () => original(text))).toBe(false);
  });

  it('requires each unit and its original to be verified plain chatter', () => {
    const text = '收到', evidence = original(text);
    for (const change of [{ attachmentId: 'synthetic-file' }, { imageDataUrl: 'data:image/png;base64,c3ludGhldGlj' }]) {
      expect(isTrivialCaptureSlice([{ ...unit(text), ...change }], () => evidence)).toBe(false);
    }
    for (const change of [{ hasAttachments: true }, { audience: 'all' as const }, { changed: true }, { text: '收到，周五到场' },
      { segments: [{ type: 'json', data: {} }] }, { segments: [{ type: 'image', data: {} }] }]) {
      expect(isTrivialCaptureSlice([unit(text)], () => ({ ...evidence, ...change }))).toBe(false);
    }
    expect(isTrivialCaptureSlice([unit(text)], () => undefined)).toBe(false);
    expect(isTrivialCaptureSlice([unit(text)], () => ({ ...evidence, segments: [{ type: 'face', data: {} }] }))).toBe(true);
  });
});
