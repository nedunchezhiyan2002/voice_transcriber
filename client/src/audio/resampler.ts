/**
 * Streaming resampler to 16 kHz used by the ScriptProcessorNode fallback.
 * Mirrors the implementation inside `public/worklets/pcm-capture.js`.
 */
export class Resampler {
  private readonly ratio: number;
  private buf = new Float32Array(0);
  private t = 0;

  constructor(inRate: number, outRate: number) {
    this.ratio = inRate / outRate;
  }

  push(input: Float32Array): Float32Array {
    const buf = new Float32Array(this.buf.length + input.length);
    buf.set(this.buf, 0);
    buf.set(input, this.buf.length);
    const { ratio } = this;
    const out = new Float32Array(Math.ceil(buf.length / ratio) + 1);
    let n = 0;
    let t = this.t;
    if (ratio >= 1) {
      while (t + ratio <= buf.length) {
        const start = Math.floor(t);
        const end = Math.max(start + 1, Math.floor(t + ratio));
        let sum = 0;
        for (let i = start; i < end; i++) sum += buf[i]!;
        out[n++] = sum / (end - start);
        t += ratio;
      }
    } else {
      while (t + 1 < buf.length) {
        const i = Math.floor(t);
        const frac = t - i;
        out[n++] = buf[i]! * (1 - frac) + buf[i + 1]! * frac;
        t += ratio;
      }
    }
    const consumed = Math.floor(t);
    this.buf = buf.slice(consumed);
    this.t = t - consumed;
    return out.subarray(0, n);
  }
}

export function floatTo16BitPcm(samples: Float32Array): Int16Array {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]!));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}
