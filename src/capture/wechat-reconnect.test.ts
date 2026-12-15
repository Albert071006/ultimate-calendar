import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWechatBridgeFactory } from './wechat-bridge';
import { createCaptureService } from './service';
import { createCaptureStore } from './store';
import { createRepository } from '../storage/repository';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { vi.useRealTimers(); for (const close of cleanups.splice(0).reverse()) await close(); });
const accountId = 'wechat:wxid_synthetic', groupId = 'synthetic@chatroom';
async function until(check: () => boolean) {
  for (let n = 0; n < 150; n++) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 20)); }
  throw Error('Synthetic reader did not settle');
}
const candidates = [
  { id: 'wc:0123456789abcdef', maskedAccount: 'wxid_***1234', lastActiveAt: '2026-11-07T08:00:00+08:00' },
  { id: 'wc:1123456789abcdef', maskedAccount: 'ab***4567', lastActiveAt: null },
];
function fixture(errorCode: string, bound = true, entries = candidates, acceptedCandidateId?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'uc-wechat-reconnect-'));
  const worker = join(dir, 'worker.mjs'), ready = join(dir, 'ready'), trace = join(dir, 'trace.jsonl');
  writeFileSync(worker, `import { createInterface } from 'node:readline';
import { appendFileSync, existsSync } from 'node:fs';
const log = event => appendFileSync(${JSON.stringify(trace)}, JSON.stringify(event)+'\\n');
log({event:'start'});
const lines = createInterface({input:process.stdin});
lines.on('line', line => {
  const request = JSON.parse(line), ready = existsSync(${JSON.stringify(ready)});
  log({event:'request',action:request.action,accountId:request.accountId,accountCandidateId:request.accountCandidateId,ready});
  const data = request.action === 'status' ? {accountId:${JSON.stringify(accountId)},nickname:'合成微信'}
    : request.action === 'groups' ? [{id:${JSON.stringify(groupId)},name:'合成群'}]
    : {messages:[],nextCursor:null,complete:false};
  const chosen = ${JSON.stringify(acceptedCandidateId ?? null)};
  let result;
  if (ready || (chosen && request.action === 'status' && request.accountCandidateId === chosen)) {
    result = {id:request.id,ok:true,data};
  } else if (chosen && request.action === 'status' && request.accountCandidateId) {
    result = {id:request.id,ok:false,error:{code:'NOT_LOGGED_IN',message:'PRIVATE_ERROR_NEVER_SHOW',candidates:${JSON.stringify(entries)}}};
  } else {
    result = {id:request.id,ok:false,error:{code:${JSON.stringify(errorCode)},message:'PRIVATE_ERROR_NEVER_SHOW C:/private/wxid_synthetic',candidates:${JSON.stringify(entries)}}};
  }
  process.stdout.write(JSON.stringify(result)+'\\n');
});
lines.on('close', () => log({event:'closed'}));
`);
  const records = (): { event: string; action?: string; accountId?: string; accountCandidateId?: string; ready?: boolean }[] => existsSync(trace)
    ? readFileSync(trace, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  const path = join(dir, 'planner.sqlite'), repository = createRepository(path, { automaticBackup: () => {} });
  const store = createCaptureStore(path, { platform: 'wechat' });
  if (bound) store.saveConfig({ ...store.config(), accountId, groupIds: [groupId], enabled: true, analysisEnabled: true });
  const getToken = vi.fn(async () => { throw Error('WeChat must not read QQ credentials'); });
  const service = createCaptureService({ platform: 'wechat', store, repository,
    bridgeFactory: createWechatBridgeFactory({ python: process.execPath, worker, workdir: dir, requestTimeoutMs: 2000 }),
    credentials: { get: getToken, set: async () => {}, status: () => ({ configured: false }) },
    getApiKey: async () => null, extract: async () => { throw Error('No documents to extract'); },
    fetch: async () => { throw Error('AI must not be called'); },
  });
  cleanups.push(async () => {
    service.stop(); await until(() => !service.busy() && records().filter(r => r.event === 'start').length === records().filter(r => r.event === 'closed').length);
    store.close(); repository.close(); rmSync(dir, { recursive: true, force: true });
  });
  return { service, store, records, getToken, ready: () => writeFileSync(ready, 'synthetic login ready') };
}

describe('WeChat startup recovery without changing authorization', () => {
  it.each(['MULTIPLE_ACCOUNTS', 'ACCOUNT_SELECTION_REQUIRED'])('shows only masked directory metadata for %s', async code => {
    const f = fixture(code, false);
    const snapshot = await f.service.connect();
    expect(snapshot.error).toContain('多个微信账号');
    expect(snapshot.accountCandidates).toEqual(candidates);
    expect(JSON.stringify(snapshot)).not.toMatch(/wxid_synthetic|private|PRIVATE_ERROR/);
    f.ready();
    expect((await f.service.connect()).accountCandidates).toBeUndefined();
    expect(f.store.config().accountId).toBe(accountId);
  });

  it('connects an unbound multi-account user after selecting a masked candidate and blocks switching once bound', async () => {
    const f = fixture('MULTIPLE_ACCOUNTS', false, candidates, candidates[1]!.id);
    const discovered = await f.service.connect();
    expect(discovered.connection).toBe('error');
    expect(discovered.error).toContain('多个微信账号');
    expect(discovered.accountCandidates).toEqual(candidates);
    expect(JSON.stringify(discovered)).not.toMatch(/wxid_synthetic|private|PRIVATE_ERROR/);

    // Choosing a non-logged-in account keeps candidates visible with clear guidance.
    const wrong = await f.service.connect({ accountCandidateId: candidates[0]!.id });
    expect(wrong.connection).toBe('error');
    expect(wrong.error).toContain('改选下方其他账号');
    expect(wrong.accountCandidates).toEqual(candidates);
    expect(f.store.config().accountId).toBeNull();

    // Choosing the logged-in candidate verifies identity, binds accountId, and clears candidates.
    const connected = await f.service.connect({ accountCandidateId: candidates[1]!.id });
    expect(connected.connection).toBe('online');
    expect(connected.accountCandidates).toBeUndefined();
    expect(connected.config.accountId).toBe(accountId);
    expect(f.store.config().accountId).toBe(accountId);

    // Once bound, accountCandidateId cannot be used to bypass or switch bindings.
    await expect(f.service.connect({ accountCandidateId: candidates[0]!.id })).rejects.toThrow('解除原账号绑定');
  });

  it('discards candidates for missing directories', async () => {
    const snapshot = await fixture('ACCOUNT_NOT_FOUND', false).service.connect();
    expect(snapshot.error).toContain('未找到本机微信账号资料目录');
    expect(snapshot.accountCandidates).toBeUndefined();
  });

  it('rejects a raw identifier in the display label', async () => {
    const snapshot = await fixture('MULTIPLE_ACCOUNTS', false, [{ ...candidates[0]!, maskedAccount: 'wxid_synthetic' }]).service.connect();
    expect(snapshot.accountCandidates).toBeUndefined();
    expect(JSON.stringify(snapshot)).not.toContain('wxid_synthetic');
  });

  it.each(['ACCOUNT_SELECTION_REQUIRED', 'IDENTITY_UNAVAILABLE', 'ACCOUNT_NOT_FOUND', 'MULTIPLE_ACCOUNTS'])('automatically retries %s with the original account and group selection', async errorCode => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    vi.setSystemTime(new Date('2026-11-07T08:00:00+08:00'));
    const f = fixture(errorCode);
    await f.service.start();
    expect(f.service.snapshot()).toMatchObject({ connection: 'error', config: { accountId, groupIds: [groupId], enabled: true, analysisEnabled: true } });
    expect(f.service.snapshot().accountCandidates).toBeUndefined();
    expect(f.service.snapshot().error).toContain(errorCode === 'MULTIPLE_ACCOUNTS' ? '多个本地资料目录' : '自动重试');
    expect(JSON.stringify(f.service.snapshot())).not.toContain('PRIVATE_ERROR_NEVER_SHOW');
    // Keep it unavailable through one poll, then recover solely through the existing timer.
    await vi.advanceTimersByTimeAsync(5000); await until(() => !f.service.busy());
    expect(f.records().filter(r => r.event === 'start')).toHaveLength(2);
    f.ready();
    await vi.advanceTimersByTimeAsync(115_000);
    expect(f.records().filter(r => r.event === 'start')).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(5000); await until(() => !f.service.busy() && f.service.snapshot().connection === 'online');
    expect(f.service.snapshot()).toMatchObject({ connection: 'online', config: { accountId, groupIds: [groupId], enabled: true, analysisEnabled: true } });
    expect(f.records().filter(r => r.event === 'start')).toHaveLength(3);
    const requests = f.records().filter(r => r.event === 'request');
    expect(requests.every(r => r.accountId === accountId)).toBe(true);
    expect(requests.filter(r => !r.ready).every(r => r.action === 'status')).toBe(true);
    expect(requests.some(r => r.ready && r.action === 'history')).toBe(true);
    expect(f.getToken).not.toHaveBeenCalled();
  });

  it('keeps a verified changed account disabled and never reads its groups or messages', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    vi.setSystemTime(new Date('2026-11-07T08:00:00+08:00'));
    const f = fixture('ACCOUNT_CHANGED');
    await f.service.start();
    expect(f.service.snapshot()).toMatchObject({ connection: 'account-changed', config: { accountId, groupIds: [groupId], enabled: false, analysisEnabled: false } });
    f.ready(); await vi.advanceTimersByTimeAsync(300_000);
    expect(f.records().filter(r => r.event === 'start')).toHaveLength(1);
    expect(f.records().filter(r => r.event === 'request').map(r => r.action)).toEqual(['status']);
    expect(f.service.snapshot().connection).toBe('account-changed');
  });
});
