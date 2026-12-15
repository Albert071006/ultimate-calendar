import { classifyCaptureAttachment, resolveCaptureScope } from './capture';
import { describe, expect, it } from 'vitest';
import { CaptureConfigSchema, deepSeekOffPeakDelayMs, isDeepSeekPeakTime } from './capture';

describe('capture cost settings', () => {
  it('fills defaults for old configurations and validates new settings', () => {
    expect(CaptureConfigSchema.parse({ intervalSeconds: 120 })).toMatchObject({ batchWaitSeconds: 300, analysisReasoningEffort: 'none', offPeakOnly: false });
    expect(CaptureConfigSchema.parse({ batchWaitSeconds: 1800, analysisReasoningEffort: 'inherit', offPeakOnly: true })).toMatchObject({ batchWaitSeconds: 1800, analysisReasoningEffort: 'inherit', offPeakOnly: true });
    for (const batchWaitSeconds of [14, 15.5, 1801]) expect(CaptureConfigSchema.safeParse({ batchWaitSeconds }).success).toBe(false);
  });

  it.each([
    ['2026-12-07T08:59:59.999+08:00', 0],
    ['2026-12-07T01:00:00Z', 3 * 3600_000],
    ['2026-12-07T11:59:59.999+08:00', 1],
    ['2026-12-07T12:00:00+08:00', 0],
    ['2026-12-07T13:59:59.999+08:00', 0],
    ['2026-12-07T14:00:00+08:00', 4 * 3600_000],
    ['2026-12-11T17:59:59.900+08:00', 100],
    ['2026-12-11T18:00:00+08:00', 0],
    ['2026-12-12T10:30:00+08:00', 0],
    ['2026-12-13T16:30:00+08:00', 0],
    ['2026-12-14T00:00:00+08:00', 0],
  ] as const)('uses the Shanghai weekday and exact price boundary at %s', (instant, delay) => {
    expect(deepSeekOffPeakDelayMs(Date.parse(instant))).toBe(delay);
    expect(isDeepSeekPeakTime(Date.parse(instant))).toBe(delay > 0);
  });
});

it('resolves complete group overrides and classifies attachments by kind and extension', () => {
  const config = CaptureConfigSchema.parse({ analysisScope: { defaultRule: { mode: 'text-only' },
    groupOverrides: { g: { mode: 'custom', text: false, pdf: false } } } });
  expect(resolveCaptureScope(CaptureConfigSchema.parse({}), 'g')).toEqual({ text: true, image: true, pdf: true, word: true, excel: true });
  expect(resolveCaptureScope(config, 'other')).toEqual({ text: true, image: false, pdf: false, word: false, excel: false });
  expect(resolveCaptureScope(config, 'g')).toEqual({ text: false, image: true, pdf: false, word: true, excel: true });
  expect(['a.PDF', 'a.Doc', 'a.docX', 'a.xls', 'a.XLSX', 'a.CSV', 'a.pdf.exe'].map(name => classifyCaptureAttachment({ kind: 'file', name })))
    .toEqual(['pdf', 'word', 'word', 'excel', 'excel', 'excel', 'other']);
  expect(classifyCaptureAttachment({ kind: 'image', name: 'a.pdf' })).toBe('image');
});
