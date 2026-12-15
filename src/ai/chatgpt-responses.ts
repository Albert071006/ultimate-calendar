import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { nowInstant } from '../domain/time';
import { TokenUsageSchema, type TokenUsage } from '../shared/contracts';
import type { ChatgptModelInfo, ChatgptReasoningEffort, ChatgptTestResult } from '../shared/ai-provider';
import { WorkflowError, type ChatMessage } from './deepseek';

interface Transport {
  getAccessToken(options: { signal: AbortSignal }): Promise<string>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}
interface ModelOptions extends Transport { model: string; reasoningEffort?: ChatgptReasoningEffort }
interface Completion<T> extends ModelOptions {
  messages: ChatMessage[];
  schema: z.ZodType<T>;
  operationId: string;
  purpose: TokenUsage['purpose'];
  now: string;
  onParsedResponse?(content: unknown): void;
  onUsage?(usage: TokenUsage): void;
}
const invalid = (message = 'ChatGPT 返回的数据格式无效') => new WorkflowError('AI_RESPONSE', message);
function failure(status: number, code?: string) {
  switch (code) {
    case 'subscription_sharing_user_not_eligible': return new WorkflowError('AUTH', '此账号暂不符合 ChatGPT 会员额度共享条件');
    case 'subscription_sharing_usage_limit_exceeded': return new WorkflowError('BALANCE', 'ChatGPT 会员额度已用尽，请等待额度恢复');
    case 'subscription_sharing_unsupported_capability': return invalid('当前会员额度不支持此模型或输入能力，请更换模型');
    case 'chatpass_v2_scope_not_authorized': return new WorkflowError('AUTH', '请重新登录并允许使用 ChatGPT 会员额度');
    case 'rate_limit_exceeded': status = 429; break;
    case 'server_error': status = 500; break;
  }
  if (status === 401 || status === 403) return new WorkflowError('AUTH', 'ChatGPT 登录失效或权限不足，请重新授权');
  if (status === 402) return new WorkflowError('BALANCE', 'ChatGPT 可用额度不足');
  if (status === 429) return new WorkflowError('RATE_LIMIT', 'ChatGPT 请求过于频繁，请稍后重试', true);
  if (status >= 500 || status === 408) return new WorkflowError('NETWORK', 'ChatGPT 服务暂不可用，请稍后重试', true);
  return invalid('ChatGPT 请求失败，请检查模型与推理强度');
}
async function request(options: Transport, body?: object) {
  const signal = AbortSignal.timeout(options.timeoutMs ?? (body ? 300000 : 30000));
  try {
    const token = await options.getAccessToken({ signal });
    const url = body ? 'https://api.openai.com/v1/responses' : 'https://api.openai.com/v1/models';
    const response = await (options.fetchImpl ?? fetch)(url, {
      method: body ? 'POST' : 'GET', redirect: 'error', credentials: 'omit', signal,
      headers: { Authorization: 'Bearer ' + token, ...(body ? { 'Content-Type': 'application/json', Accept: 'text/event-stream' } : {}) },
      body: body && JSON.stringify(body),
    });
    if (!response.ok) {
      const data = await response.json().catch(() => null);
      throw failure(response.status, data?.error?.code ?? data?.code ?? data?.error?.type);
    }
    return response;
  } catch (e) {
    if (e instanceof WorkflowError) throw e;
    throw new WorkflowError('NETWORK', 'ChatGPT 网络连接失败或请求超时', true);
  }
}

export async function fetchChatgptModels(options: Transport): Promise<ChatgptModelInfo[]> {
  const raw = await (await request(options)).json().catch(() => null);
  const catalog = Array.isArray(raw?.models);
  const rows = catalog ? raw.models : raw?.data;
  if (!Array.isArray(rows)) throw invalid('ChatGPT 模型列表格式无效');
  const models = new Map<string, ChatgptModelInfo>();
  for (const row of rows) {
    if (catalog && row?.visibility !== 'list') continue;
    const id = catalog ? row.slug : row?.id;
    if (typeof id !== 'string' || !id.trim() || id.length > 120 || models.has(id)) continue;
    const name = row.display_name ?? row.name;
    models.set(id, { id, name: typeof name === 'string' && name ? name : id });
  }
  return [...models.values()];
}

function inputMessage({ role, content }: ChatMessage) {
  const parts = typeof content === 'string' ? [{ type: 'text' as const, text: content }] : content;
  return { role: role === 'system' ? 'developer' : role, content: parts.map(part => {
    if (part.type === 'text') return { type: 'input_text', text: part.text };
    const url = part.image_url.url;
    if (!/^data:image\/[\w.+-]+;base64,[a-z0-9+/]+=*$/i.test(url) && !/^https:\/\/[^/\s]+/i.test(url))
      throw new WorkflowError('VALIDATION', 'ChatGPT 图片仅支持内嵌图片或 HTTPS 地址');
    return { type: 'input_image', image_url: url };
  }) };
}

const Item = z.object({ type: z.string(), content: z.array(z.object({ type: z.string(), text: z.string().optional() })).optional() });
async function readStream(response: Response) {
  if (!response.body) throw invalid();
  const reader = response.body.getReader(), decoder = new TextDecoder('utf-8', { fatal: true });
  const items: z.infer<typeof Item>[] = [];
  let buffer = '', size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      size += value?.length ?? 0;
      if (size > 32000000) throw invalid('ChatGPT 返回内容过大');
      buffer += decoder.decode(value, { stream: !done });
      const events = buffer.split(/\r?\n\r?\n/);
      buffer = events.pop()!;
      for (const event of events) {
        const lines = event.split(/\r?\n/);
        const data = lines.filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n');
        if (!data) continue;
        if (data === '[DONE]') throw invalid('未收到 ChatGPT 完成事件');
        const raw = JSON.parse(data);
        const type = raw.type ?? lines.find(l => l.startsWith('event:'))?.slice(6).trim();
        if (type === 'response.failed' || type === 'error') throw failure(raw.status ?? 400, raw.response?.error?.code ?? raw.error?.code ?? raw.code ?? raw.error?.type);
        if (type === 'response.incomplete') throw invalid('ChatGPT 回答不完整，请缩小输入范围');
        if (type === 'response.output_item.done') items.push(Item.parse(raw.item));
        if (type === 'response.completed') {
          const result = raw.response;
          if (result?.error) throw failure(400, result.error.code);
          if (!result || (result.status && result.status !== 'completed')) throw invalid();
          const output = result.output?.length ? z.array(Item).parse(result.output) : items;
          const parts = output.flatMap(item => item.content ?? []);
          const count = z.number().int().nonnegative();
          const usage = z.object({ input_tokens: count, output_tokens: count, total_tokens: count,
            input_tokens_details: z.object({ cached_tokens: count.optional() }).nullish() }).parse(result.usage);
          return { parts, usage };
        }
      }
      if (done) throw invalid('ChatGPT 响应流被截断，未收到完成事件');
    }
  } catch (e) {
    if (e instanceof WorkflowError) throw e;
    if (e instanceof SyntaxError || e instanceof z.ZodError) throw invalid();
    throw new WorkflowError('NETWORK', 'ChatGPT 响应传输中断', true);
  } finally { void reader.cancel().catch(() => {}); }
}

export async function completeChatgptJson<T>(options: Completion<T>) {
  const effort = options.reasoningEffort;
  const response = await request(options, {
    model: options.model, input: options.messages.map(inputMessage), store: false, stream: true,
    include: ['reasoning.encrypted_content'], ...(effort && effort !== 'default' ? { reasoning: { effort } } : {}),
  });
  const { parts, usage: u } = await readStream(response);
  const cached = u.input_tokens_details?.cached_tokens ?? 0;
  if (cached > u.input_tokens || u.total_tokens < u.input_tokens + u.output_tokens) throw invalid();
  const usage = { ...TokenUsageSchema.parse({
    id: randomUUID(), createdAt: options.now, purpose: options.purpose, operationId: options.operationId,
    model: options.model.slice(0, 100), inputTokens: u.input_tokens, outputTokens: u.output_tokens,
    totalTokens: u.total_tokens, cachedInputTokens: cached, estimatedCost: null,
  }), costMode: 'off' as const };
  let content: unknown;
  try {
    if (parts.some(p => p.type === 'refusal')) throw invalid('ChatGPT 拒绝了本次请求');
    const text = parts.filter(p => p.type === 'output_text').map(p => p.text).join('').trim();
    const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text);
    try { content = JSON.parse(fence?.[1] ?? text); } catch { throw invalid('ChatGPT 回答不是有效 JSON'); }
    options.onParsedResponse?.(content);
  } catch (e) {
    try { options.onUsage?.(usage); } catch { /* Preserve checkpoint failure. */ }
    throw e;
  }
  options.onUsage?.(usage);
  try { return { value: options.schema.parse(content), usage }; }
  catch { throw invalid('ChatGPT 返回的 JSON 不符合字段约定'); }
}

export async function testChatgptConnection(options: ModelOptions): Promise<ChatgptTestResult> {
  const start = Date.now();
  const model = options.model.trim() || (await fetchChatgptModels(options))[0]?.id;
  if (!model) throw invalid('该账号没有可用模型');
  await completeChatgptJson({ ...options, model, schema: z.strictObject({ ok: z.literal(true) }),
    messages: [{ role: 'user', content: '仅返回 JSON {"ok":true}' }], purpose: 'command', operationId: randomUUID(), now: nowInstant() });
  return { ok: true, model, reasoningEffort: options.reasoningEffort ?? 'default', latencyMs: Math.max(0, Date.now() - start) };
}
