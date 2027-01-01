// Cross-member work identity: which of everyone's book rows are "the same
// book". The social surfaces (compare, reading-together) match per lookup;
// a persisted thread (chatter comments) needs the reverse — one canonical key
// a row is written under, and the full alias set a read expands to, so a
// comment left on a Hardcover-linked copy shows up on a title-matched copy
// that has no hardcover_id (and vice versa).
import { db } from './db.js';

const norm = (s) => String(s || '').normalize('NFKC').toLowerCase().replace(/\([^)]*\)/g, ' ').replace(/[^\p{L}\p{N}]+/gu, '');
// Title variants for the name-based fallback: "Mistborn: The Final Empire"
// (store wording) vs "The Final Empire" only pair if a series-prefixed /
// subtitle form also tries the part after the last colon. Parentheticals
// ("(Unabridged)") are already stripped by norm().
export const titleKeys = (title, author) => {
  const raw = String(title || '');
  const primary = norm(raw);
  if (!primary) return [];
  const keys = [primary];
  const seg = raw.split(':').pop().trim();
  const segNorm = norm(seg);
  if (segNorm && segNorm !== primary) keys.push(segNorm);
  const a = norm(author);
  return keys.map((k) => 't:' + k + '|' + a);
};

// The key a work's rows are written under: Hardcover id wins (stable across
// retitles), otherwise the full-title key.
export function workKeyForBook(book) {
  if (book.hardcover_id) return 'hc:' + book.hardcover_id;
  return titleKeys(book.title, book.author)[0] || `b:${book.id}`;
}

// Alias graph of every book in the household, cached briefly alongside each
// book's precomputed keys so resolveWork() runs BFS in memory with zero DB queries.
let aliasCache = null; // { at, byAlias: Map<key, Set<bookId>>, keysByBook: Map<bookId, string[]> }

// Book mutations (add/edit/delete/refresh/sync/restore) drop the cache so
// fresh changes are immediately visible in the work graph.
export function invalidateWorkGraph() {
  aliasCache = null;
}
function aliasGraph() {
  if (aliasCache && Date.now() - aliasCache.at < 60_000) return aliasCache;
  const byAlias = new Map();
  const keysByBook = new Map();
  for (const b of db.prepare('SELECT id, hardcover_id, title, author FROM books').all()) {
    const keys = titleKeys(b.title, b.author);
    if (b.hardcover_id) keys.push('hc:' + b.hardcover_id);
    if (!keys.length) keys.push(`b:${b.id}`);
    keysByBook.set(b.id, keys);
    for (const k of keys) {
      if (!byAlias.has(k)) byAlias.set(k, new Set());
      byAlias.get(k).add(b.id);
    }
  }
  aliasCache = { at: Date.now(), byAlias, keysByBook };
  return aliasCache;
}

// Everything that is provably the same work as `key`: the union of the alias
// components of every book carrying that key. Returns the canonical key to
// write under plus every key/thread alias and concrete book row id.
export function resolveWork(key) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const { byAlias, keysByBook } = aliasGraph();
    const direct = byAlias.get(key);
    if (!direct) {
      // A miss may just mean the graph predates a book created seconds ago
      // (add a book, comment immediately): rebuild once and look again.
      aliasCache = null;
      continue;
    }
    const bookIds = new Set();
    const queue = [...direct];
    const seenKeys = new Set([key]);
    while (queue.length) {
      const bookId = queue.pop();
      if (bookIds.has(bookId)) continue;
      const keys = keysByBook.get(bookId);
      if (!keys) continue;
      bookIds.add(bookId);
      for (const k of keys) {
        if (seenKeys.has(k)) continue;
        seenKeys.add(k);
        for (const id of byAlias.get(k) || []) queue.push(id);
      }
    }
    let canonical = key;
    if (!key.startsWith('hc:')) {
      // Prefer a hardcover key if any copy in the component carries one — a
      // re-pull can add it after comments were first written under t: keys.
      for (const k of seenKeys) if (k.startsWith('hc:')) { canonical = k; break; }
    }
    return { canonical, keys: [...seenKeys], bookIds: [...bookIds] };
  }
  // Unreachable in practice (the second pass always runs on a fresh graph);
  // a genuinely unknown key lands here with an honest empty answer.
  return { canonical: key, keys: [key], bookIds: [] };
}
