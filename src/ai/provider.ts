import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWrite } from '../electron/key-store';
import { nowInstant } from '../domain/time';
import { AiProviderConfigSchema, AiProviderSnapshotSchema, type AiProviderConfig, type AiProviderSnapshot, type ChatgptModelInfo, type ProviderInfo } from '../shared/ai-provider';
import type { ReasoningEffort } from '../shared/ai-reasoning';
import { completeJson as deepseek, WorkflowError } from './deepseek';
import { createChatgptAuth, type AuthOptions } from './chatgpt-auth';
import { completeChatgptJson, fetchChatgptModels, testChatgptConnection } from './chatgpt-responses';

type Request<T> = Parameters<typeof deepseek<T>>[0];
export type CompleteModel = <T>(request: Request<T>, captureEffort?: ReasoningEffort | 'inherit') => ReturnType<typeof deepseek<T>>;
interface Options extends Omit<AuthOptions, 'onChanged'> {
  onChanged?(snapshot: AiProviderSnapshot, credentialsChanged: boolean): void;
  deepseekModel?(): string;
  deepseekConfigured?(): boolean;
}

export async function createAiProviderService(options: Options) {
  const path = join(options.directory, 'ai-provider.json');
  let config = AiProviderConfigSchema.parse({});
  try { config = AiProviderConfigSchema.parse(JSON.parse(await readFile(path, 'utf8'))); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw new WorkflowError('STORAGE', '无法读取本机 AI 服务设置');
  }
  let models: ChatgptModelInfo[] = [], modelsUpdatedAt: string | null = null;
  let owner: string | null = null;
  const auth = createChatgptAuth({ ...options, onChanged: changed });
  await auth.ready;
  owner = auth.getStatus().activeAccountId;
  function snapshot() {
    return AiProviderSnapshotSchema.parse({ config, chatgpt: { ...auth.getStatus(), models, modelsUpdatedAt } });
  }
  function changed(credentialsChanged = false) {
    const status = auth.getStatus();
    if (credentialsChanged || owner !== status.activeAccountId) {
      owner = status.activeAccountId;
      models = [];
      modelsUpdatedAt = null;
    }
    options.onChanged?.(snapshot(), credentialsChanged);
  }
  function transport() {
    const id = owner;
    return { fetchImpl: options.fetch, async getAccessToken(input: { signal: AbortSignal }) {
      const token = await auth.getAccessToken(input);
      if (id !== owner) throw new WorkflowError('CONFLICT', 'ChatGPT 账号已切换，请重试');
      return token;
    } };
  }
  async function refreshModels() {
    const id = owner;
    const list = await fetchChatgptModels({ ...transport(), timeoutMs: 25000 });
    if (id !== owner) throw new WorkflowError('CONFLICT', 'ChatGPT 账号已切换，请重试');
    models = list;
    modelsUpdatedAt = nowInstant();
    changed();
    return snapshot();
  }
  async function modelOptions(effort?: ReasoningEffort | 'inherit') {
    const selected = config, api = transport();
    if (!selected.chatgptModel.trim() && !models.length) await refreshModels();
    const model = selected.chatgptModel.trim() || models[0]?.id;
    if (!model) throw new WorkflowError('AI_RESPONSE', '该账号没有可用模型，请刷新模型列表');
    const reasoningEffort = !effort || effort === 'inherit' ? selected.chatgptReasoningEffort : effort === 'none' ? 'default' : effort;
    return { ...api, model, reasoningEffort };
  }
  const completeJson: CompleteModel = async (request, effort) => {
    if (config.provider === 'deepseek') return deepseek(request);
    return completeChatgptJson({ ...request, ...await modelOptions(effort) });
  };
  function activeProviderInfo(): ProviderInfo {
    return config.provider === 'chatgpt'
      ? { provider: 'chatgpt', configuredModel: config.chatgptModel, model: config.chatgptModel.trim() || models[0]?.id || '', supportsImages: true }
      : { provider: 'deepseek', model: options.deepseekModel?.() ?? '', supportsImages: null };
  }
  function isConfigured() {
    const status = auth.getStatus();
    return config.provider === 'chatgpt' ? status.authenticated && status.planEnabled : !!options.deepseekConfigured?.();
  }
  let writes = Promise.resolve();
  const handlers = {
    aiProviderSnapshot: snapshot,
    async aiProviderConfigure(input: AiProviderConfig) {
      const next = AiProviderConfigSchema.parse(input);
      const write = writes.then(async () => {
        await atomicWrite(path, JSON.stringify(next));
        const switched = config.provider !== next.provider;
        config = next;
        changed(switched);
      });
      writes = write.catch(() => {});
      await write;
      return snapshot();
    },
    async chatgptLogin(input?: { accountId?: string }) { await auth.startLogin(input); return snapshot(); },
    chatgptCancelLogin() { auth.cancelLogin(); return snapshot(); },
    async chatgptSelectAccount({ id }: { id: string }) { await auth.selectAccount(id); return snapshot(); },
    async chatgptLogout() { await auth.logout(); return snapshot(); },
    chatgptRefreshModels: refreshModels,
    async chatgptTestConnection() { return testChatgptConnection({ ...await modelOptions(), timeoutMs: 25000 }); },
  };
  return { handlers, completeJson, activeProviderInfo, isConfigured, providerId: () => config.provider, dispose: auth.dispose };
}
