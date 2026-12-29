import { useRef, type PointerEvent } from "react";
import "./ImageGenerationLoader.css";

export interface ImageGenerationLoaderProps {
  elapsedMs: number;
  progress?: number;
  isLight?: boolean;
}

function computeImageProgress(elapsedMs: number, progress?: number): number {
  if (typeof progress === "number" && Number.isFinite(progress)) {
    return Math.min(100, Math.max(0, Math.round(progress)));
  }
  const safeElapsed = Math.max(0, elapsedMs);
  const asymptotic = 1 + Math.round(95 * (1 - Math.exp(-safeElapsed / 7000)));
  return Math.min(96, Math.max(1, asymptotic));
}

export function ImageGenerationLoader({
  elapsedMs,
  progress,
  isLight = false,
}: ImageGenerationLoaderProps) {
  const cardRef = useRef<HTMLDivElement>(null);
  const percent = computeImageProgress(elapsedMs, progress);

  function handlePointerMove(event: PointerEvent<HTMLDivElement>) {
    const el = cardRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const nx = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    const ny = ((event.clientY - rect.top) / rect.height) * 2 - 1;
    el.style.setProperty("--px", nx.toFixed(3));
    el.style.setProperty("--py", ny.toFixed(3));
  }

  function handlePointerLeave() {
    const el = cardRef.current;
    if (!el) return;
    el.style.setProperty("--px", "0");
    el.style.setProperty("--py", "0");
  }

  return (
    <div
      ref={cardRef}
      role="status"
      aria-label="Generating image"
      data-testid="image-generation-loader"
      className={isLight ? "image-gen-loader image-gen-loader--light" : "image-gen-loader"}
      onPointerMove={handlePointerMove}
      onPointerLeave={handlePointerLeave}
    >
      <div className="image-gen-loader__glow" aria-hidden="true" />
      <div className="image-gen-loader__layer image-gen-loader__dots--far" aria-hidden="true" />
      <div className="image-gen-loader__layer image-gen-loader__dots--near" aria-hidden="true" />
      <div className="image-gen-loader__shimmer" aria-hidden="true" />
      <span
        data-testid="image-generation-percent"
        className="image-gen-loader__percent"
      >
        {percent}%
      </span>
    </div>
  );
}
