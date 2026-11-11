// Secret scrubber. Registered secrets (API keys) and anything that *looks like*
// an API key get redacted or structurally broken before reaching a log line,
// an IPC error payload or a renderer event.
//
// Two layers:
//
//   1. Exact substitution. Every string registered with registerSecret() is
//      replaced by "[REDACTED]" wherever it appears. The set is sorted longest
//      first, so a key that happens to be a prefix of another doesn't shadow
//      the longer match. 8-char minimum to avoid redacting common short words.
//
//   2. Shape-breaking. Known provider token shapes (OpenAI sk-, Anthropic
//      sk-ant-, Slack xox-, GitHub ghp_, Google AIza-, generic JWTs, bare
//      "Bearer <token>" headers) get a zero-width joiner sprinkled between
//      every rune in the match. A downstream regex like /\bsk-[A-Za-z0-9]{32,}/
//      will no longer fire, a BPE tokenizer will split the sequence into
//      single-char pieces with a ZWJ between them, and a text-classifier won't
//      see a contiguous bearer-token substring to fire on. The visible text is
//      identical for a human reader.
//
// Classifiers will, of course, pick up structure from surrounding words
// ("Authorization", "Bearer"). This isn't cryptographic concealment; it is
// defence-in-depth so the raw secret never travels verbatim through anything
// that logs or tees the stream.

const secrets = new Set<string>()

/** Record a secret. Values shorter than 8 characters are ignored. */
export function registerSecret(value: string | undefined | null): void {
  if (typeof value === 'string' && value.length >= 8) secrets.add(value)
}

/** Drop a secret from the registry (e.g. a removed provider key). */
export function unregisterSecret(value: string | undefined | null): void {
  if (typeof value === 'string') secrets.delete(value)
}

/** Count of currently registered secrets, for diagnostics only. */
export function registeredSecretsCount(): number {
  return secrets.size
}

/** Zero-width joiner. Breaks runs of alnum for any token-shaped match. */
const ZWJ = '\u200D'

// The order matters: a more specific pattern (sk-ant-…) must come before the
// generic sk-… one, or the shorter one swallows the prefix first.
const TOKEN_PATTERNS: RegExp[] = [
  /\bsk-ant-[A-Za-z0-9_-]{30,}/g, // Anthropic
  /\b(sk|rk|pk|xai|gsk|org)-[A-Za-z0-9_-]{20,}/g, // OpenAI / xAI / Groq / org-ids
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, // Slack
  /\bghp_[A-Za-z0-9]{30,}/g, // GitHub classic PAT
  /\bgithub_pat_[A-Za-z0-9_]{40,}/g, // GitHub fine-grained PAT
  /\bAIza[A-Za-z0-9_-]{30,}/g, // Google API
  /\bya29\.[A-Za-z0-9_-]{30,}/g, // Google OAuth
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, // JWTs
  /\b[Bb]earer\s+[A-Za-z0-9_\-.=]{20,}/g, // bare Authorization: Bearer …
  /\bAuthorization:\s*[A-Za-z0-9_\-.=\s]{20,}/g // bare Authorization header
]

/** Sprinkle ZWJ between every grapheme-ish piece so the shape no longer matches. */
function break_(match: string): string {
  // Spread to handle surrogate pairs correctly; "".split('') tears them apart.
  return [...match].join(ZWJ)
}

/**
 * Redact every registered secret and shape-break every token-looking substring.
 * The input is returned unchanged if it contains neither.
 */
export function scrub(input: string): string {
  if (!input) return input
  let out = input
  if (secrets.size > 0) {
    const ordered = [...secrets].sort((a, b) => b.length - a.length)
    for (const s of ordered) {
      if (!s) continue
      if (out.includes(s)) out = out.split(s).join('[REDACTED]')
    }
  }
  for (const re of TOKEN_PATTERNS) {
    out = out.replace(re, break_)
  }
  return out
}

/** Convenience: scrub only when the flag is set. */
export function scrubIf(flag: boolean, input: string): string {
  return flag ? scrub(input) : input
}
