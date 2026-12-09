import { describe, expect, it } from 'vitest';
import { countWords, detectLanguage, makeTitle, mergeLanguages, normalizeLanguageCode } from '../src/lib/text.js';
import { pcm16Rms, pcm16ToWav } from '../src/lib/wav.js';
import { createOriginPolicy } from '../src/lib/origins.js';

describe('detectLanguage', () => {
  it.each([
    ['The quick brown fox jumps over the lazy dog', 'en'],
    ['Main road is closed today', 'en'],
    ['मेरा नाम राहुल है और मैं दिल्ली में रहता हूँ', 'hi'],
    ['मैं कल office जाऊँगा', 'hi-en'],
    ['Kya haal hai bhai, sab theek?', 'hi'],
    ['Yaar this project is bahut interesting, kal discuss karte hain', 'hi-en'],
    // Actual gemini-3.8-live output for Hinglish speech in Auto mode
    ['Yaar kal ki meeting bahut important hai, please time pe aa jana. Main presentation ready kar raha hun.', 'hi-en'],
    ['', 'unknown'],
    ['12345 !!!', 'unknown'],
  ])('%s → %s', (text, expected) => {
    expect(detectLanguage(text)).toBe(expected);
  });
});

describe('text helpers', () => {
  it('counts words across scripts and ignores punctuation-only tokens', () => {
    expect(countWords('')).toBe(0);
    expect(countWords('  hello   world  ')).toBe(2);
    expect(countWords('नमस्ते दुनिया - hello')).toBe(3);
  });

  it('normalizes provider language codes', () => {
    expect(normalizeLanguageCode('hi-IN')).toBe('hi');
    expect(normalizeLanguageCode('en-US')).toBe('en');
    expect(normalizeLanguageCode('hindi')).toBe('hi');
    expect(normalizeLanguageCode('fr')).toBeUndefined();
    expect(normalizeLanguageCode(undefined)).toBeUndefined();
  });

  it('merges segment languages', () => {
    expect(mergeLanguages([])).toBe('unknown');
    expect(mergeLanguages(['en', 'en', 'unknown'])).toBe('en');
    expect(mergeLanguages(['en', 'hi'])).toBe('hi-en');
  });

  it('makes titles from the first line', () => {
    expect(makeTitle('   ')).toBe('Untitled transcription');
    expect(makeTitle('Short line\nsecond')).toBe('Short line');
    const long = makeTitle('word '.repeat(40));
    expect(long.length).toBeLessThanOrEqual(61);
    expect(long.endsWith('…')).toBe(true);
  });
});

describe('wav helpers', () => {
  it('writes a valid 44-byte RIFF header', () => {
    const wav = pcm16ToWav(Buffer.alloc(3200), 16000);
    expect(wav.length).toBe(44 + 3200);
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(wav.toString('ascii', 8, 12)).toBe('WAVE');
    expect(wav.readUInt32LE(24)).toBe(16000);
    expect(wav.readUInt32LE(40)).toBe(3200);
  });

  it('computes RMS', () => {
    expect(pcm16Rms(Buffer.alloc(100))).toBe(0);
    const loud = Buffer.alloc(4);
    loud.writeInt16LE(16384, 0);
    loud.writeInt16LE(-16384, 2);
    expect(pcm16Rms(loud)).toBeCloseTo(0.5, 3);
  });
});

describe('origin policy', () => {
  it('allows everything in development without config', () => {
    expect(createOriginPolicy('', false).isAllowed('http://evil.test')).toBe(true);
  });
  it('restricts to configured origins and same host in production', () => {
    const p = createOriginPolicy('https://app.example.com/, https://other.example.com', true);
    expect(p.isAllowed(undefined)).toBe(true);
    expect(p.isAllowed('https://app.example.com')).toBe(true);
    expect(p.isAllowed('https://evil.test')).toBe(false);
    expect(p.isAllowed('https://api.example.com', 'api.example.com')).toBe(true);
    expect(p.isAllowed('https://evil.test', 'api.example.com')).toBe(false);
  });
});
