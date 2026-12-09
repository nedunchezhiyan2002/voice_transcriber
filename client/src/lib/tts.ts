import { api } from './api';

/**
 * Read-aloud controller. Uses the self-hosted server TTS (Kokoro/Piper via /api/tts) when
 * available, otherwise the browser's built-in speechSynthesis. Only one playback at a time.
 */
type Listener = (playingId: string | null) => void;

const DEVANAGARI = /[ऀ-ॿ]/;

class Speaker {
  private playingId: string | null = null;
  private audio?: HTMLAudioElement;
  private listeners = new Set<Listener>();
  private token = 0;

  subscribe(fn: Listener) {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }

  get current() {
    return this.playingId;
  }

  private set(id: string | null) {
    this.playingId = id;
    for (const l of this.listeners) l(id);
  }

  stop() {
    this.token++;
    if (this.audio) {
      this.audio.pause();
      URL.revokeObjectURL(this.audio.src);
      this.audio = undefined;
    }
    if ('speechSynthesis' in window) window.speechSynthesis.cancel();
    this.set(null);
  }

  async speak(id: string, text: string, useServer: boolean) {
    this.stop();
    const token = this.token;
    this.set(id);
    if (useServer) {
      try {
        const blob = await api.tts(text);
        if (token !== this.token) return;
        const audio = new Audio(URL.createObjectURL(blob));
        this.audio = audio;
        audio.onended = () => token === this.token && this.stop();
        await audio.play();
        return;
      } catch (err) {
        console.warn('Server TTS failed, falling back to browser speech', err);
        if (token !== this.token) return;
      }
    }
    this.speakBrowser(text, token);
  }

  private speakBrowser(text: string, token: number) {
    if (!('speechSynthesis' in window)) {
      this.set(null);
      throw new Error('Text-to-speech is not supported in this browser');
    }
    const synth = window.speechSynthesis;
    const voices = synth.getVoices();
    // Chrome truncates long utterances; speak sentence-sized chunks.
    const chunks = text.match(/[^.!?।\n]+[.!?।]?/g)?.map((c) => c.trim()).filter(Boolean) ?? [text];
    chunks.forEach((chunk, i) => {
      const u = new SpeechSynthesisUtterance(chunk);
      const lang = DEVANAGARI.test(chunk) ? 'hi-IN' : 'en-IN';
      u.lang = lang;
      u.voice =
        voices.find((v) => v.lang === lang) ??
        voices.find((v) => v.lang.startsWith(lang.slice(0, 2))) ??
        null;
      if (i === chunks.length - 1) u.onend = () => token === this.token && this.set(null);
      u.onerror = () => token === this.token && this.set(null);
      synth.speak(u);
    });
  }
}

export const speaker = new Speaker();
