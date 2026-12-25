// Pause/resume interval helpers for reading events.
// Stored on `events.pause_intervals` as a JSON array of
// `{ paused_at: 'YYYY-MM-DD', resumed_at: 'YYYY-MM-DD' | null }`.

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const isIsoDay = (v) => typeof v === 'string' && ISO_DAY.test(v);

export function shiftIsoDay(iso, deltaDays) {
  const t = new Date(iso + 'T12:00:00Z').getTime() + deltaDays * 86_400_000;
  return new Date(t).toISOString().slice(0, 10);
}

export function diffIsoDays(a, b) {
  return Math.round((new Date(b + 'T12:00:00Z') - new Date(a + 'T12:00:00Z')) / 86_400_000);
}

export function parsePauseIntervals(raw) {
  if (!raw) return [];
  let arr = raw;
  if (typeof raw === 'string') {
    try { arr = JSON.parse(raw); } catch { return []; }
  }
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const item of arr) {
    if (!item || typeof item !== 'object') continue;
    const p = typeof item.paused_at === 'string' ? item.paused_at.slice(0, 10) : null;
    const r = typeof item.resumed_at === 'string' ? item.resumed_at.slice(0, 10) : null;
    if (!isIsoDay(p)) continue;
    if (r !== null && !isIsoDay(r)) continue;
    if (r !== null && r < p) continue;
    out.push({ paused_at: p, resumed_at: r });
  }
  out.sort((a, b) => a.paused_at.localeCompare(b.paused_at));
  return out;
}

export function serializePauseIntervals(list) {
  const clean = parsePauseIntervals(list);
  return clean.length ? JSON.stringify(clean) : null;
}

export function openPauseInterval(raw, today) {
  if (!isIsoDay(today)) return serializePauseIntervals(raw);
  const list = parsePauseIntervals(raw);
  if (list.some((iv) => iv.resumed_at === null)) return serializePauseIntervals(list);
  list.push({ paused_at: today, resumed_at: null });
  return serializePauseIntervals(list);
}

export function closePauseInterval(raw, today) {
  if (!isIsoDay(today)) return serializePauseIntervals(raw);
  const list = parsePauseIntervals(raw);
  const next = [];
  for (const iv of list) {
    if (iv.resumed_at === null) {
      // Same-day pause + resume (or inverted date): drop no-op interval.
      if (today > iv.paused_at) next.push({ paused_at: iv.paused_at, resumed_at: today });
    } else {
      next.push(iv);
    }
  }
  return serializePauseIntervals(next);
}

export function finalizePausesForClose(raw, endDate) {
  const list = parsePauseIntervals(raw);
  if (!list.length) return null;
  if (!isIsoDay(endDate)) return serializePauseIntervals(list.filter((iv) => iv.resumed_at !== null));
  const next = [];
  for (const iv of list) {
    if (iv.paused_at >= endDate) continue;
    if (iv.resumed_at === null) {
      // Closed while paused: keep the pause ending at endDate only if it spans >= 1 day.
      if (endDate > iv.paused_at) next.push({ paused_at: iv.paused_at, resumed_at: endDate });
    } else if (iv.resumed_at > endDate) {
      next.push({ paused_at: iv.paused_at, resumed_at: endDate });
    } else {
      next.push(iv);
    }
  }
  return serializePauseIntervals(next);
}

// Compute active reading spans between [rawStart, rawEnd] excluding paused gaps.
// Adjacent segments (e.g. paused Mar 5, resumed Mar 6) merge into one continuous bar.
export function computeActiveSpans(rawStart, rawEnd, rawIntervals, { isPaused = false, progressDay = null } = {}) {
  const intervals = parsePauseIntervals(rawIntervals);
  const hasOpenPause = intervals.some((iv) => iv.resumed_at === null);
  const effectivePaused = Boolean(isPaused || hasOpenPause);

  // Legacy currently-paused book (paused before pause_intervals existed):
  // cap its bar at its last progress date (or start date) instead of stretching to today.
  if (isPaused && !hasOpenPause && !intervals.length) {
    let capEnd = rawStart;
    if (isIsoDay(progressDay) && progressDay >= rawStart && progressDay <= rawEnd) {
      capEnd = progressDay;
    }
    return {
      spans: [{ start: rawStart, end: capEnd }],
      isPaused: true,
      pauseCount: 1,
      intervals: [{ paused_at: capEnd, resumed_at: null }],
    };
  }

  if (!intervals.length) {
    return {
      spans: [{ start: rawStart, end: rawEnd }],
      isPaused: false,
      pauseCount: 0,
      intervals: [],
    };
  }

  const rawSpans = [];
  let cursor = rawStart;
  let effectivePauses = 0;

  for (const iv of intervals) {
    if (!cursor || cursor > rawEnd) break;
    const pStart = iv.paused_at < rawStart ? rawStart : iv.paused_at;
    if (pStart > rawEnd) break;
    if (cursor <= pStart) {
      rawSpans.push({ start: cursor, end: pStart });
    }
    effectivePauses++;
    if (iv.resumed_at === null) {
      cursor = null;
      break;
    }
    cursor = iv.resumed_at > cursor ? iv.resumed_at : cursor;
  }

  if (cursor && cursor <= rawEnd) {
    rawSpans.push({ start: cursor, end: rawEnd });
  }

  if (!rawSpans.length) {
    rawSpans.push({ start: rawStart, end: rawStart });
  }

  // Merge overlapping or directly-adjacent segments (e.g. paused day N, resumed day N+1).
  const merged = [];
  for (const seg of rawSpans) {
    const prev = merged[merged.length - 1];
    if (prev && seg.start <= shiftIsoDay(prev.end, 1)) {
      if (seg.end > prev.end) prev.end = seg.end;
    } else {
      merged.push({ start: seg.start, end: seg.end });
    }
  }

  // If all pauses collapsed away via adjacent merge and we're not currently paused, pauseCount is 0.
  const pauseCount = effectivePaused ? Math.max(1, effectivePauses) : Math.max(0, merged.length - 1);

  return {
    spans: merged,
    isPaused: effectivePaused,
    pauseCount,
    intervals,
  };
}
