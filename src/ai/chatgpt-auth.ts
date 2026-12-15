import { createHash, createPublicKey, randomBytes, randomInt, randomUUID, verify, type JsonWebKey } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { atomicWrite, type AsyncEncryption } from '../electron/key-store';
import { WorkflowError } from './deepseek';

const ISSUER = 'https://auth.openai.com';
const RESOURCE = 'https://api.openai.com/v1';
const AUTHORIZE = ISSUER + '/api/accounts/authorize';
const TOKEN = ISSUER + '/api/accounts/oauth/token';
const SCOPES = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
const secret = () => randomBytes(32).toString('base64url');
const authError = (message = 'ChatGPT 授权已失效，请重新登录') => new WorkflowError('AUTH', message);
const required = z.string().min(1);
const Tokens = z.object({ access: required, refresh: required.nullable(), expires: z.number(), scope: z.string() });
const Account = z.object({ id: required, subject: required, clientId: required, email: z.string(), tokens: Tokens.nullable() });
const Store = z.object({ hostId: required, activeAccountId: required.nullable(), accounts: z.array(Account) });
type Entry = z.infer<typeof Account>;
type Jwks = { keys: JsonWebKey[] };
const enabled = (a?: Entry) => !!a?.tokens?.scope.split(/\s+/).includes('chatgpt.tokens.use.direct');
export interface AuthOptions {
  directory: string;
  encryption: AsyncEncryption;
  openExternal(url: string): Promise<unknown>;
  fetch?: typeof fetch;
  jwks?: Jwks;
  now?: () => number;
  selectCallbackPort?: () => number;
  onChanged?(credentialsChanged: boolean): void;
}

export function createChatgptAuth(options: AuthOptions) {
  const now = options.now ?? Date.now;
  const file = join(options.directory, 'chatgpt-auth.enc');
  const encryption = options.encryption;
  let state: z.infer<typeof Store> = { hostId: 'urn:uuid:' + randomUUID(), activeAccountId: null, accounts: [] };
  let error: string | null = null, memoryOnly = false, locked = false;
  let pending: AbortController | undefined;
  const lifetime = new AbortController();
  const changed = (credentialsChanged = false) => {
    try { options.onChanged?.(credentialsChanged); } catch { /* Observers cannot invalidate a saved authorization. */ }
  };
  const active = () => state.accounts.find(a => a.id === state.activeAccountId);
  const ready = (async () => {
    try {
      memoryOnly = !await encryption.isAsyncEncryptionAvailable().catch(() => false);
      if (memoryOnly) return;
      const bytes = await readFile(file);
      state = Store.parse(JSON.parse((await encryption.decryptStringAsync(bytes)).result));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
        locked = true;
        error = '无法读取 ChatGPT 加密资料，已保留原文件，请重启后重试';
      }
    }
  })();
  let queue = ready;
  function serial<T>(fn: () => Promise<T>) {
    const task = queue.then(() => {
      if (locked) throw authError(error!);
      lifetime.signal.throwIfAborted();
      return fn();
    });
    queue = task.then(() => {}, () => {});
    return task;
  }
  async function save(notify = true, credentialsChanged = true) {
    if (!memoryOnly) {
      try { await atomicWrite(file, await encryption.encryptStringAsync(JSON.stringify(state))); }
      catch { throw new WorkflowError('STORAGE', '无法保存 ChatGPT 加密资料，请检查系统加密与磁盘'); }
    }
    if (notify) changed(credentialsChanged);
  }
  async function request(url: string, params?: Record<string, string>, signal?: AbortSignal) {
    if (!/^https:\/\/auth\.openai\.com\//.test(url) || new URL(url).origin !== ISSUER) throw authError();
    try {
      const response = await (options.fetch ?? fetch)(url, {
        redirect: 'error', credentials: 'omit', signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(20000), ...(signal ? [signal] : [])]),
        ...(params ? { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params) } : {}),
      });
      if (!response.ok) throw authError();
      return await response.json();
    } catch (e) {
      if (e instanceof WorkflowError) throw e;
      throw new WorkflowError('NETWORK', '无法连接 OpenAI 登录服务，请重试', true);
    }
  }
  async function identity(jwt: string, clientId: string, nonce?: string, subject?: string, signal?: AbortSignal) {
    try {
      const parts = jwt.split('.');
      if (parts.length !== 3 || !parts.every(p => /^[\w-]+$/.test(p))) throw authError();
      const decode = (i: number) => JSON.parse(Buffer.from(parts[i]!, 'base64url').toString());
      const { alg, kid } = z.object({ alg: z.enum(['RS256', 'ES256']), kid: required }).parse(decode(0));
      const keys: Jwks = options.jwks ?? await request(ISSUER + '/.well-known/jwks.json', undefined, signal);
      const jwk = keys.keys.find(k => k.kid === kid && (!k.use || k.use === 'sig') && (!k.alg || k.alg === alg)
        && (alg === 'RS256' ? k.kty === 'RSA' : k.kty === 'EC' && k.crv === 'P-256'));
      if (!jwk) throw authError();
      const key = createPublicKey({ key: jwk, format: 'jwk' });
      if (!verify('sha256', Buffer.from(parts[0] + '.' + parts[1]), alg === 'ES256' ? { key, dsaEncoding: 'ieee-p1363' } : key,
        Buffer.from(parts[2]!, 'base64url'))) throw authError();
      const claims = z.object({
        iss: z.literal(ISSUER), aud: z.union([required, z.array(required)]), azp: required.optional(), sub: required,
        exp: z.number(), iat: z.number(), nbf: z.number().optional(), nonce: required.optional(), email: z.string().default(''),
      }).parse(decode(1));
      const aud = [claims.aud].flat(), seconds = now() / 1000;
      if (!aud.includes(clientId) || ((aud.length > 1 || claims.azp !== undefined) && claims.azp !== clientId)
        || claims.exp <= seconds || claims.iat > seconds + 60 || claims.iat >= claims.exp || (claims.nbf ?? 0) > seconds + 60
        || (nonce && claims.nonce !== nonce) || (subject && subject !== claims.sub)) throw authError();
      return claims;
    } catch { throw authError('OpenAI 身份验证失败，请重新登录'); }
  }
  function tokens(data: Record<string, unknown>, previous?: z.infer<typeof Tokens>) {
    const result = z.object({ token_type: z.string().regex(/^bearer$/i), access_token: required, expires_in: z.number().positive(),
      refresh_token: required.optional(), scope: z.string().optional() }).safeParse(data);
    if (!result.success) throw authError();
    const t = result.data;
    if (previous && (!t.refresh_token || t.refresh_token === previous.refresh)) throw authError();
    return { access: t.access_token, refresh: t.refresh_token ?? null, expires: now() + t.expires_in * 1000, scope: t.scope ?? previous?.scope ?? '' };
  }

  function getStatus() {
    const a = active();
    const warning = memoryOnly ? '系统加密暂不可用，登录仅在本次运行有效' : '';
    return {
      authenticated: !!a?.tokens && (!!a.tokens.refresh || a.tokens.expires > now()),
      planEnabled: enabled(a), pendingLogin: !!pending, activeAccountId: state.activeAccountId,
      accounts: state.accounts.map((entry, i) => ({ id: entry.id, email: entry.email, label: entry.email || 'ChatGPT 账号 ' + (i + 1), planEnabled: enabled(entry) })),
      error: [error, warning].filter(Boolean).join('。') || null,
    };
  }
  function cancelLogin() { pending?.abort(); }
  async function startLogin({ accountId }: { accountId?: string } = {}) {
    await ready;
    if (locked || lifetime.signal.aborted) throw authError(error ?? undefined);
    const account = state.accounts.find(a => a.id === accountId);
    if (accountId && !account) throw authError('未找到该账号');
    cancelLogin();
    const attempt = pending = new AbortController();
    const { signal } = attempt;
    const verifier = secret(), csrf = secret(), nonce = secret();
    let redirect = '', used = false;
    error = null;
    const server = createServer(async (req, res) => {
      const respond = (status: number, message: string) => {
        res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
          'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'", 'Referrer-Policy': 'no-referrer', Connection: 'close' });
        res.end('<!doctype html><html lang="zh"><title>终极日历 · ChatGPT</title><p>' + message + '</p></html>');
      };
      let url: URL;
      try { url = new URL(req.url!, redirect); } catch { return respond(400, '无效回调'); }
      const query = url.searchParams;
      if (query.getAll('state').length !== 1 || req.method !== 'GET' || url.host !== req.headers.host || url.origin + url.pathname !== redirect
        || signal.aborted || used || query.get('state') !== csrf) return respond(400, '无效回调');
      used = true;
      try {
        const code = query.get('code'), clientId = query.get('client_id') ?? account?.clientId;
        if (query.has('error') || !code || !clientId || clientId === 'dynamic_agent_client' || (account && clientId !== account.clientId))
          throw authError('授权取消或注册信息不完整，请重新登录');
        const data = await request(TOKEN, { grant_type: 'authorization_code', client_id: clientId, code,
          code_verifier: verifier, redirect_uri: redirect, resource: RESOURCE }, signal);
        const claims = await identity(data.id_token, clientId, nonce, account?.subject, signal);
        const next = tokens(data);
        await serial(async () => {
          signal.throwIfAborted();
          const entry = account ?? state.accounts.find(a => a.subject === claims.sub) ?? { id: randomUUID() };
          const updated = { ...entry, clientId, subject: claims.sub, email: claims.email, tokens: next };
          const previous = state;
          state = { ...state, accounts: [...state.accounts.filter(a => a.id !== entry.id), updated], activeAccountId: updated.id };
          error = null;
          try { await save(); } catch (e) { state = previous; throw e; }
        });
        respond(200, enabled(active()) ? '登录成功，可以关闭此页并返回终极日历。' : '已登录，但未授权使用会员额度。');
      } catch (e) {
        if (!signal.aborted) error = e instanceof WorkflowError ? e.message : '登录未完成，请重试';
        respond(400, '登录未完成，请返回终极日历重试。');
      } finally { attempt.abort(); }
    });
    const timer = setTimeout(() => { error = '登录超时，请重试'; attempt.abort(); }, 300000);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      server.close();
      if (pending === attempt) pending = undefined;
      changed();
    });
    try {
      for (let i = 0; i < 32; i++) {
        const port = options.selectCallbackPort?.() ?? randomInt(49152, 65536);
        if (!Number.isInteger(port) || port < 49152 || port > 65535) throw authError();
        try {
          await new Promise<void>((resolve, reject) => {
            const failed = (e: Error) => { server.off('listening', listening); reject(e); };
            const listening = () => { server.off('error', failed); resolve(); };
            server.once('error', failed);
            server.once('listening', listening);
            server.listen({ host: '127.0.0.1', port, exclusive: true });
          });
          redirect = 'http://127.0.0.1:' + port + '/auth/callback';
          break;
        } catch { if (signal.aborted) break; }
      }
      if (!redirect || signal.aborted) { server.close(); throw authError(); }
      const query = new URLSearchParams({ client_id: account?.clientId ?? 'dynamic_agent_client', ext_agent_host_id: state.hostId,
        response_type: 'code', redirect_uri: redirect, scope: SCOPES, resource: RESOURCE, state: csrf, nonce,
        code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url') });
      if (!account) query.set('agent_name_hint', 'Ultimate Calendar');
      else if (!enabled(account)) query.set('prompt', 'consent');
      await options.openExternal(AUTHORIZE + '?' + query);
      changed();
    } catch { attempt.abort(); throw authError('无法启动本机回调或打开登录浏览器，请重试'); }
  }

  function getAccessToken({ signal }: { signal?: AbortSignal } = {}) {
    return serial(async () => {
      signal?.throwIfAborted();
      const a = active();
      if (!a?.tokens) throw authError('请先登录 ChatGPT 账号');
      if (!enabled(a)) throw authError('请重新登录并授权使用 ChatGPT 会员额度');
      const old = a.tokens;
      if (old.expires > now() + 60000) return old.access;
      // Retire the old refresh token on disk before sending it, even across crashes.
      a.tokens = null;
      await save(false);
      try {
        if (!old.refresh) throw authError();
        const data = await request(TOKEN, { grant_type: 'refresh_token', client_id: a.clientId, refresh_token: old.refresh, resource: RESOURCE }, signal);
        if (data.id_token !== undefined) await identity(data.id_token, a.clientId, undefined, a.subject, signal);
        a.tokens = tokens(data, old);
        error = null;
        await save(true, false);
      } catch {
        a.tokens = null;
        error = 'ChatGPT 续期失败，请重新登录';
        changed();
        throw authError(error);
      }
      if (!enabled(a)) throw authError('会员额度权限已关闭，请重新授权');
      return a.tokens.access;
    });
  }
  function selectAccount(id: string) {
    cancelLogin();
    return serial(async () => {
      if (!state.accounts.some(a => a.id === id)) throw authError('未找到该账号');
      state.activeAccountId = id;
      error = null;
      await save();
    });
  }
  function logout() {
    cancelLogin();
    return serial(async () => {
      const a = active();
      if (!a) return;
      state.accounts = state.accounts.filter(entry => entry !== a);
      state.activeAccountId = state.accounts[0]?.id ?? null;
      error = null;
      await save();
      if (!a.tokens) return;
      try {
        const metadata = await request(ISSUER + '/.well-known/openid-configuration');
        if (metadata.issuer !== undefined && metadata.issuer !== ISSUER) throw authError();
        const endpoint = required.parse(metadata.revocation_endpoint);
        await request(endpoint, { client_id: a.clientId, token: a.tokens.refresh ?? a.tokens.access,
          token_type_hint: a.tokens.refresh ? 'refresh_token' : 'access_token' });
      } catch { /* Local logout remains effective when revocation is unavailable. */ }
    });
  }
  return { ready, getStatus, startLogin, cancelLogin, selectAccount, logout, getAccessToken,
    dispose() { lifetime.abort(); cancelLogin(); } };
}
