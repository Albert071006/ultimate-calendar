import { AiProviderConfigSchema, AiProviderSnapshotSchema, ChatgptTestResultSchema } from '../shared/ai-provider';
import { BackupProgressSchema } from '../shared/backup-progress';
import { z } from 'zod';
import { PlannerChangesRequestSchema, PlannerChangesSchema } from '../shared/contracts';
import { PlanImportConfirmSchema, PlanImportPreviewSchema, PlanImportResultSchema } from '../shared/plan-import';
import { PlanExportRequestSchema, PlanExportPreviewSchema, PlanExportSaveRequestSchema, PlanExportSaveResultSchema } from '../shared/plan-context';
import { BusyExportRequestSchema, BusyExportPreviewSchema } from '../shared/busy-context';
import { ResourceReferenceSchema } from '../shared/resources';
import { SourceAttachmentsRequestSchema, SourceAttachmentOpenRequestSchema, SourceAttachmentsResultSchema, SourceAttachmentOpenResultSchema } from '../shared/source-attachments';
import { ResourcePickRequestSchema, ResourceRegisterRequestSchema, ResourceOpenRequestSchema, ResourceStatusRequestSchema, ResourceStatusSchema } from '../shared/resource-host';
import { LocalSourceEvidenceRequestSchema, LocalSourceEvidenceSchema } from '../shared/contracts';
import { SpacePolicySchema, SpaceSnapshotSchema, SpaceCleanupRequestSchema } from '../shared/space';
import { LedgerMonthSchema, LedgerMutationRequestSchema, LedgerMutationResultSchema, LedgerSnapshotSchema, LedgerUndoRequestSchema } from '../shared/ledger';
import { AccountStateSchema } from '../shared/account';
import { UpdateStateSchema } from '../shared/update';
import { CaptureConfigSchema, CaptureSnapshotSchema, CaptureGroupSchema, CapturePageRequestSchema, CaptureMessagePageSchema, CaptureBatchPageSchema, CaptureCleanupRequestSchema } from '../shared/capture';
import { CaptureConnectSchema, CaptureActionSchema, CaptureChunksRequestSchema, CaptureChunksSchema } from '../shared/capture-api';
import { SnapshotSchema, MutationRequestSchema, MutationResultSchema, IdSchema, ImportSourceRequestSchema, SourceSchema, AnalyzeSourceRequestSchema, AnalysisResultSchema, CommandRequestSchema, CommandResultSchema, CourseImportRequestSchema, CourseImportResultSchema, SaveSettingsRequestSchema, SettingsSchema, SetApiKeyRequestSchema, KeyStatusSchema, BackupResultSchema, RestoreRequestSchema, RestoreResultSchema, SelectedImageSchema, CommandDocumentSchema, MAX_COMMAND_DOCUMENTS, apiResultSchema } from '../shared/contracts';
export const requests = {
  aiProviderSnapshot: z.undefined(), aiProviderConfigure: AiProviderConfigSchema,
  chatgptLogin: z.strictObject({ accountId: z.string().uuid().optional() }).optional(), chatgptCancelLogin: z.undefined(),
  chatgptSelectAccount: z.strictObject({ id: z.string().uuid() }), chatgptLogout: z.undefined(),
  chatgptRefreshModels: z.undefined(), chatgptTestConnection: z.undefined(),
  busyExportPreview: BusyExportRequestSchema, busyExportSave: PlanExportSaveRequestSchema,
  planExportPreview: PlanExportRequestSchema, planExportSave: PlanExportSaveRequestSchema,
  planImportOpen: z.undefined(), planImportConfirm: PlanImportConfirmSchema, planImportTemplate: z.undefined(),
  resourcePick: ResourcePickRequestSchema, resourceRegister: ResourceRegisterRequestSchema,
  resourceOpen: ResourceOpenRequestSchema, resourceRelocate: ResourceOpenRequestSchema, resourceStatus: ResourceStatusRequestSchema,
  localSourceEvidence: LocalSourceEvidenceRequestSchema,
  sourceAttachments: SourceAttachmentsRequestSchema, sourceAttachmentOpen: SourceAttachmentOpenRequestSchema,
  spaceSnapshot: z.undefined(), spaceConfigure: SpacePolicySchema, spaceCleanup: SpaceCleanupRequestSchema,
  updateSnapshot: z.undefined(), checkForUpdates: z.undefined(), downloadUpdate: z.undefined(), installUpdate: z.undefined(),
  ledgerSnapshot: z.strictObject({ month: LedgerMonthSchema.optional() }).optional(), ledgerMutate: LedgerMutationRequestSchema, ledgerUndo: LedgerUndoRequestSchema,
  ledgerExport: z.strictObject({ format: z.enum(['csv', 'json']), month: LedgerMonthSchema.optional() }),
  captureSnapshot: z.undefined(), captureConfigure: CaptureConfigSchema, captureConnect: CaptureConnectSchema, captureGroups: z.undefined(), captureMessages: CapturePageRequestSchema, captureBatches: CapturePageRequestSchema, captureAction: CaptureActionSchema, captureChunks: CaptureChunksRequestSchema, captureCleanup: CaptureCleanupRequestSchema,
  wechatCaptureSnapshot: z.undefined(), wechatCaptureConfigure: CaptureConfigSchema, wechatCaptureConnect: CaptureConnectSchema, wechatCaptureGroups: z.undefined(), wechatCaptureMessages: CapturePageRequestSchema, wechatCaptureBatches: CapturePageRequestSchema, wechatCaptureAction: CaptureActionSchema, wechatCaptureChunks: CaptureChunksRequestSchema, wechatCaptureCleanup: CaptureCleanupRequestSchema,
  accountSnapshot: z.undefined(), refreshAccount: z.undefined(),
  snapshot: z.undefined(), changes: PlannerChangesRequestSchema, selectImage: z.undefined(), selectCommandDocuments: z.undefined(), mutate: MutationRequestSchema, undo: IdSchema.optional(),
  importSource: ImportSourceRequestSchema, analyzeSource: AnalyzeSourceRequestSchema, command: CommandRequestSchema,
  importCourses: CourseImportRequestSchema, saveSettings: SaveSettingsRequestSchema, setApiKey: SetApiKeyRequestSchema, retryApiKey: z.undefined(),
  backupStatus: z.undefined(), backup: z.undefined(), restore: RestoreRequestSchema,
} as const;
export const responses = {
  aiProviderSnapshot: apiResultSchema(AiProviderSnapshotSchema), aiProviderConfigure: apiResultSchema(AiProviderSnapshotSchema),
  chatgptLogin: apiResultSchema(AiProviderSnapshotSchema), chatgptCancelLogin: apiResultSchema(AiProviderSnapshotSchema),
  chatgptSelectAccount: apiResultSchema(AiProviderSnapshotSchema), chatgptLogout: apiResultSchema(AiProviderSnapshotSchema),
  chatgptRefreshModels: apiResultSchema(AiProviderSnapshotSchema), chatgptTestConnection: apiResultSchema(ChatgptTestResultSchema),
  busyExportPreview: apiResultSchema(BusyExportPreviewSchema), busyExportSave: apiResultSchema(PlanExportSaveResultSchema),
  planExportPreview: apiResultSchema(PlanExportPreviewSchema), planExportSave: apiResultSchema(PlanExportSaveResultSchema),
  planImportOpen: apiResultSchema(PlanImportPreviewSchema.nullable()), planImportConfirm: apiResultSchema(PlanImportResultSchema), planImportTemplate: apiResultSchema(z.strictObject({ saved: z.boolean() })),
  resourcePick: apiResultSchema(z.array(ResourceReferenceSchema)), resourceRegister: apiResultSchema(z.array(ResourceReferenceSchema)),
  resourceOpen: apiResultSchema(z.strictObject({ opened: z.literal(true) })), resourceRelocate: apiResultSchema(ResourceReferenceSchema.nullable()), resourceStatus: apiResultSchema(z.array(ResourceStatusSchema)),
  localSourceEvidence: apiResultSchema(LocalSourceEvidenceSchema),
  sourceAttachments: apiResultSchema(SourceAttachmentsResultSchema), sourceAttachmentOpen: apiResultSchema(SourceAttachmentOpenResultSchema),
  spaceSnapshot: apiResultSchema(SpaceSnapshotSchema), spaceConfigure: apiResultSchema(SpaceSnapshotSchema), spaceCleanup: apiResultSchema(SpaceSnapshotSchema),
  updateSnapshot: apiResultSchema(UpdateStateSchema), checkForUpdates: apiResultSchema(UpdateStateSchema), downloadUpdate: apiResultSchema(UpdateStateSchema), installUpdate: apiResultSchema(UpdateStateSchema),
  ledgerSnapshot: apiResultSchema(LedgerSnapshotSchema), ledgerMutate: apiResultSchema(LedgerMutationResultSchema), ledgerUndo: apiResultSchema(LedgerMutationResultSchema), ledgerExport: apiResultSchema(z.strictObject({ path: z.string() })),
  captureSnapshot: apiResultSchema(CaptureSnapshotSchema), captureConfigure: apiResultSchema(CaptureSnapshotSchema), captureConnect: apiResultSchema(CaptureSnapshotSchema), captureGroups: apiResultSchema(z.array(CaptureGroupSchema)), captureMessages: apiResultSchema(CaptureMessagePageSchema), captureBatches: apiResultSchema(CaptureBatchPageSchema), captureAction: apiResultSchema(CaptureSnapshotSchema), captureChunks: apiResultSchema(CaptureChunksSchema), captureCleanup: apiResultSchema(CaptureSnapshotSchema),
  wechatCaptureSnapshot: apiResultSchema(CaptureSnapshotSchema), wechatCaptureConfigure: apiResultSchema(CaptureSnapshotSchema), wechatCaptureConnect: apiResultSchema(CaptureSnapshotSchema), wechatCaptureGroups: apiResultSchema(z.array(CaptureGroupSchema)), wechatCaptureMessages: apiResultSchema(CaptureMessagePageSchema), wechatCaptureBatches: apiResultSchema(CaptureBatchPageSchema), wechatCaptureAction: apiResultSchema(CaptureSnapshotSchema), wechatCaptureChunks: apiResultSchema(CaptureChunksSchema), wechatCaptureCleanup: apiResultSchema(CaptureSnapshotSchema),
  accountSnapshot: apiResultSchema(AccountStateSchema), refreshAccount: apiResultSchema(AccountStateSchema),
  snapshot: apiResultSchema(SnapshotSchema), changes: apiResultSchema(PlannerChangesSchema), selectImage: apiResultSchema(SelectedImageSchema.nullable()), selectCommandDocuments: apiResultSchema(z.array(CommandDocumentSchema).max(MAX_COMMAND_DOCUMENTS).nullable()),
  mutate: apiResultSchema(MutationResultSchema), undo: apiResultSchema(MutationResultSchema),
  importSource: apiResultSchema(SourceSchema), analyzeSource: apiResultSchema(AnalysisResultSchema),
  command: apiResultSchema(CommandResultSchema), importCourses: apiResultSchema(CourseImportResultSchema),
  saveSettings: apiResultSchema(SettingsSchema), setApiKey: apiResultSchema(KeyStatusSchema), retryApiKey: apiResultSchema(KeyStatusSchema), backupStatus: apiResultSchema(BackupProgressSchema), backup: apiResultSchema(BackupResultSchema), restore: apiResultSchema(RestoreResultSchema),
} as const;
export type Method = keyof typeof requests;
export const methods = Object.keys(requests) as Method[];

export const quitChannels = { state: 'planner:quit-state', cancel: 'planner:cancel-quit' } as const;
export const cancelQuitRequest = z.undefined();
export const cancelQuitResponse = z.boolean();
