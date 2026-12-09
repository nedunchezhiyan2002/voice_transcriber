import { useEffect, useRef } from 'react';

interface Props {
  analyser?: AnalyserNode;
  active: boolean;
}

/** Live oscilloscope + level meter drawn from the microphone AnalyserNode. */
export function Waveform({ analyser, active }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const levelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;

    let raf = 0;
    let level = 0;
    const data = new Float32Array(analyser?.fftSize ?? 2048);
    const styles = getComputedStyle(canvas);

    const draw = () => {
      const dpr = window.devicePixelRatio || 1;
      const { clientWidth: w, clientHeight: h } = canvas;
      if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
        canvas.width = w * dpr;
        canvas.height = h * dpr;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);

      const color = styles.color;
      ctx.lineWidth = 2;
      ctx.strokeStyle = color;
      ctx.globalAlpha = active ? 1 : 0.35;
      ctx.beginPath();

      if (analyser) {
        analyser.getFloatTimeDomainData(data);
        let sum = 0;
        const step = data.length / w;
        for (let x = 0; x < w; x++) {
          const v = data[Math.floor(x * step)] ?? 0;
          sum += v * v;
          const y = h / 2 + v * (h / 2) * 1.8;
          if (x === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        const rms = Math.sqrt(sum / w);
        level = level * 0.7 + Math.min(1, rms * 4) * 0.3;
      } else {
        ctx.moveTo(0, h / 2);
        ctx.lineTo(w, h / 2);
        level *= 0.8;
      }
      ctx.stroke();
      if (levelRef.current) levelRef.current.style.transform = `scaleX(${active ? level : 0})`;
      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [analyser, active]);

  return (
    <div className="space-y-2">
      <canvas ref={canvasRef} className="h-20 w-full text-indigo-500 dark:text-indigo-400" aria-hidden="true" />
      <div className="h-1.5 overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800" title="Microphone level">
        <div
          ref={levelRef}
          className="h-full origin-left rounded-full bg-gradient-to-r from-emerald-400 via-amber-400 to-rose-500 transition-transform duration-75"
          style={{ transform: 'scaleX(0)' }}
        />
      </div>
    </div>
  );
}
