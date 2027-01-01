// Shared guard for progress syncers (ABS, Kobo, KOReader/BookBridge):
// When a book already has a recorded finished event (`hasPriorFinish`), any
// open `status='reading'` event is a re-read or re-listen. A historical finish
// from a device whose timestamp predates the open event (or carries no
// timestamp/date at all) must NOT close the active re-read.
export function isStaleFinishForReread(open, { tsMs = null, finishDate = null, hasPriorFinish = false } = {}) {
  if (!open || !hasPriorFinish) return false;
  const openCreatedMs = open.created_at
    ? Date.parse(String(open.created_at).replace(' ', 'T') + 'Z')
    : NaN;
  if (Number.isFinite(tsMs) && Number.isFinite(openCreatedMs) && tsMs < openCreatedMs - 60_000) {
    return true;
  }
  if (finishDate && open.started_at && String(finishDate) < String(open.started_at)) {
    return true;
  }
  if (!Number.isFinite(tsMs) && !finishDate) {
    return true;
  }
  return false;
}
