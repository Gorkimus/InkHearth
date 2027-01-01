// Per-field metadata locks: lets a member protect individual fields on a book
// (cover, authors, narrator, series, published_year, page_count,
// audio_runtime_minutes, genres, moods, isbn13, asin) from automated or manual
// metadata re-pulls. Keeps legacy `books.cover_locked` in sync with `'cover'`.

export const LOCKABLE_FIELDS = [
  'cover',
  'authors',
  'narrator',
  'series',
  'published_year',
  'page_count',
  'audio_runtime_minutes',
  'genres',
  'moods',
  'isbn13',
  'asin',
];

const LOCKABLE_SET = new Set(LOCKABLE_FIELDS);

export function parseLockedFields(raw, coverLocked = 0) {
  let items = [];
  if (Array.isArray(raw)) {
    items = raw;
  } else if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) items = parsed;
    } catch {
      items = [];
    }
  }

  const out = [];
  const seen = new Set();
  for (const item of items) {
    if (typeof item !== 'string') continue;
    const f = item.trim();
    if (!LOCKABLE_SET.has(f) || seen.has(f)) continue;
    seen.add(f);
    out.push(f);
  }
  if (coverLocked && !seen.has('cover')) {
    out.push('cover');
  }
  return out;
}

export function serializeLockedFields(fields) {
  return JSON.stringify(parseLockedFields(fields, 0));
}

export function isFieldLocked(book, field) {
  if (!book || typeof field !== 'string') return false;
  if (field === 'cover' && book.cover_locked) return true;
  return parseLockedFields(book.locked_fields, book.cover_locked).includes(field);
}

export function syncCoverLocked(fields) {
  return Array.isArray(fields) && fields.includes('cover') ? 1 : 0;
}
