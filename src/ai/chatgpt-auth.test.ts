import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { createChatgptAuth } from './chatgpt-auth';

const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });
function fixture(alg = 'RS256', available = true) {
  const directory = mkdtempSync(join(tmpdir(), 'calendar-auth-'));
  const file = join(directory, 'chatgpt-auth.enc');
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const { publicKey, privateKey } = alg === 'RS256' ? generateKeyPairSync('rsa', { modulusLength: 2048 })
    : generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwks = { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'test', alg }] };
  let time = Date.now(), subject = 'one', query: URLSearchParams, fail = false, rotations = 0;
  const overrides: Record<string, unknown> = {};
  let corrupt = false;
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const transport = vi.fn<typeof fetch>(async (url, init) => {
    expect(init?.redirect).toBe('error');
    expect(new URL(String(url)).origin).toBe('https://auth.openai.com');
    if (String(url).endsWith('jwks.json')) return Response.json(jwks);
    if (String(url).endsWith('openid-configuration')) return Response.json({ revocation_endpoint: 'https://auth.openai.com/revoke' });
    if (String(url).endsWith('/revoke')) return Response.json({});
    const body = init!.body as URLSearchParams;
    expect(String(url)).toBe('https://auth.openai.com/api/accounts/oauth/token');
    const base = { token_type: 'Bearer', expires_in: 120, scope: 'openid chatgpt.tokens.use.direct' };
    if (body.get('grant_type') === 'refresh_token') {
      rotations++;
      if (fail) return Response.json({ error: 'invalid_grant' }, { status: 400 });
      return Response.json({ ...base, refresh_token: 'rotated-' + rotations, access_token: 'new-access' });
    }
    expect(createHash('sha256').update(body.get('code_verifier')!).digest('base64url')).toBe(query.get('code_challenge'));
    const payload = { iss: 'https://auth.openai.com', aud: 'client', sub: subject, email: subject + '@example.org',
      exp: time / 1000 + 300, iat: time / 1000, nonce: query.get('nonce'), ...overrides };
    const input = encode({ alg, kid: 'test' }) + '.' + encode(payload);
    const signature = sign('sha256', Buffer.from(input), { key: privateKey, dsaEncoding: 'ieee-p1363' });
    if (corrupt) signature[0] = signature[0]! ^ 1;
    return Response.json({ ...base, access_token: 'private-access-' + subject, refresh_token: 'private-refresh',
      id_token: input + '.' + signature.toString('base64url') });
  });
  const options = { directory, fetch: transport, now: () => time,
    encryption: { isAsyncEncryptionAvailable: async () => available,
      encryptStringAsync: async (s: string) => Buffer.from(s).reverse(),
      decryptStringAsync: async (b: Buffer) => ({ result: Buffer.from(b).reverse().toString(), shouldReEncrypt: false }) },
    openExternal: async (url: string) => { query = new URL(url).searchParams; } };
  const auth = createChatgptAuth(options);
  cleanup.push(auth.dispose);
  async function login(sub = 'one') {
    subject = sub;
    await auth.startLogin();
    expect(query.get('client_id')).toBe('dynamic_agent_client');
    expect(query.get('agent_name_hint')).toBe('Ultimate Calendar');
    expect(query.get('code_challenge_method')).toBe('S256');
    const callback = new URL(query.get('redirect_uri')!);
    expect(callback.hostname).toBe('127.0.0.1');
    expect(+callback.port).toBeGreaterThanOrEqual(49152);
    callback.search = new URLSearchParams({ state: 'invalid', client_id: 'client', code: 'synthetic' }).toString();
    expect((await fetch(callback)).status).toBe(400);
    callback.searchParams.set('state', query.get('state')!);
    const response = await fetch(callback);
    expect(response.headers.get('content-security-policy')).toContain("default-src 'none'");
    return response.status;
  }
  return { auth, options, login, file, overrides, transport, advance() { time += 61000; },
    corruptSignature() { corrupt = true; }, fail() { fail = true; }, rotations: () => rotations };
}
it.each(['RS256', 'ES256'])('verifies PKCE and %s and reopens only encrypted state', async alg => {
  const f = fixture(alg);
  expect(await f.login()).toBe(200);
  expect(readFileSync(f.file).toString()).not.toContain('private-');
  expect(JSON.stringify(f.auth.getStatus())).not.toContain('private-');
  const restored = createChatgptAuth(f.options);
  expect(await restored.getAccessToken()).toBe('private-access-one');
  restored.dispose();
});
it('rejects incorrect claims and supports cancellation and session-only login', async () => {
  const f = fixture('ES256', false);
  for (const invalid of [{ nonce: 'wrong' }, { iss: 'other' }, { aud: ['client', 'another'] }, { azp: 'other' }, { exp: 1 }, { iat: 9e10 }, { sub: '' }]) {
    Object.assign(f.overrides, invalid);
    expect(await f.login()).toBe(400);
    expect(f.auth.getStatus().authenticated).toBe(false);
    for (const key of Object.keys(invalid)) delete f.overrides[key];
  }
  expect(await f.login()).toBe(200);
  expect(f.auth.getStatus().error).toContain('本次运行');
  expect(existsSync(f.file)).toBe(false);
  await f.auth.startLogin();
  f.auth.cancelLogin();
  expect(f.auth.getStatus().pendingLogin).toBe(false);
});
it('serializes rotation and retires an invalid grant on disk', async () => {
  const f = fixture('ES256');
  await f.login();
  f.advance();
  expect(await Promise.all([f.auth.getAccessToken(), f.auth.getAccessToken()])).toEqual(['new-access', 'new-access']);
  expect(f.rotations()).toBe(1);
  f.advance(); f.fail();
  await expect(f.auth.getAccessToken()).rejects.toMatchObject({ code: 'AUTH' });
  const restored = createChatgptAuth(f.options);
  await expect(restored.getAccessToken()).rejects.toMatchObject({ code: 'AUTH' });
  expect(f.rotations()).toBe(2);
  restored.dispose();
});
it('selects and revokes only the active account', async () => {
  const f = fixture('ES256');
  await f.login();
  const id = f.auth.getStatus().activeAccountId!;
  await f.login('two');
  await f.auth.selectAccount(id);
  expect(await f.auth.getAccessToken()).toBe('private-access-one');
  await f.auth.logout();
  expect(f.transport.mock.calls.at(-1)?.[0]).toBe('https://auth.openai.com/revoke');
  expect(await f.auth.getAccessToken()).toBe('private-access-two');
});

it.each(['RS256', 'ES256'])('rejects forged %s signatures before saving', async alg => {
  const f = fixture(alg);
  f.corruptSignature();
  expect(await f.login()).toBe(400);
  expect(f.auth.getStatus().authenticated).toBe(false);
  expect(existsSync(f.file)).toBe(false);
});
