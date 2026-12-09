/**
 * AudioWorklet that converts microphone audio (any device rate) into 16 kHz, 16-bit,
 * mono PCM chunks. Downsampling uses box-filter averaging, which acts as a cheap
 * anti-aliasing low-pass filter; upsampling (rare: input < 16 kHz) uses linear interpolation.
 *
 * Messages posted to the main thread: { pcm: ArrayBuffer (Int16 LE), rms: number }
 */
class Resampler {
  constructor(inRate, outRate) {
    this.ratio = inRate / outRate;
    this.buf = new Float32Array(0);
    this.t = 0;
  }

  push(input) {
    const buf = new Float32Array(this.buf.length + input.length);
    buf.set(this.buf, 0);
    buf.set(input, this.buf.length);
    const ratio = this.ratio;
    const out = new Float32Array(Math.ceil(buf.length / ratio) + 1);
    let n = 0;
    let t = this.t;
    if (ratio >= 1) {
      while (t + ratio <= buf.length) {
        const start = Math.floor(t);
        const end = Math.max(start + 1, Math.floor(t + ratio));
        let sum = 0;
        for (let i = start; i < end; i++) sum += buf[i];
        out[n++] = sum / (end - start);
        t += ratio;
      }
    } else {
      while (t + 1 < buf.length) {
        const i = Math.floor(t);
        const frac = t - i;
        out[n++] = buf[i] * (1 - frac) + buf[i + 1] * frac;
        t += ratio;
      }
    }
    const consumed = Math.floor(t);
    this.buf = buf.slice(consumed);
    this.t = t - consumed;
    return out.subarray(0, n);
  }
}

class PcmCaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    const targetRate = opts.targetRate || 16000;
    const chunkMs = opts.chunkMs || 100;
    // `sampleRate` is a global in AudioWorkletGlobalScope.
    this.resampler = new Resampler(sampleRate, targetRate);
    this.chunk = new Int16Array(Math.round((targetRate * chunkMs) / 1000));
    this.idx = 0;
    this.sumSq = 0;
    this.active = true;
    this.port.onmessage = (e) => {
      if (e.data && e.data.type === 'stop') this.active = false;
    };
  }

  process(inputs) {
    if (!this.active) return false;
    const input = inputs[0];
    if (!input || input.length === 0 || !input[0]) return true;

    // Mix down to mono.
    let mono = input[0];
    if (input.length > 1) {
      mono = new Float32Array(input[0].length);
      for (let c = 0; c < input.length; c++) {
        const ch = input[c];
        for (let i = 0; i < ch.length; i++) mono[i] += ch[i] / input.length;
      }
    }

    const samples = this.resampler.push(mono);
    for (let i = 0; i < samples.length; i++) {
      const s = Math.max(-1, Math.min(1, samples[i]));
      this.sumSq += s * s;
      this.chunk[this.idx++] = s < 0 ? s * 0x8000 : s * 0x7fff;
      if (this.idx === this.chunk.length) {
        const rms = Math.sqrt(this.sumSq / this.chunk.length);
        const pcm = this.chunk.buffer.slice(0);
        this.port.postMessage({ pcm, rms }, [pcm]);
        this.idx = 0;
        this.sumSq = 0;
      }
    }
    return true;
  }
}

registerProcessor('pcm-capture', PcmCaptureProcessor);
