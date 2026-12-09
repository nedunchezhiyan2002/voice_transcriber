/** Language tags stored in `transcriptions.language_detected`. */
export const LANGUAGES = ['en', 'hi', 'hi-en', 'unknown'] as const;
export type DetectedLanguage = (typeof LANGUAGES)[number];

const DEVANAGARI = /[ऀ-ॿ]/;
const LATIN = /[A-Za-z]/;

/**
 * Frequent romanized Hindi words. Their presence inside Latin-script text indicates
 * Hinglish (code-switched) speech even when no Devanagari characters are present.
 */
const ROMAN_HINDI = new Set([
  'hai', 'hain', 'nahi', 'nahin', 'kya', 'kyun', 'kyon', 'kaise', 'kaisa', 'kaisi', 'mein', 'main', 'mera', 'meri', 'mere',
  'tum', 'tera', 'teri', 'aap', 'aapka', 'aapki', 'hum', 'hamara', 'haan', 'acha', 'accha', 'achha', 'theek', 'thik',
  'bhai', 'yaar', 'matlab', 'bahut', 'bohot', 'kuch', 'sab', 'abhi', 'kal', 'aaj', 'chalo', 'karna', 'karo', 'karke',
  'raha', 'rahi', 'rahe', 'tha', 'thi', 'ho', 'hoga', 'hogi', 'gaya', 'gayi', 'kar', 'diya', 'liya', 'wala',
  'wali', 'lekin', 'aur', 'bhi', 'toh', 'kyunki', 'agar', 'phir', 'fir', 'jaldi', 'samajh', 'pata', 'dekho',
  'suno', 'bolo', 'bola', 'kaha', 'kahan', 'yahan', 'wahan', 'kitna', 'kitne', 'paisa', 'paise', 'ji', 'jee', 'na',
]);
// Words that collide with common English words are only counted when other markers exist.
const AMBIGUOUS = new Set(['main', 'ho', 'na', 'kar', 'sab', 'tum', 'hum', 'bhi', 'toh']);

export function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/u).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
}

/** Heuristic script/lexicon based detection for English, Hindi and Hinglish text. */
export function detectLanguage(text: string): DetectedLanguage {
  const words = text
    .toLowerCase()
    .split(/[^\p{L}\p{M}\p{N}']+/u)
    .filter(Boolean);
  if (words.length === 0) return 'unknown';

  let deva = 0;
  let latin = 0;
  let romanHindi = 0;
  let strongRomanHindi = 0;
  for (const w of words) {
    if (DEVANAGARI.test(w)) deva++;
    else if (LATIN.test(w)) {
      latin++;
      if (ROMAN_HINDI.has(w)) {
        romanHindi++;
        if (!AMBIGUOUS.has(w)) strongRomanHindi++;
      }
    }
  }
  const scripted = deva + latin;
  if (scripted === 0) return 'unknown';

  const devaRatio = deva / scripted;
  if (devaRatio >= 0.85) return 'hi';
  if (deva > 0 && latin > 0) return 'hi-en';

  // Pure Latin script: decide between English and romanized Hindi/Hinglish.
  const hindiRatio = romanHindi / latin;
  if (strongRomanHindi === 0) return 'en';
  if (hindiRatio >= 0.6) return 'hi';
  if (hindiRatio >= 0.12 || strongRomanHindi >= 2) return 'hi-en';
  return 'en';
}

/** Maps a BCP-47 code reported by an STT engine onto our language tags. */
export function normalizeLanguageCode(code: string | undefined | null): DetectedLanguage | undefined {
  if (!code) return undefined;
  const c = code.toLowerCase();
  if (c.startsWith('hi') && c.includes('en')) return 'hi-en';
  if (c.startsWith('hi')) return 'hi';
  if (c.startsWith('en')) return 'en';
  return undefined;
}

/** Combines per-segment language tags into one tag for the whole transcript. */
export function mergeLanguages(langs: Array<DetectedLanguage | undefined>): DetectedLanguage {
  const set = new Set(langs.filter((l): l is DetectedLanguage => !!l && l !== 'unknown'));
  if (set.size === 0) return 'unknown';
  if (set.size === 1) return [...set][0]!;
  return 'hi-en';
}

export function makeTitle(content: string, max = 60): string {
  const firstLine = content.trim().split(/\r?\n/)[0] ?? '';
  const clean = firstLine.replace(/\s+/g, ' ').trim();
  if (!clean) return 'Untitled transcription';
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max);
  const lastSpace = cut.lastIndexOf(' ');
  return `${(lastSpace > max * 0.5 ? cut.slice(0, lastSpace) : cut).trim()}…`;
}
