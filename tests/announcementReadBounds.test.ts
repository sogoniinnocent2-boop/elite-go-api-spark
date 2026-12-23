import {
  ANNOUNCEMENTS_LIST_LIMIT,
  announcementIdsForReadLookup,
  readIdSetFromSnapshots,
} from '../src/services/announcementReadBounds';

describe('announcementReadBounds', () => {
  test('lookup ids are unique and capped to list limit', () => {
    expect(ANNOUNCEMENTS_LIST_LIMIT).toBe(40);
    const ids = announcementIdsForReadLookup([
      { id: 'a1' },
      { announcementId: 'a1' },
      { id: '' },
      { id: 'a2' },
    ]);
    expect(ids).toEqual(['a1', 'a2']);
  });

  test('missing read snapshots are unread — no duplicate-read inflation', () => {
    const readIds = readIdSetFromSnapshots([
      { id: 'a1', exists: true },
      { id: 'a2', exists: false },
    ]);
    expect(readIds.has('a1')).toBe(true);
    expect(readIds.has('a2')).toBe(false);
    expect(readIds.size).toBe(1);
  });
});
