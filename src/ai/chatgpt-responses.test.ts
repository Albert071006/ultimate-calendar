import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { completeChatgptJson, fetchChatgptModels, testChatgptConnection } from './chatgpt-responses';
import { TokenUsageSchema } from '../shared/contracts';

const base = { model: 'test', getAccessToken: async () => 'mock', messages: [{ role: 'user' as const, content: 'hello' }],
  schema: z.strictObject({ ok: z.literal(true) }), now: '2026-12-01T12:00:00+08:00', operationId: 'op', purpose: 'source' as const };
const event = (value: unknown) => 'data: ' + JSON.stringify(value) + '\r\n\r\n';
const usage = { input_tokens: 7, output_tokens: 3, total_tokens: 10, input_tokens_details: { cached_tokens: 2 } };
const item = (text: string) => ({ type: 'message', content: [{ type: 'output_text', text }] });
const done = (output: unknown[] = []) => event({ type: 'response.completed', response: { status: 'completed', output, usage } });
const ok = done([item('{"ok":true}')]);
it('filters and deduplicates both catalogs and pings the first model', async () => {
  const fetchImpl = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ models: [{ visibility: 'hide', slug: 'hidden' }, { visibility: 'list', slug: 'a', display_name: 'A' }, { visibility: 'list', slug: 'a' }] }))
    .mockResolvedValueOnce(Response.json({ data: [{ id: 'b' }] })).mockResolvedValueOnce(new Response(ok));
  expect(await fetchChatgptModels({ ...base, fetchImpl })).toEqual([{ id: 'a', name: 'A' }]);
  expect(await testChatgptConnection({ ...base, fetchImpl, model: '', reasoningEffort: 'high' })).toMatchObject({ ok: true, model: 'b', reasoningEffort: 'high' });
  expect(fetchImpl.mock.calls[0]?.[0]).toBe('https://api.openai.com/v1/models');
  expect(fetchImpl.mock.calls[2]?.[0]).toBe('https://api.openai.com/v1/responses');
});
it('converts multimodal messages and checkpoints fenced JSON before accounting and schema validation', async () => {
  const stream = event({ type: 'response.output_item.done', item: item('```json\n{"ok":true}\n```') }) + done();
  const fetchImpl = vi.fn<typeof fetch>(async () => new Response(new ReadableStream({ start(c) {
    for (const b of new TextEncoder().encode(stream)) c.enqueue(Uint8Array.of(b));
    c.close();
  } })));
  const order: string[] = [];
  const result = await completeChatgptJson({ ...base, fetchImpl, reasoningEffort: 'xhigh',
    messages: [{ role: 'system', content: 'JSON' }, { role: 'user', content: [{ type: 'text', text: 'text' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }, { type: 'image_url', image_url: { url: 'https://example.org/x' } }] }],
    onParsedResponse: () => order.push('saved'), onUsage: () => order.push('usage'),
    schema: base.schema.transform(value => { order.push('validated'); return value; }) });
  expect(order).toEqual(['saved', 'usage', 'validated']);
  expect(TokenUsageSchema.parse(result.usage)).toMatchObject({ costMode: 'off', cachedInputTokens: 2, totalTokens: 10, estimatedCost: null });
  const init = fetchImpl.mock.calls[0]![1]!;
  expect(init.redirect).toBe('error');
  const body = JSON.parse(String(init.body));
  expect(body).toEqual({ model: 'test', store: false, stream: true, include: ['reasoning.encrypted_content'], reasoning: { effort: 'xhigh' },
    input: [{ role: 'developer', content: [{ type: 'input_text', text: 'JSON' }] }, { role: 'user', content: [
      { type: 'input_text', text: 'text' }, { type: 'input_image', image_url: 'data:image/png;base64,AA==' }, { type: 'input_image', image_url: 'https://example.org/x' }] }] });
});
it.each([event({ type: 'response.output_item.done', item: item('{}') }) + 'data: [DONE]\n\n',
  event({ type: 'response.incomplete' }), event({ type: 'response.failed' }), event({ type: 'error' }),
  done([{ type: 'message', content: [{ type: 'refusal' }] }]), done([item('{"ok":false}')]), done([item('not JSON')])])
('rejects unfinished, refused or invalid responses %#', async stream => {
  await expect(completeChatgptJson({ ...base, fetchImpl: async () => new Response(stream) })).rejects.toMatchObject({ code: 'AI_RESPONSE' });
});
it.each([
  ['subscription_sharing_user_not_eligible', 403, 'AUTH'], ['subscription_sharing_usage_limit_exceeded', 429, 'BALANCE'],
  ['subscription_sharing_unsupported_capability', 400, 'AI_RESPONSE'], ['chatpass_v2_scope_not_authorized', 403, 'AUTH'],
  ['', 401, 'AUTH'], ['', 403, 'AUTH'], ['', 429, 'RATE_LIMIT'], ['', 503, 'NETWORK'],
] as const)('sanitizes %s HTTP %i', async (code, status, expected) => {
  const fetchImpl = async () => Response.json({ error: { code, message: 'private text' } }, { status });
  await expect(completeChatgptJson({ ...base, fetchImpl })).rejects.toMatchObject({ code: expected, message: expect.not.stringContaining('private') });
});
