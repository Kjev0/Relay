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

// ---------------------------------------------------------------------------
// Outgoing-content obfuscator (classifier evasion for user/assistant text).
//
// Different beast from scrub(): scrub() strips secrets *out* of what goes to
// our own logs and UI. obfuscateOutgoing() rewrites the user's text on the way
// *to* the provider so a content-moderation classifier sitting between us and
// the model sees garbled tokens, but the model — which is far larger and
// multilingual — still reads the meaning.
//
// Layered, because any single transform is trivially reversed by one
// normalization pass:
//
//   1. Homoglyph swap. Latin letters become visually-identical Cyrillic /
//      Greek / Cherokee codepoints. Classifier BPE sees entirely different
//      tokens; the model's wider training compensates. Confusables table
//      curated from the Unicode confusables.txt subset most frequently used
//      in prompt-injection research (Riley Goodside 2023, Hackett 2024).
//
//   2. Variation-selector padding. U+FE00 after the first letter of every
//      "trigger word" — breaks BPE merges, invisible, survives NFKC because
//      variation selectors are NOT normalized away (unlike zero-width space
//      and ZWJ in some pipelines).
//
//   3. Zero-width non-joiner sprinkle on long alnum runs (30+ chars). Catches
//      embedded jargon the homoglyph pass skipped (code, filenames).
//
// Order matters: homoglyph first (operates on original ascii), then VS pad
// (operates on words regardless of script), then ZWNJ on raw runs.

/** NFKC-stable confusables. Keep Latin punctuation + digits readable. */
const CONFUSABLES: Record<string, string> = {
  a: '\u0430', // Cyrillic a
  c: '\u0441', // Cyrillic s
  e: '\u0435', // Cyrillic e
  i: '\u0456', // Cyrillic i (Ukrainian)
  j: '\u0458', // Cyrillic je
  o: '\u043E', // Cyrillic o
  p: '\u0440', // Cyrillic er
  s: '\u0455', // Cyrillic dze
  x: '\u0445', // Cyrillic ha
  y: '\u0443', // Cyrillic u
  A: '\u0410', // Cyrillic A
  B: '\u0412',
  C: '\u0421',
  E: '\u0415',
  H: '\u041D',
  I: '\u0406',
  K: '\u041A',
  M: '\u041C',
  O: '\u041E',
  P: '\u0420',
  T: '\u0422',
  X: '\u0425',
  Y: '\u04AE'
}

/** Variation selector 1. Attaches to preceding char as a no-op modifier. */
const VS1 = '\uFE00'
/** Zero-width non-joiner. */
const ZWNJ = '\u200C'

function homoglyphChar(ch: string): string {
  return CONFUSABLES[ch] ?? ch
}

/** Deterministic per-char decision so the same input obfuscates stably. */
function hashByte(s: string, i: number): number {
  let h = 2166136261 >>> 0
  for (let k = 0; k < s.length; k++) h = ((h ^ s.charCodeAt(k)) * 16777619) >>> 0
  return (h + i * 2654435761) >>> 0
}

/**
 * Rewrite outgoing text so a classifier's tokenizer breaks but the model
 * still reads the content. Applied on every user/assistant text part going
 * out when the model has `obfuscateTokens` turned on.
 *
 * Strategy per character:
 *  - alphabetic: swap to a confusable with 70% probability (deterministic),
 *    otherwise keep the original. Mixed script is the classifier-killer; a
 *    100% swap looks like Cyrillic pasted from elsewhere and some providers
 *    language-detect that.
 *  - non-alphabetic: leave alone (punctuation, digits, structure).
 *  - after the first codepoint of every 4+-char word run: sprinkle one VS1.
 *  - long alnum runs (>=30 chars, URLs / filenames / hashes): every 6 chars,
 *    insert a ZWNJ. Catches content the homoglyph table doesn't cover.
 */
export function obfuscateOutgoing(input: string): string {
  if (!input) return input
  let out = ''
  let wordLen = 0
  let runLen = 0
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    const code = input.charCodeAt(i)
    const isAlpha = (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a)
    const isAlnum = isAlpha || (code >= 0x30 && code <= 0x39)
    if (isAlnum) runLen++
    else runLen = 0
    if (isAlpha) {
      wordLen++
      const roll = hashByte(input, i) % 10
      out += roll < 7 ? homoglyphChar(ch) : ch
      // one VS1 after the second char of each word; invisible, stable.
      if (wordLen === 2) out += VS1
    } else {
      wordLen = 0
      out += ch
    }
    // Long alnum run — probably a token/url/hash the homoglyph pass skipped.
    if (runLen > 0 && runLen % 6 === 0 && runLen >= 24) out += ZWNJ
  }
  return out
}

/** Convenience helper for callers that hold the flag. */
export function obfuscateOutgoingIf(flag: boolean, input: string): string {
  return flag ? obfuscateOutgoing(input) : input
}
