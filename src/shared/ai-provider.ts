import { z } from 'zod';
import { InstantSchema, type ApiResult } from './contracts';

export const AiProviderIdSchema = z.enum(['deepseek', 'chatgpt']);
export const ChatgptReasoningEffortSchema = z.enum(['default', 'low', 'medium', 'high', 'xhigh', 'max']);
export const AiProviderConfigSchema = z.strictObject({
  provider: AiProviderIdSchema.default('deepseek'),
  chatgptModel: z.string().max(120).default(''),
  chatgptReasoningEffort: ChatgptReasoningEffortSchema.default('default'),
});
export const ChatgptAccountSummarySchema = z.strictObject({
  id: z.string(), label: z.string(), email: z.string(), planEnabled: z.boolean(),
});
export const ChatgptModelInfoSchema = z.strictObject({ id: z.string(), name: z.string() });
export const AiProviderSnapshotSchema = z.strictObject({
  config: AiProviderConfigSchema,
  chatgpt: z.strictObject({
    authenticated: z.boolean(), planEnabled: z.boolean(), pendingLogin: z.boolean(),
    accounts: z.array(ChatgptAccountSummarySchema), activeAccountId: z.string().nullable(),
    models: z.array(ChatgptModelInfoSchema), modelsUpdatedAt: InstantSchema.nullable(), error: z.string().nullable(),
  }),
});
export const ChatgptTestResultSchema = z.strictObject({
  ok: z.literal(true), model: z.string(), reasoningEffort: ChatgptReasoningEffortSchema, latencyMs: z.number().int().nonnegative(),
});
export type AiProviderConfig = z.infer<typeof AiProviderConfigSchema>;
export type AiProviderSnapshot = z.infer<typeof AiProviderSnapshotSchema>;
export type ChatgptModelInfo = z.infer<typeof ChatgptModelInfoSchema>;
export type ChatgptReasoningEffort = z.infer<typeof ChatgptReasoningEffortSchema>;
export type ChatgptTestResult = z.infer<typeof ChatgptTestResultSchema>;
export type ProviderInfo = { provider: AiProviderConfig['provider']; model: string; configuredModel?: string; supportsImages: true | null };
export const providerMethods = ['aiProviderSnapshot', 'aiProviderConfigure', 'chatgptLogin', 'chatgptCancelLogin',
  'chatgptSelectAccount', 'chatgptLogout', 'chatgptRefreshModels', 'chatgptTestConnection'] as const;
type SnapshotResult = Promise<ApiResult<AiProviderSnapshot>>;
export interface AiProviderAPI {
  aiProviderSnapshot(): SnapshotResult;
  aiProviderConfigure(config: AiProviderConfig): SnapshotResult;
  chatgptLogin(input?: { accountId?: string }): SnapshotResult;
  chatgptCancelLogin(): SnapshotResult;
  chatgptSelectAccount(input: { id: string }): SnapshotResult;
  chatgptLogout(): SnapshotResult;
  chatgptRefreshModels(): SnapshotResult;
  chatgptTestConnection(): Promise<ApiResult<ChatgptTestResult>>;
  onAiProviderChanged(listener: (snapshot: AiProviderSnapshot) => void): () => void;
}
