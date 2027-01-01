// Shared cross-provider agreement matcher.
//
// When a secondary provider (Google Books, Audible/Audnexus) supplies fields
// for a book already anchored by Hardcover or the user's shelf, we hold its
// candidates to the anchor before accepting any field. This prevents short
// titles ("Out", "Red", "Butter") from pulling genres, page counts, or
// runtimes from an unrelated work.
import { norm, authorListAgrees } from './hardcover-import.js';

const STOPWORDS = new Set(['the', 'a', 'an', 'of', 'and', 'in', 'on', 'to', 'for', 'at', 'by']);
const ABRIDGED_RE = /\babridged\b/i;
const DRAMATIZED_RE = /\b(dramatized|part\s+\d+\s+of\s+\d+)\b/i;
const NUMERIC_TOKEN_RE = /^\d+(?:\.\d+)?$/;

const stripNoise = (raw) => String(raw || '')
  .replace(/\s*\([^)]*\)\s*/g, ' ')
  .replace(/\s*\[[^\]]*\]\s*/g, ' ')
  .replace(/\s+/g, ' ')
  .trim();

const meaningfulTokens = (s) => {
  const words = String(s || '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9\s]+/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  const filtered = words.filter((w) => !STOPWORDS.has(w));
  return filtered.length ? filtered : words;
};

const normIsbn13 = (v) => {
  const digits = String(v || '').replace(/[^0-9]/g, '');
  return digits.length === 13 ? digits : null;
};

export function cleanTitleParts(title) {
  const stripped = stripNoise(title);
  const beforeColon = stripped.split(':')[0].trim();
  return {
    full: norm(stripped),
    base: norm(beforeColon || stripped),
    tokens: meaningfulTokens(beforeColon || stripped),
  };
}

export function titleAgrees(anchorTitle, candTitle) {
  if (!anchorTitle || !candTitle) return false;
  const a = cleanTitleParts(anchorTitle);
  const c = cleanTitleParts(candTitle);
  if (!a.base || !c.base) return false;
  if (a.full === c.full || a.base === c.base) return true;

  // Numeric tokens (e.g. "A Court of Thorns and Roses 7" vs "A Court of
  // Thorns and Roses") distinguish sequels/volumes and must match on both sides.
  const aNums = a.tokens.filter((w) => NUMERIC_TOKEN_RE.test(w)).join(',');
  const cNums = c.tokens.filter((w) => NUMERIC_TOKEN_RE.test(w)).join(',');
  if (aNums !== cNums) return false;

  // Multi-word overlap: all meaningful words of the shorter title must appear
  // in the longer one, requiring at least 2 meaningful words so a 1-word title
  // ("Out", "Dune", "Red") can never match an unrelated longer title.
  const [shorter, longer] = a.tokens.length <= c.tokens.length ? [a.tokens, c.tokens] : [c.tokens, a.tokens];
  if (shorter.length < 2) return false;
  const longerSet = new Set(longer);
  return shorter.every((w) => longerSet.has(w));
}

export function candidateAgreesWithAnchor(anchor, candidate, { allowAbridged = false } = {}) {
  if (!anchor?.title || !candidate?.title) return false;

  // Reject abridged or split dramatized editions unless the anchor asks for them.
  if (!allowAbridged && ABRIDGED_RE.test(candidate.title) && !ABRIDGED_RE.test(anchor.title)) {
    return false;
  }
  if (DRAMATIZED_RE.test(candidate.title) && !DRAMATIZED_RE.test(anchor.title)) {
    return false;
  }

  // Exact ISBN-13 agreement short-circuits title/author drift.
  const aIsbn = normIsbn13(anchor.isbn);
  const cIsbn = normIsbn13(candidate.isbn);
  if (aIsbn && cIsbn && aIsbn === cIsbn) return true;

  if (!titleAgrees(anchor.title, candidate.title)) return false;

  const aAuthor = String(anchor.author || '').trim();
  const cAuthor = String(candidate.author || '').trim();
  if (aAuthor && cAuthor) {
    return authorListAgrees(aAuthor, cAuthor);
  }
  if (aAuthor && !cAuthor) {
    // Missing candidate author: require an exact normalized base title match.
    return cleanTitleParts(anchor.title).base === cleanTitleParts(candidate.title).base;
  }
  return true;
}
