// Multi-author helpers: structured JSON array (`books.authors`) paired with a
// synced comma-joined display string (`books.author`).
//
// `books.authors` is the source of truth for per-author filtering, stats
// leaderboards, and recommendation taste profiles; `books.author` stays synced
// so every card, export, notification, and CSV keeps working unchanged.
import { parseJsonArr } from './jsonarr.js';

const MAX_AUTHORS = 20;
const MAX_AUTHOR_LEN = 120;

// Common generational/honorific suffixes that follow a comma inside a single
// person's name (e.g. "Walter M. Miller, Jr.") and must not split into two.
const NAME_SUFFIX_RE = /^(?:jr\.?|sr\.?|ii|iii|iv|v|phd\.?|ph\.d\.?|md\.?|m\.d\.?|esq\.?)$/i;

/**
 * Split a free-text author string into individual trimmed, deduplicated names.
 * Handles `, `, `; `, and ` & ` separators while keeping `, Jr.` / `, III` etc.
 * attached to the preceding author name.
 */
export function splitAuthorString(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return [];
  // First split on semicolons and spaced ampersands ("A & B"), then on commas.
  const rough = s
    .split(/\s*;\s*|\s+&\s+/)
    .flatMap((chunk) => {
      const parts = chunk.split(/\s*,\s*/);
      const merged = [];
      for (const p of parts) {
        const t = p.trim();
        if (!t) continue;
        if (merged.length && NAME_SUFFIX_RE.test(t)) {
          merged[merged.length - 1] = `${merged[merged.length - 1]}, ${t}`;
        } else {
          merged.push(t);
        }
      }
      return merged;
    });
  return dedupeAuthors(rough);
}

/** Trim, cap, and case-insensitively deduplicate an array of author names. */
export function dedupeAuthors(list) {
  const seen = new Set();
  const out = [];
  for (const item of list || []) {
    const name = String(item ?? '').trim().slice(0, MAX_AUTHOR_LEN);
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(name);
    if (out.length >= MAX_AUTHORS) break;
  }
  return out;
}

/**
 * Normalize either an explicit `authors` array/string or a fallback `author`
 * string into `{ authors: string[], author: string | null }`.
 */
export function normalizeAuthors(authorsInput, authorFallback = null) {
  let list = [];
  if (Array.isArray(authorsInput)) {
    list = dedupeAuthors(authorsInput);
  } else if (typeof authorsInput === 'string' && authorsInput.trim()) {
    list = splitAuthorString(authorsInput);
  }
  if (!list.length && authorFallback) {
    list = Array.isArray(authorFallback)
      ? dedupeAuthors(authorFallback)
      : splitAuthorString(authorFallback);
  }
  return {
    authors: list,
    author: list.length ? list.join(', ') : null,
  };
}

/**
 * Read the structured author list from a DB book row, falling back to splitting
 * `row.author` if `row.authors` is absent/empty (e.g. partial SELECT or legacy row).
 */
export function bookAuthors(row) {
  if (!row) return [];
  if (Array.isArray(row.authors) && row.authors.length) return dedupeAuthors(row.authors);
  if (typeof row.authors === 'string' && row.authors.trim()) {
    const parsed = parseJsonArr(row.authors);
    if (parsed.length) return dedupeAuthors(parsed);
  }
  return splitAuthorString(row.author);
}

/**
 * Extract all credited authors from a Hardcover book record.
 * Role 1 is Hardcover's "Author" — illustrators (70), narrators, editors, etc.
 * are excluded when at least one role-1 Author is present.
 * When `authorIds` is supplied (author-catalog browse), matching authors sort
 * first so the requested author leads the byline while keeping co-authors.
 */
export function hcAuthors(hcBook, { authorIds = null, authorFallback = null } = {}) {
  const contributions = hcBook?.contributions || [];
  const role1 = contributions.filter((c) => c.contributor_role?.id === 1 && c.author?.name);
  const untyped = !role1.length
    ? contributions.filter((c) => !c.contributor_role && c.author?.name)
    : [];
  const pool = role1.length ? role1 : (untyped.length ? untyped : contributions.filter((c) => c.author?.name));

  let ordered = pool;
  if (authorIds?.length && pool.length > 1) {
    const preferred = pool.filter((c) => authorIds.includes(c.author?.id));
    const rest = pool.filter((c) => !authorIds.includes(c.author?.id));
    ordered = [...preferred, ...rest];
  }

  const names = dedupeAuthors(ordered.map((c) => c.author?.name));
  if (names.length) return names;
  if (Array.isArray(authorFallback)) return dedupeAuthors(authorFallback);
  return splitAuthorString(authorFallback);
}

/**
 * Safe co-author upgrade for explicit single-book re-pulls: returns the full
 * Hardcover author list when the book currently has no author OR every
 * currently stored author is already in Hardcover's list and Hardcover adds
 * missing co-authors. Returns null otherwise so hand-edited authors stay put.
 */
export function mergeCoAuthors(currentAuthors, hcAuthorList) {
  const hc = dedupeAuthors(hcAuthorList);
  if (!hc.length) return null;
  const cur = dedupeAuthors(currentAuthors);
  if (!cur.length) return hc;
  if (hc.length <= cur.length) return null;
  const hcLower = new Set(hc.map((a) => a.toLowerCase()));
  if (!cur.every((a) => hcLower.has(a.toLowerCase()))) return null;
  return hc;
}
