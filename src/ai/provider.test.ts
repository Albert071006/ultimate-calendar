import { expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { SettingsSchema } from '../shared/contracts';
import { AiProviderConfigSchema } from '../shared/ai-provider';
import { createAiProviderService } from './provider';

it('persists provider selection, delegates DeepSeek and resolves ChatGPT models and capture overrides', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'provider-test-'));
  const state = { hostId: 'test', activeAccountId: 'id', accounts: [{ id: 'id', clientId: 'client', subject: 'account', email: '',
    tokens: { access: 'synthetic', refresh: null, expires: Date.now() + 600000, scope: 'chatgpt.tokens.use.direct' } }] };
  writeFileSync(join(directory, 'chatgpt-auth.enc'), Buffer.from(JSON.stringify(state)).reverse());
  const efforts: string[] = [];
  const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
    if (String(url).endsWith('/models')) return Response.json({ data: [{ id: 'auto' }] });
    const body = JSON.parse(String(init?.body));
    efforts.push(body.reasoning?.effort ?? 'default');
    return new Response('data: ' + JSON.stringify({ type: 'response.completed', response: {
      output: [{ type: 'message', content: [{ type: 'output_text', text: '{}' }] }],
      usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 } } }) + '\n\n');
  });
  const options = { directory, encryption: { isAsyncEncryptionAvailable: async () => true, encryptStringAsync: async (s: string) => Buffer.from(s).reverse(),
    decryptStringAsync: async (b: Buffer) => ({ result: b.reverse().toString(), shouldReEncrypt: false }) }, fetch: fetchImpl, openExternal: async () => {} };
  const service = await createAiProviderService(options);
  try {
    const request = { settings: SettingsSchema.parse({}), key: null, schema: z.json(), messages: [], purpose: 'source' as const,
      now: '2026-12-01T12:00:00+08:00', operationId: 'test', fetch: fetchImpl };
    await expect(service.completeJson(request)).rejects.toMatchObject({ code: 'NO_API_KEY' });
    await service.handlers.aiProviderConfigure(AiProviderConfigSchema.parse({ provider: 'chatgpt', chatgptReasoningEffort: 'medium' }));
    expect(service.isConfigured()).toBe(true);
    for (const effort of [undefined, 'none', 'low', 'high', 'max', 'inherit'] as const)
      expect((await service.completeJson(request, effort)).usage.model).toBe('auto');
    expect(efforts).toEqual(['medium', 'default', 'low', 'high', 'max', 'medium']);
    expect(fetchImpl).toHaveBeenCalledTimes(7);
    const restored = await createAiProviderService(options);
    expect(restored.activeProviderInfo().provider).toBe('chatgpt');
    await restored.handlers.aiProviderConfigure(AiProviderConfigSchema.parse({}));
    expect(restored.activeProviderInfo().provider).toBe('deepseek');
    restored.dispose();
  } finally { service.dispose(); rmSync(directory, { recursive: true, force: true }); }
});
