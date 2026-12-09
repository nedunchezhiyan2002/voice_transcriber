import { floatTo16BitPcm, Resampler } from './resampler';

export const TARGET_SAMPLE_RATE = 16000;
const CHUNK_MS = 100;

export interface MicRecorderOptions {
  /** Receives 16 kHz 16-bit mono PCM chunks (~100 ms each). */
  onChunk?: (pcm: ArrayBuffer) => void;
}

export class MicPermissionError extends Error {}

/**
 * Captures the microphone with an AudioWorklet (or ScriptProcessorNode on old browsers)
 * and exposes an AnalyserNode for visualisation.
 */
export class MicRecorder {
  analyser?: AnalyserNode;
  /** Which capture path is in use; useful for diagnostics. */
  mode: 'worklet' | 'script-processor' | null = null;
  private ctx?: AudioContext;
  private stream?: MediaStream;
  private nodes: AudioNode[] = [];
  private worklet?: AudioWorkletNode;
  private paused = false;

  constructor(private readonly opts: MicRecorderOptions = {}) {}

  async start(): Promise<void> {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new MicPermissionError('Microphone capture requires a secure context (HTTPS or localhost).');
    }
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch (err) {
      const name = (err as DOMException).name;
      throw new MicPermissionError(
        name === 'NotAllowedError'
          ? 'Microphone permission was denied. Allow access in your browser settings and try again.'
          : name === 'NotFoundError'
            ? 'No microphone was found.'
            : `Could not access the microphone: ${(err as Error).message}`,
      );
    }

    const ctx = new AudioContext({ latencyHint: 'interactive' });
    this.ctx = ctx;
    if (ctx.state === 'suspended') await ctx.resume();
    const source = ctx.createMediaStreamSource(this.stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;
    analyser.smoothingTimeConstant = 0.6;
    source.connect(analyser);
    this.analyser = analyser;
    // Processing nodes must reach the destination to be pulled; a muted gain keeps it silent.
    const sink = ctx.createGain();
    sink.gain.value = 0;
    sink.connect(ctx.destination);
    this.nodes.push(source, analyser, sink);

    if (ctx.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
      try {
        await ctx.audioWorklet.addModule(`${import.meta.env.BASE_URL}worklets/pcm-capture.js`);
        const node = new AudioWorkletNode(ctx, 'pcm-capture', {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          channelCount: 1,
          processorOptions: { targetRate: TARGET_SAMPLE_RATE, chunkMs: CHUNK_MS },
        });
        node.port.onmessage = (e: MessageEvent<{ pcm: ArrayBuffer }>) => this.emit(e.data.pcm);
        source.connect(node);
        node.connect(sink);
        this.worklet = node;
        this.nodes.push(node);
        this.mode = 'worklet';
        return;
      } catch (err) {
        console.warn('AudioWorklet unavailable, falling back to ScriptProcessorNode', err);
      }
    }
    this.startScriptProcessor(ctx, source, sink);
  }

  private startScriptProcessor(ctx: AudioContext, source: MediaStreamAudioSourceNode, sink: GainNode) {
    const resampler = new Resampler(ctx.sampleRate, TARGET_SAMPLE_RATE);
    const chunkSamples = (TARGET_SAMPLE_RATE * CHUNK_MS) / 1000;
    let pending = new Float32Array(0);
    const processor = ctx.createScriptProcessor(4096, 1, 1);
    processor.onaudioprocess = (e) => {
      const out = resampler.push(e.inputBuffer.getChannelData(0));
      const merged = new Float32Array(pending.length + out.length);
      merged.set(pending);
      merged.set(out, pending.length);
      let offset = 0;
      while (merged.length - offset >= chunkSamples) {
        this.emit(floatTo16BitPcm(merged.subarray(offset, offset + chunkSamples)).buffer as ArrayBuffer);
        offset += chunkSamples;
      }
      pending = merged.slice(offset);
    };
    source.connect(processor);
    processor.connect(sink);
    this.nodes.push(processor);
    this.mode = 'script-processor';
  }

  private emit(pcm: ArrayBuffer) {
    if (!this.paused) this.opts.onChunk?.(pcm);
  }

  pause() {
    this.paused = true;
  }

  resume() {
    this.paused = false;
  }

  async stop() {
    this.worklet?.port.postMessage({ type: 'stop' });
    for (const n of this.nodes) n.disconnect();
    this.nodes = [];
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = undefined;
    this.analyser = undefined;
    if (this.ctx && this.ctx.state !== 'closed') await this.ctx.close();
    this.ctx = undefined;
  }
}
