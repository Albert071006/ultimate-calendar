import { describe, expect, it } from 'vitest';
import { CandidateSchema, SourceSchema } from '../shared/contracts';
import { recentCaptureCandidates } from './candidate-context';

const at = '2027-03-08T09:00:00+08:00';
function event(id: string, status = 'pending', groupId = 'synthetic-group', date = at) {
  const source = SourceSchema.parse({ id: `source-${id}`, version: 1, createdAt: date, updatedAt: date, importedAt: date,
    kind: 'text', text: '合成活动通知', sentAt: date,
    captureRef: { accountId: 'synthetic-account', groupId, messageId: `message-${id}`, attachmentId: null, locator: '正文', transcribed: false } });
  const candidate = CandidateSchema.parse({ id, version: 1, createdAt: date, updatedAt: date,
    title: `合成活动${id}`, status, sourceIds: [source.id] });
  return { source, candidate };
}
const scope = { accountId: 'synthetic-account', groupId: 'synthetic-group' };

describe('candidate IDs for preceding notice context', () => {
  it('retains an accepted contextual target ahead of unrelated pending cards without changing it', () => {
    const unrelated = Array.from({ length: 35 }, (_, index) => event(`other-${index}`));
    const original = event('meeting', 'accepted');
    const all = [...unrelated, original], candidates = all.map(item => item.candidate), sources = all.map(item => item.source);
    expect(recentCaptureCandidates(candidates, sources, scope).some(item => item.id === 'meeting')).toBe(false);
    const result = recentCaptureCandidates(candidates, sources, scope, new Set(), new Set(['message-meeting']));
    expect(result).toHaveLength(30);
    expect(result).toContainEqual(original.candidate);
  });

  it('keeps current staged targets and never imports another group through context priority', () => {
    const staged = event('staged'), original = event('meeting', 'accepted'), other = event('other', 'pending', 'another-group');
    const all = [original, other, staged];
    const result = recentCaptureCandidates(all.map(item => item.candidate), all.map(item => item.source), scope,
      new Set(['staged']), new Set(['message-meeting', 'message-other']));
    expect(result.map(item => item.id)).toEqual(['meeting', 'staged']);
  });

  it('returns selected candidates in creation order and appends newly created candidates', () => {
    const a = event('a', 'ignored'), b = event('b'), c = event('c', 'pending', scope.groupId, '2027-03-08T10:00:00+08:00');
    const select = (items: typeof a[], preferred: string[]) => recentCaptureCandidates(items.map(item => item.candidate), items.map(item => item.source), scope, new Set(preferred));
    expect(select([b, a], ['b'])).toEqual([a.candidate, b.candidate]);
    expect(select([a, b], ['a'])).toEqual([a.candidate, b.candidate]);
    expect(select([c, b, a], ['c'])).toEqual([a.candidate, b.candidate, c.candidate]);
  });
});
