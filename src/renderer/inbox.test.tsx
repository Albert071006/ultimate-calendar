// @vitest-environment happy-dom
import { renderWithFeedback as render } from '../../tests/feedback-host';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { CandidateSchema, SnapshotSchema, SourceSchema, type CandidateInput, type Candidate, type Settings, type Snapshot, type Source } from '../shared/contracts';
import type { HostCapabilities } from '../shared/client';
import { Inbox } from './components/Inbox';
import type { PlannerUI } from './hooks/usePlanner';
import { MobileProvider } from './mobile/layout';

afterEach(() => { cleanup(); vi.useRealTimers(); });
const now = '2026-10-23T12:00:00+08:00';
const make = (id: string, extra: Partial<CandidateInput & Pick<Candidate, 'createdAt' | 'updatedAt'>> = {}) => CandidateSchema.parse({ id, title: id, version: 1, createdAt: now, updatedAt: now, sourceIds: ['source'], ...extra });
function view(candidates: ReturnType<typeof make>[], settings: Partial<Settings> = {}, host?: HostCapabilities, options: { mobile?: boolean; sources?: Source[]; pending?: string[]; focus?: string; beforeRender?: (snapshot: Snapshot) => void } = {}) {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date(now));
  const snapshot = SnapshotSchema.parse({ schemaVersion: 1, sources: options.sources ?? [SourceSchema.parse({ id: 'source', version: 1, createdAt: now, updatedAt: now, kind: 'text', text: '保留原通知', label: '合成通知群', sentAt: '2026-10-23T10:42:00+08:00', importedAt: now })], candidates, tasks: [], blocks: [], goals: [], courses: [], courseExceptions: [], preferences: [], feedback: [], settings, journal: [], tokenUsage: [], keyStatus: { configured: false, sessionOnly: false } });
  const receipt = { status: 'applied', transactionId: 'tx-1', message: '已保存' };
  const mutate = vi.fn(async (_mutations: unknown[], onApplied?: (result: typeof receipt) => void) => {
    onApplied?.(receipt);
    return receipt;
  });
  const undo = vi.fn(async (_id?: string) => {}), edit = vi.fn(), openSource = vi.fn();
  const ui = { busy: !!options.pending?.length, isPending: (target: string) => options.pending?.some(id => target === `candidate:${id}`) ?? false, mutate, undo, notice: '', error: '' } as unknown as PlannerUI;
  options.beforeRender?.(snapshot);
  const result = render(<MobileProvider mobile={options.mobile ?? false}><Inbox snapshot={snapshot} ui={ui} select={() => {}} edit={edit} importMessage={() => {}} openSource={openSource} host={host} focus={options.focus} /></MobileProvider>);
  return { snapshot, mutate, undo, edit, openSource, ...result };
}
const list = () => screen.getByRole('region', { name: '通知列表' });
const detail = () => screen.getByRole('article', { name: '通知详情' });
const tab = (name: RegExp) => fireEvent.click(screen.getByRole('tab', { name }));

describe('notice detail', () => {
  it.each([false, true])('shows a known day even without a clock, and recovers spaced clocks without mutating the snapshot (mobile=%s)', mobile => {
    const dateOnly = '10月24日活动，具体钟点另行通知';
    const timed = '10月25日晚上 7 点开会';
    const sources = [SourceSchema.parse({ id: 'source', version: 1, createdAt: now, updatedAt: now, importedAt: now, kind: 'text', text: `${dateOnly}。${timed}。`, sentAt: now })];
    const f = view([
      make('日期已知', { sourceQuote: dateOnly, temporalEvidence: [{ field: 'eventStart', basis: 'explicit', quote: '10月24日' }] }),
      make('旧卡补时', { sourceQuote: timed, temporalEvidence: [{ field: 'eventStart', basis: 'explicit', quote: timed }] }),
    ], {}, undefined, { mobile, sources });
    expect(within(list()).getByText(/10月24日.*钟点待核对/)).toBeTruthy();
    expect(within(list()).getByText(/19:00/)).toBeTruthy();
    expect(within(list()).queryByText('时间未说明')).toBeNull();
    expect(f.snapshot.candidates.every(c => c.eventStart === null)).toBe(true);
  });
  it.each([false, true])('keeps other notices and navigation usable while one notice saves (mobile=%s)', mobile => {
    const result = view([make('正在提交的通知'), make('另一条通知')], {}, undefined, { mobile, pending: ['正在提交的通知'] });
    expect((within(list()).getByRole('button', { name: '接受 正在提交的通知' }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(list()).getByRole('button', { name: '忽略 正在提交的通知' }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(list()).getByRole('button', { name: '接受 另一条通知' }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(within(list()).getByRole('button', { name: '另一条通知' }));
    expect(result.mutate).not.toHaveBeenCalled();
    expect(result.snapshot.candidates.every(candidate => candidate.status === 'pending')).toBe(true);
  });
  it('opens the notice tutorial without accepting the notice or repeating it for each source', async () => {
    const sourceAttachments = vi.fn(async () => ({ ok: true as const, data: { attachments: [{ id: 'tutorial', name: '合成操作教程.docx', status: 'available' as const }], unavailableSources: 0 } }));
    const sourceAttachmentOpen = vi.fn(async () => ({ ok: true as const, data: { opened: true as const } }));
    const f = view([make('合成安全学习')], {}, { sourceAttachments, sourceAttachmentOpen } as unknown as HostCapabilities);
    const open = await screen.findByRole('button', { name: '打开附件 合成操作教程.docx' });
    expect(sourceAttachmentOpen).not.toHaveBeenCalled();
    fireEvent.keyDown(open, { key: 'a' });
    expect(f.mutate).not.toHaveBeenCalled();
    fireEvent.click(open);
    await waitFor(() => expect(sourceAttachmentOpen).toHaveBeenCalledWith({ sourceIds: ['source'], attachmentId: 'tutorial' }));
    expect(f.mutate).not.toHaveBeenCalled();
  });

  it('keeps long action and benefit details collapsed, preserves their wording, and resets on another notice', () => {
    const action = `先按通知完成合成训练${'并核对合成资料'.repeat(20)}。\n补充：操作说明末尾仍保留。`;
    const benefit = `可获得合成结业证明。\n${'合成证明领取说明。'.repeat(20)}`;
    const potentialBenefit = `可能结识同学。\n${'这是待核对的合成推测。'.repeat(20)}`;
    const f = view([make('报名合成训练', { action, benefit, benefitKind: 'stated', potentialBenefit }), make('另一条训练', { action, benefit, benefitKind: 'stated' })]);
    const facts = detail().querySelector('.a2-ib-facts')! as HTMLElement;
    expect(within(facts).getByText('报名合成训练')).toBeTruthy();
    expect(within(facts).getByText('可获得合成结业证明。').querySelector('.tag')!.textContent).toBe('原文写明');
    expect(within(facts).getByText('可能结识同学。').querySelector('.tag')!.textContent).toBe('AI 推测');
    expect(within(facts).queryByRole('region')).toBeNull();
    const expand = within(facts).getByRole('button', { name: '展开行动详情' });
    expect(expand.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(expand);
    expect(expand.getAttribute('aria-expanded')).toBe('true');
    const actionDetails = within(facts).getByRole('region', { name: '行动详情' });
    expect(actionDetails.textContent).toBe(action);
    expect(expand.getAttribute('aria-controls')).toBe(actionDetails.id);
    for (const key of ['a', 'i', 'l', 'ArrowDown']) fireEvent.keyDown(expand, { key });
    expect(f.mutate).not.toHaveBeenCalled();
    expect(within(detail()).getByRole('heading', { name: '报名合成训练' })).toBeTruthy();
    fireEvent.click(within(facts).getByRole('button', { name: '展开收益详情' }));
    const benefitDetails = within(facts).getByRole('region', { name: '收益详情' });
    expect(benefitDetails.textContent).toContain(benefit);
    expect(benefitDetails.textContent).toContain(potentialBenefit);
    fireEvent.click(within(list()).getByRole('button', { name: '另一条训练' }));
    expect(within(detail()).queryByRole('region', { name: '行动详情' })).toBeNull();
    expect(within(detail()).getByRole('button', { name: '展开收益详情' }).getAttribute('aria-expanded')).toBe('false');
    expect(f.snapshot.candidates[0]?.action).toBe(action);
    expect(f.snapshot.candidates[0]?.benefit).toBe(benefit);
    expect(f.snapshot.candidates[0]?.potentialBenefit).toBe(potentialBenefit);
  });

  it('shows the time card with original wording, marks stated and guessed benefits and highlights time phrases', () => {
    view([make('参加活动', {
      eventStart: '2026-10-24T09:00:00+08:00', eventEnd: '2026-10-24T10:30:00+08:00', deadline: { date: '2026-10-23', time: '18:00' },
      conditions: ['活动时间：周六上午九点到十点半', '携带学生证'], action: '到场签到', location: '示例园',
      benefitKind: 'stated', benefit: '综测加分', potentialBenefit: '认识同专业同学',
      sourceQuote: '请于今天下午六点前报名，周六上午九点到十点半在示例园签到。',
      temporalEvidence: [{ field: 'deadline', basis: 'relative', quote: '今天下午六点前' }, { field: 'eventStart', basis: 'relative', quote: '周六上午九点到十点半' }],
    })]);
    expect(within(list()).getByText('合成通知群')).toBeTruthy();
    expect(within(list()).getByText('10:42')).toBeTruthy();
    const timing = within(detail()).getByRole('region', { name: '事项时间' });
    expect(within(timing).getByText('10月24日 周六 09:00–10:30')).toBeTruthy();
    expect(within(timing).getByText('10月23日 周五 18:00')).toBeTruthy();
    expect(within(timing).getByText('原文“今天下午六点前”')).toBeTruthy();
    expect(within(timing).getByText('示例园')).toBeTruthy();
    expect(within(timing).getByText('活动时间：周六上午九点到十点半')).toBeTruthy();
    expect(within(detail()).getByText('携带学生证')).toBeTruthy();
    expect(within(detail()).getByText('综测加分').querySelector('.tag')!.textContent).toBe('原文写明');
    expect(within(detail()).getByText('认识同专业同学').querySelector('.tag')!.textContent).toBe('AI 推测');
    expect([...detail().querySelectorAll('mark')].map(mark => mark.textContent)).toEqual(['今天下午六点前', '周六上午九点到十点半']);
  });

  it('keeps ambiguous and unnormalized timing visible in pending instead of inferring a stale date', () => {
    view([make('尚需核对', { conditions: ['本周四晚上七点'], uncertainties: ['时间需校对'], temporalEvidence: [{ field: 'eventStart', basis: 'unknown', quote: '周四' }] })]);
    expect(within(list()).getByRole('heading', { name: '尚需核对' })).toBeTruthy();
    expect(within(list()).getByText('时间未说明')).toBeTruthy();
    const timing = within(detail()).getByRole('region', { name: '事项时间' });
    expect(within(timing).getByText('本周四晚上七点')).toBeTruthy();
    expect(within(detail()).getByText('时间需校对')).toBeTruthy();
  });

  it('uses campus context to suppress old speculative location questions while preserving real conflicts and source data', () => {
    const f = view([make('校园活动', { location: '示例园101', uncertainties: ['活动地点仅写示例园101，未说明校区或具体位置，需确认', '原消息地点与附件地点冲突，请核对', '具体房间可能为101或102，需确认'] })], { campus: '示例大学北校区' });
    expect(within(detail()).getByText('示例园101')).toBeTruthy();
    expect(screen.queryByText('活动地点仅写示例园101，未说明校区或具体位置，需确认')).toBeNull();
    expect(screen.getByText('原消息地点与附件地点冲突，请核对')).toBeTruthy();
    expect(screen.getByText('具体房间可能为101或102，需确认')).toBeTruthy();
    expect(f.snapshot.candidates[0]?.uncertainties).toHaveLength(3);
  });
});

describe('tabs and archive', () => {
  it('reads each source once and keeps a deeply selected notice and keyboard focus on the active page', () => {
    const arrivedAt = '2026-10-05T08:52:27+08:00';
    const sources = Array.from({ length: 120 }, (_, i) => SourceSchema.parse({
      id: `source-${i}`, createdAt: now, updatedAt: now, importedAt: arrivedAt, kind: 'text', version: 1, text: '合成来源',
    }));
    const notices = sources.map((source, i) => make(`notice-${i}`, { sourceIds: ['missing', source.id], status: 'accepted' }));
    let sourceReads = 0, arrivalParses = 0;
    view(notices, {}, undefined, { sources, focus: 'notice-99', beforeRender(snapshot) {
      const parse = Date.parse;
      // The fixture uses a fake Date. Restoring real timers after this test restores Date.parse.
      Date.parse = value => { if (value === arrivedAt) arrivalParses++; return parse(value); };
      snapshot.sources = new Proxy(snapshot.sources, { get(target, key, receiver) {
        if (typeof key === 'string' && /^\d+$/.test(key)) sourceReads++;
        return Reflect.get(target, key, receiver);
      } });
    } });
    expect(list().querySelectorAll('[data-candidate-id]')).toHaveLength(50);
    const last = within(list()).getByRole('button', { name: 'notice-99' });
    expect(within(detail()).getByRole('heading').textContent).toBe('notice-99');
    last.focus();
    fireEvent.keyDown(last, { key: 'ArrowDown' });
    expect(list().querySelectorAll('[data-candidate-id]')).toHaveLength(20);
    expect(document.activeElement).toBe(within(list()).getByRole('button', { name: 'notice-100' }));
    expect(within(detail()).getByRole('heading').textContent).toBe('notice-100');
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(within(list()).getByRole('button', { name: 'notice-99' }));
    fireEvent.click(within(list()).getByRole('button', { name: '上一页' }));
    expect(document.activeElement).toBe(within(list()).getByRole('button', { name: 'notice-0' }));
    expect(sourceReads).toBe(sources.length);
    expect(arrivalParses).toBe(notices.length);
  });
  it.each([false, true])('orders processed notices and each filter newest first without reordering pending or saved data (mobile=%s)', mobile => {
    const source = (id: string, sentAt: string | null, importedAt = now) => SourceSchema.parse({
      id, version: 1, createdAt: now, updatedAt: now, kind: 'text', text: '合成通知', label: id, sentAt, importedAt,
    });
    const candidates = [
      make('旧通知最近处理', { status: 'accepted', sourceIds: ['old'], updatedAt: now }),
      make('待判断原先第一条', { sourceIds: ['old'] }),
      make('缺失来源回退创建时间', { status: 'accepted', sourceIds: ['missing'], createdAt: '2026-10-20T09:00:00+08:00' }),
      make('没有发送时间使用导入时间', { status: 'ignored', sourceIds: ['imported'], createdAt: '2026-10-18T09:00:00+08:00' }),
      make('最新通知', { status: 'ignored', sourceIds: ['missing', 'new'], createdAt: '2026-10-18T09:00:00+08:00' }),
      make('待判断原先第二条', { sourceIds: ['new'] }),
      make('较新的过期通知', { sourceIds: ['new'], deadline: { date: '2026-10-22', time: '09:00' } }),
      make('较旧的过期通知', { sourceIds: ['old'], deadline: { date: '2026-10-17', time: null } }),
    ];
    const originalOrder = candidates.map(candidate => candidate.id);
    const f = view(candidates, {}, undefined, { mobile, sources: [
      source('old', '2026-10-17T09:00:00+08:00'), source('new', '2026-10-22T09:00:00+08:00'),
      source('imported', null, '2026-10-21T09:00:00+08:00'),
    ] });
    const order = () => [...list().querySelectorAll('[data-candidate-id]')].map(element => element.getAttribute('data-candidate-id'));
    expect(order()).toEqual(['待判断原先第一条', '待判断原先第二条']);
    tab(/^已处理/);
    expect(order()).toEqual(['较新的过期通知', '最新通知', '没有发送时间使用导入时间', '缺失来源回退创建时间', '旧通知最近处理', '较旧的过期通知']);
    for (const [filter, expected] of [
      ['已接受', ['缺失来源回退创建时间', '旧通知最近处理']],
      ['已忽略', ['最新通知', '没有发送时间使用导入时间']],
      ['已过期', ['较新的过期通知', '较旧的过期通知']],
    ] as const) {
      fireEvent.click(screen.getByRole('button', { name: filter }));
      expect(order()).toEqual(expected);
    }
    expect(f.snapshot.candidates.map(candidate => candidate.id)).toEqual(originalOrder);
    expect(f.mutate).not.toHaveBeenCalled();
  });

  it('counts open and postponed notices and files expired ones under processed without deciding for the user', () => {
    const f = view([
      make('已截止候选', { deadline: { date: '2026-10-22', time: null } }), make('仍可判断'),
      make('稍后再看', { snoozedUntil: '2026-10-24T09:00:00+08:00' }),
      make('此前已接受', { status: 'accepted', deadline: { date: '2026-10-22', time: null } }), make('此前已忽略', { status: 'ignored', deadline: { date: '2026-10-22', time: null } }),
    ]);
    expect(screen.getByRole('tab', { name: /^待判断 ?1$/ }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('tab', { name: /^稍后 ?1$/ })).toBeTruthy();
    expect(within(list()).queryByRole('heading', { name: '已截止候选' })).toBeNull();
    expect(within(list()).getByRole('heading', { name: '仍可判断' })).toBeTruthy();
    tab(/^稍后/);
    expect(within(detail()).getByText(/明天 09:00 回到待判断/)).toBeTruthy();
    tab(/^已处理/);
    expect(within(list()).getAllByRole('heading').map(h => h.textContent)).toEqual(['已截止候选', '此前已接受', '此前已忽略']);
    expect(within(list()).queryByRole('button', { name: /^接受/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '已过期' }));
    expect(within(list()).getAllByRole('heading').map(h => h.textContent)).toEqual(['已截止候选']);
    expect(screen.queryByRole('button', { name: '接受事项' })).toBeNull();
    expect(within(detail()).getByRole('button', { name: '校对时间与状态' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '查看来源 · 合成通知群' })); expect(f.openSource).toHaveBeenCalledWith('source');
    expect(f.snapshot.candidates[0]?.status).toBe('pending'); expect(f.snapshot.feedback).toEqual([]); expect(f.mutate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '已接受' })); expect(within(list()).getByRole('heading', { name: '此前已接受' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '已忽略' })); expect(within(detail()).getByRole('button', { name: '恢复待判断' })).toBeTruthy();
  });
});

describe('quick decisions', () => {
  it('accepts or ignores from the row, offers undo and returns the notice to its place', async () => {
    const f = view([make('第一条'), make('第二条'), make('第三条')]);
    await act(async () => { fireEvent.click(within(list()).getByRole('button', { name: '忽略 第二条' })); });
    expect(f.mutate).toHaveBeenLastCalledWith([{ type: 'ignoreCandidate', id: '第二条', expectedVersion: 1, reason: '' }], expect.any(Function));
    const toast = screen.getByRole('status');
    expect(toast.textContent).toContain('已忽略「第二条」');
    await act(async () => { fireEvent.click(within(toast).getByRole('button', { name: '撤销' })); });
    expect(f.undo).toHaveBeenCalledWith('tx-1');
    expect(list().querySelector('[aria-current="true"]')!.getAttribute('data-candidate-id')).toBe('第二条');
    await act(async () => { fireEvent.click(within(list()).getByRole('button', { name: '接受 第三条' })); });
    expect(f.mutate).toHaveBeenLastCalledWith([{ type: 'acceptCandidate', id: '第三条', expectedVersion: 1, reason: '' }], expect.any(Function));
  });

  it('decides the selected notice from the keyboard, records the reason, and ignores keys typed into the reason', async () => {
    const f = view([make('第一条'), make('第二条', { eventStart: '2026-10-25T09:00:00+08:00' })]);
    fireEvent.keyDown(document.body, { key: 'ArrowDown' });
    expect(within(detail()).getByRole('heading', { name: '第二条' })).toBeTruthy();
    const reason = within(detail()).getByRole('textbox', { name: '决定原因（可选）' });
    fireEvent.change(reason, { target: { value: '时间冲突' } });
    fireEvent.keyDown(reason, { key: 'a' });
    expect(f.mutate).not.toHaveBeenCalled();
    await act(async () => { fireEvent.keyDown(document.body, { key: 'i' }); });
    expect(f.mutate).toHaveBeenLastCalledWith([{ type: 'ignoreCandidate', id: '第二条', expectedVersion: 1, reason: '时间冲突' }], expect.any(Function));
    fireEvent.keyDown(document.body, { key: 'ArrowUp' });
    fireEvent.keyDown(document.body, { key: 'l' });
    const until = within(detail()).getByLabelText('再次查看时间') as HTMLInputElement;
    expect(until.value).toBe('2026-10-23T18:00');
    await act(async () => { fireEvent.click(within(detail()).getByRole('button', { name: '稍后再看' })); });
    expect(f.mutate).toHaveBeenLastCalledWith([{ type: 'snoozeCandidate', id: '第一条', expectedVersion: 1, until: '2026-10-23T18:00:00+08:00', reason: '' }], expect.any(Function));
    await act(async () => { fireEvent.keyDown(document.body, { key: 'A' }); });
    expect(f.mutate).toHaveBeenLastCalledWith([{ type: 'acceptCandidate', id: '第一条', expectedVersion: 1, reason: '' }], expect.any(Function));
  });
});

describe('empty inbox', () => {
  const capture = (enabled: boolean) => ({
    captureSnapshot: vi.fn(async () => ({ ok: true, data: { config: { enabled, batchWaitSeconds: 180 }, lastReceivedAt: '2026-10-23T11:52:00+08:00' } })),
    onCaptureChanged: () => () => {},
  }) as unknown as HostCapabilities;

  it('reports when capture last heard and when postponed notices return', async () => {
    view([make('稍后再看', { snoozedUntil: '2026-10-24T09:00:00+08:00' })], {}, capture(true));
    expect(screen.getByRole('heading', { name: '都处理完了' })).toBeTruthy();
    expect(await screen.findByText(/QQ 采集上次收到消息 11:52 · 合批等待 180 秒，随后排队分析/)).toBeTruthy();
    expect(screen.getByText(/稍后决定的 1 条，最早明天 09:00 回到这里/)).toBeTruthy();
  });

  it('leaves out the capture line when capture is off or there is no host', async () => {
    view([], {}, capture(false));
    expect(screen.getByRole('heading', { name: '都处理完了' })).toBeTruthy();
    await act(async () => {});
    expect(screen.queryByText(/QQ 采集/)).toBeNull();
    cleanup();
    view([]);
    expect(screen.queryByText(/QQ 采集/)).toBeNull();
  });
});
