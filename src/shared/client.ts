import type { ApiResult, DesktopAPI, MutationRequestInput, MutationResult, Snapshot } from './contracts';
import type { LedgerMutationRequest, LedgerMutationResult } from './ledger';

/** Planner data access usable by any interface that reaches the host: desktop IPC now, a remote adapter later. */
export const PLANNER_CLIENT_METHODS = [
  'snapshot', 'changes', 'mutate', 'undo', 'command', 'importSource', 'analyzeSource', 'onChanged',
  'ledgerSnapshot', 'ledgerMutate', 'ledgerUndo',
] as const satisfies readonly (keyof DesktopAPI)[];
/** A durable phone draft is explicitly different from a committed server mutation. */
export interface QueuedWrite { status: 'queued'; requestId: string; message: string }
export type PlannerMutationResult = MutationResult | QueuedWrite;
export type PlannerClient = Omit<Pick<DesktopAPI, typeof PLANNER_CLIENT_METHODS[number]>, 'mutate' | 'ledgerMutate'> & {
  /** Adapters may expose their just-persisted canonical state plus labeled offline drafts after a write. */
  /** Withdraw a local draft or undo its exact transaction if replay has already committed it. */
  undoQueuedMutation?(operationId: string): Promise<ApiResult<{ message: string }>>;
  saveSettings?: DesktopAPI['saveSettings'];
  currentSnapshot?(): Snapshot | null;
  ledgerExportData?(request: { format: 'csv' | 'json'; month?: string }): Promise<ApiResult<{ format: 'csv' | 'json'; content: string }>>;
  mutate(request: MutationRequestInput): Promise<ApiResult<PlannerMutationResult>>;
  ledgerMutate(request: LedgerMutationRequest): Promise<ApiResult<LedgerMutationResult | QueuedWrite>>;
};
/** Abilities only the Windows host has: files, credentials, backups, updates, QQ capture, tray navigation. */
type ProviderCapabilities = import('./ai-provider').AiProviderAPI;
export type HostCapabilities = Omit<DesktopAPI, typeof PLANNER_CLIENT_METHODS[number] | keyof ProviderCapabilities> & Partial<ProviderCapabilities>;
