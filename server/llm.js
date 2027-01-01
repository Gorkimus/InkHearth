// Minimal OpenAI-compatible chat client (Google AI Studio's /v1beta/openai/
// endpoint speaks the same shape). One POST, one parsed string out — no
// streaming, no tool use; recommendations is the only consumer.
import { db } from './db.js';
import { config } from './config.js';
import { assertFetchableUrl } from './url-guard.js';

export function llmEnabled() {
  return Boolean(config.llm.baseUrl && config.llm.apiKey && config.llm.model);
}

const DEFAULT_BASE = 'https://generativelanguage.googleapis.com/v1beta/openai/';
const DEFAULT_MODEL = 'gemini-4-helium';
// When the configured model is out of capacity (or retired), walk down this
// chain with the same credentials — newest Flash fallbacks next.
const FALLBACK_MODELS = ['gemini-3.8-flash', 'gemini-3.7-flash', 'gemini-3.6-flash'];

const isGeminiEndpoint = (baseUrl, model) => {
  const b = String(baseUrl || DEFAULT_BASE).toLowerCase();
  return b.includes('generativelanguage.googleapis.com') || /^gemini-/i.test(String(model || ''));
};

const modelChain = (primary, baseUrl = DEFAULT_BASE) => {
  if (!isGeminiEndpoint(baseUrl, primary)) return [primary].filter(Boolean);
  return [...new Set([primary, ...FALLBACK_MODELS].filter(Boolean))];
};
export { modelChain };

const sanctionedLlmOrigins = () =>
  [DEFAULT_BASE, config.llm.baseUrl, ...(config.llm.linkAllowlist || [])].filter(Boolean);

export async function assertLlmBaseUrlSafe(rawUrl, bad = (m) => Object.assign(new Error(m), { status: 400 })) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return null;
  const u = await assertFetchableUrl(trimmed, bad, {
    label: 'LLM base URLs',
    allowOrigins: sanctionedLlmOrigins(),
  });
  if (u.hash || u.search) throw bad('LLM base URL must not contain query parameters or fragments');
  return u.href.replace(/\/+$/, '');
}

// Per-user keys win; the instance-wide .env key is the shared fallback.
// Returns null when neither source is configured. Never exposes the key —
// callers only pass it to the chat endpoint.
export function resolveLlm(uid) {
  if (uid != null) {
    const u = db.prepare('SELECT llm_api_key, llm_base_url, llm_model FROM users WHERE id=?').get(uid);
    if (u?.llm_api_key) {
      return {
        baseUrl: u.llm_base_url || DEFAULT_BASE,
        apiKey: u.llm_api_key,
        // A member without a model preference follows the instance's choice,
        // then the fallback chain.
        model: u.llm_model || config.llm.model || DEFAULT_MODEL,
        source: 'user',
      };
    }
  }
  if (!llmEnabled()) return null;
  return { baseUrl: config.llm.baseUrl || DEFAULT_BASE, apiKey: config.llm.apiKey, model: config.llm.model, source: 'env' };
}

const isSanctionedLlmOrigin = (rawUrl) => {
  try {
    const target = new URL(rawUrl).origin;
    return sanctionedLlmOrigins().some((o) => { try { return new URL(o).origin === target; } catch { return false; } });
  } catch { return false; }
};

async function chatWithModel(messages, llm, { timeoutMs, tries, temperature = 0.8, deadlineMs }) {
  // Free tiers throw 429/503 "high demand" bursts — retry with backoff like
  // the Hardcover client does, so one spike doesn't kill a whole generation.
  const base = (llm.baseUrl || DEFAULT_BASE).replace(/\/+$/, '');
  const userSupplied = llm.source === 'user' && !isSanctionedLlmOrigin(base);
  const bad = (m) => Object.assign(new Error(m), { status: 400, authError: true });
  await assertLlmBaseUrlSafe(base, bad);

  for (let attempt = 1; ; attempt++) {
    const remaining = deadlineMs ? deadlineMs - Date.now() : timeoutMs;
    if (remaining <= 1000) throw new Error('unreachable: LLM request budget exceeded');
    const hopTimeout = Math.min(timeoutMs, remaining);
    let target = `${base}/chat/completions`;
    let res;
    try {
      for (let hop = 0; ; hop++) {
        await assertFetchableUrl(target, bad, {
          label: 'LLM base URLs',
          allowOrigins: sanctionedLlmOrigins(),
        });
        res = await fetch(target, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${llm.apiKey}`,
          },
          body: JSON.stringify({ model: llm.model, messages, temperature }),
          signal: AbortSignal.timeout(hopTimeout),
          redirect: 'manual',
        });
        if (res.status >= 300 && res.status < 400 && hop < 3) {
          const loc = res.headers.get('location');
          if (!loc) break;
          target = new URL(loc, target).href;
          continue;
        }
        break;
      }
    } catch (err) {
      if (err.status === 400) throw err;
      if (attempt >= tries) {
        throw new Error(userSupplied ? 'unreachable: custom LLM endpoint failed' : `unreachable: ${err.message}`);
      }
      await new Promise((r) => setTimeout(r, 3000 * attempt));
      continue;
    }
    if (res.status === 401 || res.status === 403) {
      // Auth fails identically on every model — no point walking the chain.
      const body = userSupplied ? '' : (await res.text().catch(() => '')).slice(0, 150);
      throw Object.assign(new Error(`LLM auth failed (HTTP ${res.status})${body ? `: ${body}` : ''}`), { authError: true });
    }
    if ((res.status === 429 || res.status >= 500) && attempt < tries) {
      const wait = res.status === 429 ? 15000 * attempt : 5000 * attempt;
      if (!deadlineMs || Date.now() + wait < deadlineMs - 2000) {
        await new Promise((r) => setTimeout(r, wait));
        continue;
      }
    }
    if (!res.ok) {
      const body = userSupplied ? '' : (await res.text().catch(() => '')).slice(0, 150);
      throw new Error(`HTTP ${res.status}${body ? `: ${body}` : ''}`);
    }
    const data = await res.json();
    const text = data.choices?.[0]?.message?.content;
    if (!text) throw new Error('no content returned');
    return text;
  }
}

// Tries the configured model first, then the fallback chain (same key).
// Returns { text, model } — model reports which one actually answered.
export async function llmChat(messages, { llm = config.llm, timeoutMs = 90000, totalBudgetMs = 180000, tries = 2, temperature = 0.8 } = {}) {
  const chain = modelChain(llm.model, llm.baseUrl);
  const deadlineMs = Date.now() + totalBudgetMs;
  let lastError = null;
  for (const model of chain) {
    if (Date.now() >= deadlineMs - 1000) break;
    try {
      const text = await chatWithModel(messages, { ...llm, model }, { timeoutMs, tries, temperature, deadlineMs });
      return { text, model };
    } catch (err) {
      if (err.authError) throw err;
      lastError = err;
    }
  }
  throw new Error(`all LLM models failed (${chain.join(' → ')}): ${lastError?.message || 'timed out'}`);
}

// Member-facing translation of LLM failures. The thrown error keeps the
// technical detail (models, HTTP bodies) for the job record; users get one
// actionable sentence instead of raw HTTP JSON.
export function llmUserMessage(err) {
  const msg = String(err?.message || '');
  if (err?.authError || /auth failed/i.test(msg)) {
    return 'The AI key was rejected — add a fresh one under Account → Recommendations (a free Google AI Studio key works).';
  }
  if (/HTTP 429|HTTP 5\d\d|high demand|overloaded|unreachable/i.test(msg)) {
    return 'The AI service is temporarily overloaded — give it a few minutes and run recommendations again.';
  }
  return 'The AI service hit an unexpected error — try again, and ask the admin if it keeps happening.';
}

// Extract a balanced JSON array/object starting at `start`, ignoring brackets
// inside quoted strings so stray "[Note]" prose before/after never breaks parse.
function extractBalancedJson(str, start) {
  const open = str[start];
  const close = open === '[' ? ']' : '}';
  let depth = 0;
  let inStr = false;
  let escaped = false;
  for (let i = start; i < str.length; i++) {
    const ch = str[i];
    if (inStr) {
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return str.slice(start, i + 1);
    }
  }
  return null;
}

// Models wrap JSON in prose or ```fences``` despite instructions — extract
// the first valid JSON array or object. Throws with a short excerpt on failure.
export function parseJsonLoose(text) {
  const raw = String(text || '');
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const sources = fenced ? [fenced[1].trim(), raw.replace(/```(?:json)?/gi, '').trim()] : [raw.trim()];
  let lastErr = null;
  for (const cleaned of sources) {
    for (let i = 0; i < cleaned.length; i++) {
      if (cleaned[i] !== '[' && cleaned[i] !== '{') continue;
      const slice = extractBalancedJson(cleaned, i);
      if (!slice) break;
      try { return JSON.parse(slice); } catch (err) { lastErr = err; }
    }
  }
  if (lastErr) throw new Error(`LLM JSON failed to parse: ${lastErr.message}`);
  throw new Error(`LLM response had no JSON: ${raw.slice(0, 120)}`);
}
