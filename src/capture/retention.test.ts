import { afterEach, describe, expect, it } from 'vitest';
import { createCaptureStore } from './store';
import { openDatabase } from '../storage/database';

const closers: (() => void)[] = [];
afterEach(() => { for (const close of closers.splice(0)) close(); });
const now = '2026-03-01T12:00:00+08:00';
const old = '2026-01-01T12:00:00+08:00';
const recent = '2026-02-20T12:00:00+08:00';
const policy = { retentionDays: 30, maxBytes: 1024 ** 3, now };
function setup() {
  const db = openDatabase(':memory:');
  const store = createCaptureStore(':memory:', { database: db });
  closers.push(() => db.close());
  store.saveConfig({ ...store.config(), enabled: true, accountId: 'test-account', groupIds: ['test-group'] });
  function add(id: string, at = old, content = Buffer.from(`synthetic-${id}`)) {
    const messageId = store.ingest([{ accountId: 'test-account', groupId: 'test-group', messageId: id, sentAt: at, importedAt: at, text: `通知 ${id}`, attachments: [{ name: `${id}.pdf`, kind: 'file' }] }]).ids[0]!;
    const attachment = store.attachments(messageId)[0]!;
    store.putAttachment(attachment.id, content);
    store.saveExtraction(attachment.id, { extractorVersion: 'synthetic-v1', chunks: [{ ordinal: 0, location: '第1页', text: `完整通知 ${id}`, imageDataUrl: null, status: 'ready', error: null }] });
    store.sealBatches({ now: at, force: true });
    const batch = store.claimBatch(at)!;
    store.saveResult(batch.id, { version: 2, units: [{ id: 'unit', attachmentId: attachment.id, text: 'duplicate-input'.repeat(50), imageDataUrl: 'duplicate-image' }],
      context: [{ text: 'context' }], completed: [{ key: 'key', value: { candidates: [
        { sourceIds: ['unaffected-message'], sourceQuote: '已提炼的证据', supportingSources: [{ sourceId: 'unit', quote: '附件原文逐字证据' }] },
        { title: '已付费的业务摘要', sourceIds: ['unit'], sourceQuote: '附件原文逐字证据', temporalEvidence: [{ quote: '附件原文逐字证据' }] },
      ] } }], final: true }, at);
    store.markApplied(batch.id, at);
    return { messageId, attachmentId: attachment.id, batchId: batch.id };
  }
  function status(id: string, status: string) {
    db.prepare("UPDATE capture_batches SET status=?,payload=json_set(payload,'$.status',?) WHERE id=?").run(status, status, id);
  }
  return { db, store, add, status };
}

describe('attachment retention', () => {
  it('previews without writes, clears only expired attachment caches, preserves text and AI output, and cannot re-bill cleared inputs', () => {
    const { db, store, add } = setup(); const a = add('old'), b = add('recent', recent);
    const revision = String(db.prepare("SELECT payload FROM capture_meta WHERE id='revision'").get()!['payload']);
    const preview = store.previewAttachmentRetention(policy);
    expect(preview.selectedAttachments).toBe(1); expect(preview.reclaimableBytes).toBeGreaterThan(0);
    expect(String(db.prepare("SELECT payload FROM capture_meta WHERE id='revision'").get()!['payload'])).toBe(revision);
    expect(store.cleanAttachments(policy)).toEqual(preview);
    expect(store.message(a.messageId)).toMatchObject({ text: '通知 old', deleted: false });
    expect(store.attachment(a.attachmentId)).toMatchObject({ status: 'deleted', hash: null, locator: null });
    expect(store.listChunks(a.attachmentId).total).toBe(0);
    expect(store.readAttachmentBytes(b.attachmentId)).not.toBeNull();
    expect(store.batch(a.batchId)?.result).toMatchObject({ completed: [{ value: { candidates: [
      { sourceQuote: '已提炼的证据', supportingSources: [{ sourceId: 'unit', quote: '' }] },
      { title: '已付费的业务摘要', sourceQuote: '', temporalEvidence: [] },
    ] } }], attachmentsCleared: true });
    expect(JSON.stringify(store.batch(a.batchId)?.result)).not.toContain('duplicate-input');
    expect(() => store.reanalyzeBatch(a.batchId)).toThrow('附件缓存已清理');
    expect(store.claimBatch()).toBeNull();
    expect(store.cleanAttachments(policy)).toMatchObject({ selectedAttachments: 0, reclaimableBytes: 0 });
  });

  it.each(['pending', 'preparing', 'requesting', 'uncertain', 'result-ready', 'failed'])('protects %s batches even when over budget', batchStatus => {
    const { store, add, status } = setup(); const a = add('protected'); status(a.batchId, batchStatus);
    expect(store.cleanMessages({ messageRetentionMode: 'after-analysis' })).toMatchObject({ protectedMessages: 1, selectedMessages: 0 });
    const result = store.cleanAttachments({ ...policy, maxBytes: 1 });
    expect(result).toMatchObject({ selectedAttachments: 0, protectedAttachments: 1, reclaimableBytes: 0 });
    expect(result.overBudgetBytes).toBeGreaterThan(0);
    expect(store.readAttachmentBytes(a.attachmentId)).not.toBeNull();
  });

  it('retains a shared BLOB when a protected batch still uses it', () => {
    const { store, add, status } = setup(); const shared = Buffer.from('same-document');
    const a = add('old', old, shared), b = add('pending', old, shared); status(b.batchId, 'pending');
    const result = store.cleanAttachments(policy);
    expect(result).toMatchObject({ selectedAttachments: 1, protectedAttachments: 1 });
    expect(store.readAttachmentBytes(a.attachmentId)).toBeNull();
    expect(store.readAttachmentBytes(b.attachmentId)).toEqual(shared);
    expect(store.stats().attachmentBytes).toBe(shared.length);
  });

  it('frees shared BLOBs only after every eligible reference is selected', () => {
    const { store, add } = setup(); const shared = Buffer.from('same-document');
    add('first', old, shared); add('second', old, shared);
    const result = store.cleanAttachments(policy);
    expect(result.selectedAttachments).toBe(2); expect(result.remainingBytes).toBe(0);
    expect(store.stats().attachmentBytes).toBe(0);
  });

  it('protects pending and unfinished task evidence and clears only the retired source body', () => {
    const { db, store, add } = setup(); const pending = add('pending'), active = add('active'), finished = add('finished');
    db.exec('CREATE TABLE records(kind TEXT,id TEXT,payload TEXT); CREATE TABLE ledger_state(id TEXT,payload TEXT);');
    const insert = (kind: string, id: string, value: unknown) => db.prepare('INSERT INTO records VALUES(?,?,?)').run(kind, id, JSON.stringify(value));
    for (const [name, data] of [['pending', pending], ['active', active], ['finished', finished]] as const) {
      insert('source', `s-${name}`, { captureRef: { messageId: data.messageId, attachmentId: data.attachmentId }, text: '正式提炼正文', status: 'needs-review' });
      insert('candidate', `c-${name}`, { sourceIds: [`s-${name}`], status: name === 'pending' ? 'pending' : 'accepted', taskId: name });
    }
    insert('task', 'active', { status: 'open', candidateId: 'c-active' });
    insert('task', 'finished', { status: 'done', candidateId: 'c-finished' });
    insert('course', 'course', { title: '合成课程' });
    db.prepare('INSERT INTO ledger_state VALUES(?,?)').run('ledger', '{"synthetic":true}');
    expect(store.previewMessageRetention({ messageRetentionMode: 'after-analysis' })).toMatchObject({ selectedMessages: 1, protectedMessages: 2 });
    const beforeRecords = db.prepare('SELECT * FROM records').all(), beforeLedger = db.prepare('SELECT * FROM ledger_state').all();
    expect(store.cleanAttachments(policy)).toMatchObject({ selectedAttachments: 1, protectedAttachments: 2 });
    expect(store.readAttachmentBytes(pending.attachmentId)).not.toBeNull();
    expect(store.readAttachmentBytes(active.attachmentId)).not.toBeNull();
    expect(store.readAttachmentBytes(finished.attachmentId)).toBeNull();
    expect(db.prepare("SELECT * FROM records WHERE id != 's-finished'").all()).toEqual(beforeRecords.filter(row => row.id !== 's-finished'));
    expect(JSON.parse(String(db.prepare("SELECT payload FROM records WHERE id='s-finished'").get()!.payload))).toMatchObject({ captureRef: { cleared: true }, text: '这份采集原文已清理。' });
    expect(db.prepare('SELECT * FROM ledger_state').all()).toEqual(beforeLedger);
  });

  it('uses elapsed retention days and stops capacity cleanup as soon as the target is reached', () => {
    const { store, add } = setup(); const boundary = '2026-01-30T12:00:00+08:00';
    const first = add('first', boundary, Buffer.alloc(4096, 1)), second = add('second', recent, Buffer.alloc(4096, 2));
    expect(store.previewAttachmentRetention(policy).selectedAttachments).toBe(0);
    expect(store.previewAttachmentRetention({ ...policy, now: '2026-03-01T12:00:01+08:00' }).selectedAttachments).toBe(1);
    const total = store.previewAttachmentRetention(policy).totalBytes;
    expect(store.cleanAttachments({ ...policy, maxBytes: total - 1 }).selectedAttachments).toBe(1);
    expect(store.readAttachmentBytes(first.attachmentId)).toBeNull();
    expect(store.readAttachmentBytes(second.attachmentId)).not.toBeNull();
  });
});

describe('automatic original retention', () => {
  it('keeps unbatched, recent and future event evidence, tombstones expired text without deleting its file', () => {
    const { db, store, add } = setup();
    const expired = add('expired'), future = add('future'), fresh = add('fresh', recent);
    db.exec('CREATE TABLE records(kind TEXT,id TEXT,payload TEXT)');
    const insert = db.prepare('INSERT INTO records VALUES(?,?,?)');
    insert.run('source', 's', JSON.stringify({ captureRef: { messageId: future.messageId } }));
    insert.run('candidate', 'c', JSON.stringify({ sourceIds: ['s'], status: 'accepted' }));
    insert.run('block', 'b', JSON.stringify({ candidateId: 'c', start: '2026-04-01T12:00:00+08:00', completed: false }));
    const input = { accountId: 'test-account', groupId: 'test-group', messageId: 'waiting', sentAt: old, text: '待分批' };
    store.ingest([input]);
    expect(store.cleanAttachments({ ...policy, attachmentRetentionMode: 'never', maxBytes: 1 })).toMatchObject({ selectedAttachments: 0, reclaimableBytes: 0, overBudgetBytes: 0 });
    expect(store.cleanMessages({}).selectedMessages).toBe(0);
    const rules = { messageRetentionMode: 'days' as const, messageDays: 30, now };
    const preview = store.previewMessageRetention(rules);
    expect(preview).toMatchObject({ totalMessages: 4, protectedMessages: 2, eligibleMessages: 2, selectedMessages: 1 });
    expect(preview.reclaimableBytes).toBeGreaterThan(0);
    expect(store.cleanMessages(rules)).toEqual(preview);
    expect(store.message(expired.messageId)).toMatchObject({ deleted: true, text: '', segments: [], senderId: null, senderName: '' });
    expect(store.batch(expired.batchId)?.result).toEqual({ cleaned: true });
    expect(store.readAttachmentBytes(expired.attachmentId)).not.toBeNull();
    expect(store.ingest([{ ...input, messageId: 'expired' }])).toMatchObject({ duplicates: 1, inserted: 0 });
    expect(store.message(fresh.messageId)?.deleted).toBe(false);
    expect(store.cleanMessages({ messageRetentionMode: 'after-analysis', now }).selectedMessages).toBe(1);
    expect(store.message(future.messageId)?.deleted).toBe(false);
    expect(store.cleanAttachments({ ...policy, attachmentRetentionMode: 'after-analysis' }).selectedAttachments).toBe(2);
  });
});
