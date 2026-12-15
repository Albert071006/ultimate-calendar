import { z } from 'zod';
import { IdSchema, InstantSchema } from './contracts';

export const CapturePlatformSchema = z.enum(['qq', 'wechat']);
export type CapturePlatform = z.infer<typeof CapturePlatformSchema>;
export const capturePlatform = (accountId: string | null | undefined): CapturePlatform => accountId?.startsWith('wechat:') ? 'wechat' : 'qq';
export const capturePlatformLabel = (platform: CapturePlatform) => platform === 'wechat' ? '微信' : 'QQ';

/** Coalesce nearby arrivals without postponing the first message behind ongoing traffic. */
export const CAPTURE_BATCH_WAIT_SECONDS = 300;

const deepSeekClock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Shanghai', weekday: 'short', hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit',
});

/** Zero during off-peak hours, otherwise the delay to the current peak's end. */
export function deepSeekOffPeakDelayMs(now: number): number {
  const parts = Object.fromEntries(deepSeekClock.formatToParts(now).map(({ type, value }) => [type, value]));
  if (parts.weekday === 'Sat' || parts.weekday === 'Sun') return 0;
  const hour = Number(parts.hour);
  const endHour = hour >= 9 && hour < 12 ? 12 : hour >= 14 && hour < 18 ? 18 : hour;
  if (endHour === hour) return 0;
  return ((endHour - hour) * 3600 - Number(parts.minute) * 60 - Number(parts.second)) * 1000 - new Date(now).getUTCMilliseconds();
}

export const isDeepSeekPeakTime = (now: number): boolean => deepSeekOffPeakDelayMs(now) > 0;

/** Bridge credentials never belong to this transport contract. */
export const LoopbackEndpointSchema = z.string().max(2000).refine(value => {
  try {
    const url = new URL(value);
    return ['ws:', 'wss:'].includes(url.protocol)
      && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
      && !url.username && !url.password && !url.search && !url.hash;
  } catch { return false; }
}, 'QQ 桥接地址必须是本机回环地址，且不能含凭据或查询参数');
export const BatchStatusSchema = z.enum(['pending', 'preparing', 'requesting', 'uncertain', 'result-ready', 'applied', 'failed']);

export const CaptureScopeRuleSchema = z.strictObject({
  mode: z.enum(['all', 'text-only', 'custom']).default('all'),
  text: z.boolean().default(true), image: z.boolean().default(true), pdf: z.boolean().default(true),
  word: z.boolean().default(true), excel: z.boolean().default(true),
});
export const CaptureAnalysisScopeSchema = z.strictObject({
  defaultRule: CaptureScopeRuleSchema.default(() => CaptureScopeRuleSchema.parse({})),
  groupOverrides: z.record(IdSchema, CaptureScopeRuleSchema).default({}),
});
export function resolveCaptureScope(config: CaptureConfig, groupId: string) {
  const scope = config.analysisScope;
  const rule = scope && Object.hasOwn(scope.groupOverrides, groupId) ? scope.groupOverrides[groupId] : scope?.defaultRule;
  const all = !rule || rule.mode === 'all';
  const custom = rule?.mode === 'custom' ? rule : undefined;
  return { text: custom?.text ?? true, image: custom?.image ?? all, pdf: custom?.pdf ?? all,
    word: custom?.word ?? all, excel: custom?.excel ?? all };
}
export function classifyCaptureAttachment({ kind, name }: { kind: string; name: string }): 'image' | 'pdf' | 'word' | 'excel' | 'other' {
  if (kind === 'image') return 'image';
  if (kind === 'file') {
    if (/\.pdf$/i.test(name)) return 'pdf';
    if (/\.docx?$/i.test(name)) return 'word';
    if (/\.(xlsx?|csv)$/i.test(name)) return 'excel';
  }
  return 'other';
}
export function allowsCaptureAttachment(scope: ReturnType<typeof resolveCaptureScope>, attachment: { kind: string; name: string }) {
  const type = classifyCaptureAttachment(attachment);
  return type === 'other' ? Object.values(scope).every(Boolean) : scope[type];
}

export const CaptureConfigSchema = z.strictObject({
  analysisScope: CaptureAnalysisScopeSchema.optional(),
  platform: CapturePlatformSchema.optional(),
  enabled: z.boolean().default(false), analysisEnabled: z.boolean().default(true),
  accountId: IdSchema.nullable().default(null), groupIds: z.array(IdSchema).max(100).default([]),
  endpoint: LoopbackEndpointSchema.default('ws://127.0.0.1:43131'),
  flavor: z.enum(['napcat', 'snowluma']).default('napcat'),
  historyDays: z.literal(7).default(7),
  // Legacy persisted field kept for compatibility.
  intervalSeconds: z.literal(120).default(120),
  batchWaitSeconds: z.number().int().min(15).max(1800).default(CAPTURE_BATCH_WAIT_SECONDS),
  analysisReasoningEffort: z.enum(['none', 'low', 'high', 'max', 'inherit']).default('none'),
  offPeakOnly: z.boolean().default(false),
}).refine(value => new Set(value.groupIds).size === value.groupIds.length, '群选择不能重复')
  .refine(value => value.accountId !== null || (!value.enabled && value.groupIds.length === 0), '启用采集或选择群之前需要确认账号')
  .refine(value => !value.accountId || !value.platform || capturePlatform(value.accountId) === value.platform, '采集账号与平台不匹配');
export type CaptureConfig = z.infer<typeof CaptureConfigSchema>;

export const CapturePageRequestSchema = z.strictObject({
  status: BatchStatusSchema.optional(), from: InstantSchema.optional(), to: InstantSchema.optional(),
  accountId: IdSchema.optional(), groupId: IdSchema.optional(), messageId: IdSchema.optional(),
  offset: z.number().int().nonnegative().max(10_000_000).default(0),
  limit: z.number().int().min(1).max(100).default(30),
});
export type CapturePageRequest = z.input<typeof CapturePageRequestSchema>;
export const AttachmentStatusSchema = z.enum(['pending', 'downloading', 'extracting', 'ready', 'unsupported', 'failed', 'too-large', 'encrypted', 'deleted']);
export const AttachmentSummarySchema = z.strictObject({
  id: IdSchema, name: z.string().max(1000), kind: z.enum(['image', 'file', 'voice', 'video', 'other']),
  status: AttachmentStatusSchema, size: z.number().int().nonnegative().nullable(),
  error: z.string().max(2000).nullable(), chunkCount: z.number().int().nonnegative(),
});
export type AttachmentSummary = z.infer<typeof AttachmentSummarySchema>;
export const CaptureMessageViewSchema = z.strictObject({
  platform: CapturePlatformSchema.optional(),
  id: IdSchema, accountId: IdSchema, groupId: IdSchema, messageId: IdSchema,
  groupName: z.string().max(1000), senderName: z.string().max(1000),
  sentAt: InstantSchema, importedAt: InstantSchema, text: z.string().max(1_000_000),
  changed: z.boolean(), deleted: z.boolean(), attachments: z.array(AttachmentSummarySchema).max(100),
});
export type CaptureMessageView = z.infer<typeof CaptureMessageViewSchema>;
export type BatchStatus = z.infer<typeof BatchStatusSchema>;
export const CaptureBatchViewSchema = z.strictObject({
  singleAttachment: z.literal(true).optional(),
  platform: CapturePlatformSchema.optional(),
  id: IdSchema, operationId: IdSchema, accountId: IdSchema, groupId: IdSchema,
  status: BatchStatusSchema, createdAt: InstantSchema, updatedAt: InstantSchema,
  messageCount: z.number().int().nonnegative(), attemptCount: z.number().int().nonnegative(),
  error: z.string().max(2000).nullable(),
});
export type CaptureBatchView = z.infer<typeof CaptureBatchViewSchema>;
export const GroupCoverageSchema = z.strictObject({
  accountId: IdSchema, groupId: IdSchema,
  status: z.enum(['not-started', 'fetching', 'complete', 'partial', 'failed']),
  windowStart: InstantSchema, windowEnd: InstantSchema, earliestAt: InstantSchema.nullable(),
  cursor: z.string().max(2000).nullable(), fetchedCount: z.number().int().nonnegative(),
  // WeChat's newest ingested key is independent from cursor, the rotating seven-day inspection.
  wechatLatestCursor: z.string().max(2000).nullable().optional(),
  updatedAt: InstantSchema, error: z.string().max(2000).nullable(),
});
export type GroupCoverage = z.infer<typeof GroupCoverageSchema>;
export const CaptureCleanupRequestSchema = z.strictObject({
  accountId: IdSchema, groupId: IdSchema.optional(), before: InstantSchema.optional(),
}).refine(value => value.groupId !== undefined || value.before !== undefined, '清理需要指定群或截止时间');
export type CaptureCleanupRequest = z.infer<typeof CaptureCleanupRequestSchema>;
export const CaptureStatsSchema = z.strictObject({
  messages: z.number().int().nonnegative(), attachments: z.number().int().nonnegative(),
  attachmentBytes: z.number().int().nonnegative(), pendingMessages: z.number().int().nonnegative(),
  batches: z.number().int().nonnegative(), pendingBatches: z.number().int().nonnegative(),
  uncertainBatches: z.number().int().nonnegative(), failedAttachments: z.number().int().nonnegative(),
});
export type CaptureStats = z.infer<typeof CaptureStatsSchema>;
export const CaptureAccountCandidateSchema = z.strictObject({
  id: z.string().regex(/^wc:[a-f0-9]{16}$/),
  maskedAccount: z.string().min(1).max(200).regex(/^(?:wxid_\*{3}[A-Za-z0-9_.-]{0,4}|[A-Za-z0-9_.-]{2}\*{3}[A-Za-z0-9_.-]{4}|\*{3})(?:（\d{1,2}）)?$/),
  lastActiveAt: InstantSchema.nullable(),
});
export type CaptureAccountCandidate = z.infer<typeof CaptureAccountCandidateSchema>;

export const CaptureSnapshotSchema = z.strictObject({
  bulkQueue: z.strictObject({
    kind: z.enum(['retry', 'reanalyze']), paused: z.boolean(),
    total: z.number().int().nonnegative(), completed: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(), skipped: z.number().int().nonnegative(), remaining: z.number().int().nonnegative(),
  }).nullable().optional(),
  accountCandidates: z.array(CaptureAccountCandidateSchema).max(20).optional(),
  platform: CapturePlatformSchema.optional(),
  cloudKeySync: z.strictObject({
    state: z.enum(['syncing', 'ready', 'error']), revision: z.string().uuid().nullable(), configured: z.boolean(),
    lastSyncedAt: z.string().datetime().nullable(), message: z.string().max(1000).nullable(),
  }).optional(),
  config: CaptureConfigSchema,
  connection: z.enum(['disconnected', 'connecting', 'online', 'error', 'account-changed']),
  accountLabel: z.string().max(200).nullable(), error: z.string().max(2000).nullable(),
  accountName: z.string().max(200).nullable().default(null),
  lastReceivedAt: InstantSchema.nullable(), credentialConfigured: z.boolean(),
  analysisWaitingForKey: z.boolean().optional(),
  stats: CaptureStatsSchema, coverage: z.array(GroupCoverageSchema).max(100),
});
export type CaptureSnapshot = z.infer<typeof CaptureSnapshotSchema>;
export const CaptureGroupSchema = z.strictObject({ id: IdSchema, name: z.string().max(1000) });
export type CaptureGroup = z.infer<typeof CaptureGroupSchema>;
export const CaptureMessagePageSchema = z.strictObject({ items: z.array(CaptureMessageViewSchema).max(100), total: z.number().int().nonnegative(), offset: z.number().int().nonnegative(), limit: z.number().int().positive() });
export const CaptureBatchPageSchema = z.strictObject({ items: z.array(CaptureBatchViewSchema).max(100), total: z.number().int().nonnegative(), offset: z.number().int().nonnegative(), limit: z.number().int().positive() });
