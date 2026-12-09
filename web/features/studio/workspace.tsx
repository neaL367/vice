"use client";

import { useEffect, useRef, useState } from "react";
import { Controls } from "./controls";
import { Dropzone } from "./dropzone";
import { ImageStage } from "./image-stage";
import { hasAlpha, type ExportFormat, type PreciseResult, type Scale, type StudioImage } from "./model";
import { encodePrecisePng, lookupPreciseSource, preciseExportName } from "../../lib/precise";
import { verifyBlockSums, verifyBlockSums16 } from "../../lib/verify";
import { epsFromIso, lookupIso } from "../../lib/exif";
import { decodeFile, useStudioJob } from "./use-studio-job";
import { useView } from "./use-view";
import { eightXMaxSide, fitsEightX, ioForChannels, BURST_MAX_FRAMES } from "../../lib/engine";

// Workspace owns job + view state. Layout pinning:
// - the measured box fills the area; canvas never positions chrome;
// - toolbar, labels, status are SIBLINGS of the box, anchored to this
//   relative container (the app viewport area), never to image content;
// - the dock sits below in normal flow and can never cover the image.
//
// React notes: plain components by design — the React Compiler (enabled in
// next.config.ts) owns memoization. No manual useMemo/useCallback here.
export function Workspace() {
  const { job, batch, openImage, openBurst, reset, upscale, upscaleBatch, cancel } = useStudioJob();
  const [batchMode, setBatchMode] = useState(false);
  const [batchResults, setBatchResults] = useState<
    { name: string; output: StudioImage; precise?: PreciseResult; scale: Scale }[]
  >([]);
  const [scale, setScale] = useState<Scale>(2);
  const [exportFormat, setExportFormat] = useState<ExportFormat>("png");
  // JPEG has no alpha; choose the flattening background instead of forcing white.
  const [jpegBg, setJpegBg] = useState<"white" | "black">("white");
  // Replace-path failures (dock picker, header picker, drop, paste) must
  // never fail silent — a dead "nothing happens" is worse than an error.
  const [pickError, setPickError] = useState<string | null>(null);

  // Counter bumped on every successful open guarantees ActiveWorkspace
  // remounts (fresh zoom/pan/split/hint) even for same-name same-dims files.
  const [instance, setInstance] = useState(0);

  async function take(f: File | undefined) {
    if (!f) return;
    if (!f.type.startsWith("image/")) {
      setPickError("That file isn't an image. Try another image.");
      return;
    }
    try {
      const { image, name } = await decodeFile(f);
      accept(image, name);
    } catch (e) {
      // Concrete refusals (e.g. non-sRGB 16-bit PNG) need to reach the user;
      // a generic message would hide the actionable fix.
      setPickError(
        e instanceof Error && e.message.startsWith("16-bit")
          ? e.message
          : "We couldn't read this image. Try another image.",
      );
    }
  }

  /** Shared acceptance for every decode entry point (drop, picker, paste). */
  function accept(image: StudioImage, name: string) {
    // A scale chosen for the previous image may be illegal here (8× has a
    // depth-aware input cap); the dock disables the button but the active state
    // would otherwise survive and be used by the next Upscale.
    const precise = lookupPreciseSource(image.data);
    if (scale === 8 && !fitsEightX(image.w, image.h, precise ? ioForChannels(precise.ch) : undefined))
      setScale(2);
    setPickError(null);
    setBatchResults([]);
    setInstance((n) => n + 1);
    openImage(image, name);
  }

  // Multi-file drop/pick opens a burst (frame 0 = reference). Burst fusion
  // runs 2× or 4× only, so an armed 8× or 3× falls back to 2× on entry.
  async function takeBurst(fs: File[]) {
    const imgs = fs.filter((f) => f.type.startsWith("image/")).slice(0, BURST_MAX_FRAMES);
    if (imgs.length === 0) {
      setPickError("That file isn't an image. Try another image.");
      return;
    }
    if (imgs.length < 2) {
      await take(imgs[0]);
      return;
    }
    try {
      const decoded = await Promise.all(imgs.map((f) => decodeFile(f)));
      if (batchMode) {
        const results = await upscaleBatch(
          decoded.map(({ image, name }) => ({ image, name })),
          scale,
        );
        setBatchResults(
          results.map(({ name, result }) => ({
            name,
            output: result.output,
            precise: result.precise,
            scale,
          })),
        );
        setPickError(null);
        return;
      }
      try {
        openBurst(decoded);
      } catch (e) {
        // Burst-specific refusals (size mismatch, 16-bit frame) are actionable;
        // the generic decode message would hide them.
        setPickError(e instanceof Error ? e.message : "We couldn't use these images.");
        return;
      }
      // Only mutate the scale AFTER the burst was accepted: a refused burst
      // must not silently change the user's selection.
      if (scale === 8 || scale === 3) setScale(2);
      setPickError(null);
      setInstance((n) => n + 1);
    } catch {
      setPickError("We couldn't read these images. Try other images.");
    }
  }

  const takeRef = useRef(take);
  const takeBurstRef = useRef(takeBurst);
  useEffect(() => {
    takeRef.current = take;
    takeBurstRef.current = takeBurst;
  });

  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      const files: File[] = [];
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item.type.startsWith("image/")) {
          const f = item.getAsFile();
          if (f) files.push(f);
        }
      }
      if (files.length > 1) {
        void takeBurstRef.current(files);
      } else if (files.length === 1) {
        void takeRef.current(files[0]);
      }
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, []);

  async function download(out: StudioImage, name: string, s: number, precise?: PreciseResult) {
    const mime =
      exportFormat === "webp"
        ? "image/webp"
        : exportFormat === "avif"
          ? "image/avif"
          : exportFormat === "jpeg"
            ? "image/jpeg"
            : "image/png";
    // Browsers may not implement every encoder; the blob.type check below names
    // the file after what was actually produced, never the requested format.
    const quality =
      exportFormat === "jpeg" ? 0.92 : exportFormat === "webp" ? 0.95 : exportFormat === "avif" ? 0.9 : undefined;
    const needBg = exportFormat === "jpeg" && hasAlpha(out);
    try {
      // 16-bit sources export at full depth; the canvas path below would
      // quantise them to 8 bits. PNG only — WebP/JPEG have no 16-bit form.
      if (precise && exportFormat === "png") {
        const bytes = await encodePrecisePng(precise.samples, precise.w, precise.h, precise.ch);
        const pngBlob = new Blob([bytes as BlobPart], { type: "image/png" });
        const a = document.createElement("a");
        a.href = URL.createObjectURL(pngBlob);
        a.download = preciseExportName(name, s);
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 5000);
        return;
      }
      let blob: Blob | null = null;
      if (typeof OffscreenCanvas === "function") {
        const stage = new OffscreenCanvas(out.w, out.h);
        const ctx = stage.getContext("2d")!;
        if (needBg) {
          // putImageData writes alpha verbatim (no composite), so alpha is
          // composited over white via the source-over draw below.
          ctx.fillStyle = jpegBg === "black" ? "#000000" : "#ffffff";
          ctx.fillRect(0, 0, out.w, out.h);
          const tmp = new OffscreenCanvas(out.w, out.h);
          tmp.getContext("2d")!.putImageData(new ImageData(out.data, out.w, out.h), 0, 0);
          ctx.drawImage(tmp, 0, 0);
        } else {
          ctx.putImageData(new ImageData(out.data, out.w, out.h), 0, 0);
        }
        blob = await stage.convertToBlob({ type: mime, quality });
      } else {
        const c = document.createElement("canvas");
        c.width = out.w;
        c.height = out.h;
        const ctx = c.getContext("2d")!;
        if (needBg) {
          ctx.fillStyle = jpegBg === "black" ? "#000000" : "#ffffff";
          ctx.fillRect(0, 0, out.w, out.h);
          const tmp = document.createElement("canvas");
          tmp.width = out.w;
          tmp.height = out.h;
          tmp.getContext("2d")!.putImageData(new ImageData(out.data, out.w, out.h), 0, 0);
          ctx.drawImage(tmp, 0, 0);
        } else {
          ctx.putImageData(new ImageData(out.data, out.w, out.h), 0, 0);
        }
        blob = await new Promise<Blob | null>((resolve) => c.toBlob(resolve, mime, quality));
      }
      if (!blob) {
        setPickError(
          "Export failed — the result likely exceeds this device's canvas limits. Try a smaller scale.",
        );
        return;
      }
      // Name the file after what the browser actually produced: a canvas that
      // rejects the requested MIME silently falls back to PNG, and a .webp
      // containing PNG bytes is a trap for the next tool.
      const actualExt =
        blob.type === "image/webp" ? "webp" : blob.type === "image/avif" ? "avif" :
        blob.type === "image/jpeg" ? "jpg" : "png";
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = name.replace(/\.[^.]+$/, "") + `-${s}x.${actualExt}`;
      // Some browsers only honor click() on an attached anchor.
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    } catch {
      setPickError("Export failed — try a smaller scale or the PNG format.");
    }
  }

  if (job.kind === "idle") {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <Dropzone
          onImage={accept}
          onBurst={takeBurst}
          pickError={pickError}
          batchMode={batchMode}
          setBatchMode={setBatchMode}
        />
        {batch && (
          <p role="status" className="text-center text-[12.5px] text-[#a8a29e]">
            Batch {batch.done + 1}/{batch.total} · {batch.name}
          </p>
        )}
        <BatchTray
          items={batchResults}
          onDownload={(r) => download(r.output, r.name, r.scale, r.precise)}
        />
      </div>
    );
  }

  const input = job.input;
  if (!input) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center bg-[#0e0d0c] p-6">
        <p role="alert" className="text-[14px] text-[#ff9d94]">
          We couldn&apos;t process this image.
        </p>
      </div>
    );
  }
  // Keyed per image so view state (zoom/pan/split) resets on new uploads.
  // Burst uploads re-key on frame count so switching single↔burst resets too.
  // (Past the idle early-return above, job is never idle here.)
  const frameCount = job.frames?.length ?? 1;
  return (
    <ActiveWorkspace
      key={`${instance}-${job.name}-${input.w}x${input.h}-${frameCount}`}
      input={input}
      job={job}
      scale={scale}
      setScale={setScale}
      exportFormat={exportFormat}
      setExportFormat={setExportFormat}
      jpegBg={jpegBg}
      setJpegBg={setJpegBg}
      pickError={pickError}
      onPickFiles={(fs) => {
        if (fs.length > 1) void takeBurst(fs);
        else void take(fs[0]);
      }}
      onReset={() => {
        setBatchResults([]);
        reset();
      }}
      download={download}
      upscale={upscale}
      onCancel={cancel}
      batchMode={batchMode}
      setBatchMode={setBatchMode}
      batch={batch}
      batchResults={batchResults}
      onDownloadOne={(r) => download(r.output, r.name, r.scale, r.precise)}
    />
  );
}

function ActiveWorkspace({
  input,
  job,
  scale,
  setScale,
  exportFormat,
  setExportFormat,
  jpegBg,
  setJpegBg,
  pickError,
  onPickFiles,
  onReset,
  download,
  upscale,
  onCancel,
  batchMode,
  setBatchMode,
  batch,
  batchResults,
  onDownloadOne,
}: {
  // verification runs on this workspace's own result, so it resets with the key
  input: StudioImage;
  job: Exclude<ReturnType<typeof useStudioJob>["job"], { kind: "idle" }>;
  scale: Scale;
  setScale: (s: Scale) => void;
  exportFormat: ExportFormat;
  setExportFormat: (f: ExportFormat) => void;
  jpegBg: "white" | "black";
  setJpegBg: (bg: "white" | "black") => void;
  pickError: string | null;
  onPickFiles: (fs: File[]) => void;
  onReset: () => void;
  download: (out: StudioImage, name: string, s: number, precise?: PreciseResult) => void;
  upscale: (s: Scale, opts?: { eps?: number; softness?: number }) => Promise<void>;
  onCancel: () => void;
  batchMode: boolean;
  setBatchMode: (on: boolean) => void;
  batch: { done: number; total: number; name: string } | null;
  batchResults: { name: string; output: StudioImage; precise?: PreciseResult; scale: Scale }[];
  onDownloadOne: (r: { name: string; output: StudioImage; precise?: PreciseResult; scale: Scale }) => void;
}) {
  const result = job.kind === "done" ? job.output : null;
  const working = job.kind === "working";
  const framesN = job.frames?.length ?? 1;
  const [viewMode, setViewMode] = useState<"split" | "diff">("split");
  // A verification describes ONE result, so it is stored with the key of the
  // result it was run on and displayed only while that result is still shown.
  // Plain state went stale the moment a second upscale finished in the same
  // mount (the badge kept reporting the previous scale's blocks).
  const resultKey =
    job.kind === "done" ? `${job.scale}:${job.output.w}x${job.output.h}:${job.ms}` : null;
  const [verify, setVerify] = useState<{ key: string; text: string } | null>(null);
  const verifyText = verify && verify.key === resultKey ? verify.text : null;
  // Opt-in noise tolerance. Deliberately NOT auto-armed: the ISO -> eps constant
  // is not calibrated against real camera files yet, so turning the mode on
  // automatically could cost fidelity on a clean frame. One click arms it, and
  // the dock states the eps it will use.
  //
  // Both live here rather than in Workspace: this component is keyed per image
  // (see the key on <ActiveWorkspace>), so a new upload remounts it and the
  // "off by default" invariant needs no effect to enforce. Deriving the ISO per
  // render is a WeakMap lookup.
  const noiseIso = lookupIso(input.data)?.iso ?? null;
  const [noiseOn, setNoiseOn] = useState(false);
  // Opt-in PSF softness: never auto-armed, mutually exclusive with noise.
  const [softness, setSoftness] = useState(0);
  const preciseSrc = lookupPreciseSource(input.data);
  // The 8× cap is depth-aware: 16-bit RGB/RGBA moves more bytes than RGBA8, so
  // the advertised 384px side can still exceed the byte ceiling.
  const preciseIo = preciseSrc ? ioForChannels(preciseSrc.ch) : undefined;
  const eightXLimit = eightXMaxSide(preciseIo);

  // The guarantee, measured on the result the user is looking at. Noise-mode
  // results are expected to fail it (that path waives it), so the readout is
  // descriptive rather than a pass/fail claim.
  function runVerify() {
    if (job.kind !== "done" || !resultKey) return;
    let text: string;
    if (job.precise && preciseSrc) {
      const r = verifyBlockSums16(
        { data: job.precise.samples, w: job.precise.w, h: job.precise.h },
        { data: preciseSrc.samples, w: preciseSrc.w, h: preciseSrc.h, ch: preciseSrc.ch },
        job.scale,
      );
      text = r.exact
        ? `exact · ${r.blocks.toLocaleString()} blocks`
        : `${r.off.toLocaleString()}/${r.blocks.toLocaleString()} off · max ${r.maxDelta.toFixed(1)}`;
    } else {
      const r = verifyBlockSums(job.output, input, job.scale, 4);
      // Noise and PSF results deliberately waive exact sums: always report the
      // measured deviation rather than an "exact" badge that would be false.
      text = job.noisyEps || job.psfSigma
        ? `${r.off.toLocaleString()}/${r.blocks.toLocaleString()} off · max ${r.maxDelta.toFixed(2)}`
        : r.exact
          ? `exact · ${r.blocks.toLocaleString()} blocks`
          : `${r.off.toLocaleString()}/${r.blocks.toLocaleString()} off · max ${r.maxDelta.toFixed(2)}`;
    }
    setVerify({ key: resultKey, text });
  }
  const {
    attachBox,
    measure,
    rect,
    fraction,
    dividerX,
    zoomed,
    dragging,
    onPointerDown,
    onWheel,
    onDoubleClick,
    onKeyDown,
    resetView,
    zoomBy,
    zoomToHundred,
    setSplit,
    centerComparison,
  } = useView(input, result, working);
  // First-run coachmark: ActiveWorkspace remounts per image (keyed above),
  // so the hint returns for each new upload and retires on first touch.
  const [touched, setTouched] = useState(false);
  const split = (f: number) => {
    setTouched(true);
    setSplit(f);
  };

  // Accept new images anywhere in the active view: drag-drop + file pickers
  // keep working after the first upload. Paste is single-owned by Workspace
  // (exactly one window listener) — never subscribe here again.
  const pickRef = useRef(onPickFiles);
  useEffect(() => {
    pickRef.current = onPickFiles;
  }, [onPickFiles]);
  const dragDepth = useRef(0);
  const [dragOver, setDragOver] = useState(false);

  function imageFiles(dt: DataTransfer | null): File[] {
    if (!dt) return [];
    return [...(dt.files ?? [])].filter((f) => f.type.startsWith("image/"));
  }

  return (
    <div
      className="flex min-h-0 flex-1 flex-col bg-[#0e0d0c]"
      onDragEnter={(e) => {
        if (!e.dataTransfer?.types.includes("Files")) return;
        e.preventDefault();
        dragDepth.current++;
        setDragOver(true);
      }}
      onDragOver={(e) => {
        if (e.dataTransfer?.types.includes("Files")) e.preventDefault();
      }}
      onDragLeave={() => {
        dragDepth.current = Math.max(0, dragDepth.current - 1);
        if (dragDepth.current === 0) setDragOver(false);
      }}
      onDrop={(e) => {
        // Cancel the browser's default (navigate to / open the dropped file)
        // for ANY file drop, even when it contains no images: onDragOver
        // already accepted the drag, so returning early used to unload the
        // in-memory job and leave the overlay stuck.
        if (!e.dataTransfer?.types.includes("Files")) return;
        e.preventDefault();
        dragDepth.current = 0;
        setDragOver(false);
        const fs = imageFiles(e.dataTransfer);
        if (fs.length > 0) pickRef.current(fs);
      }}
    >
      {/* Slim header: brand · file meta · status · zoom */}
      <header className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-[#2a2724] bg-[#0e0d0c]/90 px-3 py-2 backdrop-blur sm:px-5">
        <div className="flex min-w-0 items-center gap-2.5">
          <button
            onClick={onReset}
            title="Back to start"
            aria-label="Back to start"
            className="flex h-7 w-7 items-center justify-center rounded-lg bg-[#f5f4f0] text-[14px] font-semibold text-[#0e0d0c]"
          >
            V
          </button>
          <span className="text-[14px] font-semibold tracking-tight text-[#f5f4f0]">Vice</span>
          <span className="hidden h-4 w-px bg-[#2a2724] sm:block" aria-hidden="true" />
          <span className="block max-w-[28vw] truncate font-mono text-[11.5px] text-[#a8a29e] tabular-nums">
            {job.name}
          </span>
          <span className="hidden font-mono text-[11.5px] text-[#6f6c66] tabular-nums sm:block">
            {input.w}×{input.h}
          </span>
        </div>

        <div className="ml-auto flex flex-wrap items-center gap-2">
          <span
            role="status"
            aria-live="polite"
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11.5px] font-medium ${
              job.kind === "done"
                ? "border-[#2f4a2f] bg-[#122416] text-[#9fd6a4]"
                : job.kind === "working"
                  ? "border-[#2a2724] bg-[#171512] text-[#a8a29e]"
                  : job.kind === "error"
                    ? "border-[#5a2b27] bg-[#2a1512] text-[#ff9d94]"
                    : "border-[#2a2724] bg-[#171512] text-[#a8a29e]"
            }`}
          >
            {working && <span className="vx-spinner !h-3 !w-3 !border-2" aria-hidden="true" />}
            {job.kind === "done"
              ? `Ready · ${job.output.w}×${job.output.h} · ${job.scale}× · ${(job.ms / 1000).toFixed(1)}s${job.frames && job.frames.length > 1 ? ` · fused ${job.frames.length}` : ""}`
              : job.kind === "working"
                ? "Working…"
                : job.kind === "error"
                  ? "Something went wrong"
                  : "Preview — pick a scale, then Upscale"}
          </span>
          <div
            className="flex items-center gap-0.5 rounded-full border border-[#2a2724] bg-[#171512] p-0.5 text-[12.5px]"
            role="group"
            aria-label="Zoom"
          >
            <button
              className="rounded-full px-2.5 py-1 text-[#a8a29e] hover:bg-white/[0.06] hover:text-[#f5f4f0]"
              onClick={() => zoomBy(1 / 1.25)}
              aria-label="Zoom out"
              title="Zoom out"
            >
              −
            </button>
            <button
              className="rounded-full px-2.5 py-1 text-[#a8a29e] hover:bg-white/[0.06] hover:text-[#f5f4f0]"
              onClick={zoomToHundred}
              aria-label="100 percent"
              title="Actual pixels (100%)"
            >
              1:1
            </button>
            <button
              className="rounded-full px-2.5 py-1 text-[#a8a29e] hover:bg-white/[0.06] hover:text-[#f5f4f0]"
              onClick={resetView}
              aria-label="Fit to view"
              title="Fit to view"
            >
              Fit
            </button>
            {result && (
              <button
                className="rounded-full px-2.5 py-1 text-[#a8a29e] hover:bg-white/[0.06] hover:text-[#f5f4f0]"
                onClick={centerComparison}
                aria-label="Center comparison divider"
                title="Center comparison divider"
              >
                Center
              </button>
            )}
            {result && (
              <button
                className={`rounded-full px-2.5 py-1 text-[12px] font-medium transition-colors ${
                  viewMode === "diff"
                    ? "bg-[#f5f4f0] text-[#0e0d0c]"
                    : "text-[#a8a29e] hover:bg-white/[0.06] hover:text-[#f5f4f0]"
                }`}
                onClick={() => setViewMode((m) => (m === "split" ? "diff" : "split"))}
                aria-pressed={viewMode === "diff"}
                aria-label="Toggle difference heatmap"
                title="Toggle amplified residual heat map"
              >
                {viewMode === "diff" ? "Split view" : "Diff"}
              </button>
            )}
            <button
              className="rounded-full px-2.5 py-1 text-[#a8a29e] hover:bg-white/[0.06] hover:text-[#f5f4f0]"
              onClick={() => zoomBy(1.25)}
              aria-label="Zoom in"
              title="Zoom in"
            >
              +
            </button>
          </div>
          <label className="cursor-pointer rounded-full border border-[#2a2724] bg-[#171512] px-3 py-1.5 text-[12px] font-medium text-[#a8a29e] hover:bg-white/[0.06] hover:text-[#f5f4f0]">
            New image
            <input
              type="file"
              accept="image/*"
              multiple
              className="sr-only"
              onChange={(e) => {
                const fs = [...(e.target.files ?? [])];
                e.target.value = "";
                if (fs.length > 0) pickRef.current(fs);
              }}
            />
          </label>
        </div>
        {job.kind === "error" && (
          <p role="alert" className="basis-full text-[13px] font-medium text-[#ff9d94]">
            {job.message}
          </p>
        )}
      </header>

      {/* Stage: padded card, never under the dock */}
      <div className="min-h-0 flex-1 bg-[#0e0d0c] px-3 pt-3 sm:px-5">
        <div className="relative h-full min-h-0 overflow-hidden rounded-2xl border border-[#2a2724] bg-[#0c0b0a] shadow-[0_24px_64px_-32px_rgba(0,0,0,0.9)]">
          <ImageStage
            input={input}
            result={result}
            working={working}
            startedAt={job.kind === "working" ? job.startedAt : null}
            progress={job.kind === "working" ? job.progress : null}
            framesN={framesN}
            attachBox={attachBox}
            measure={measure}
            rect={rect}
            fraction={fraction}
            dividerX={dividerX}
            zoomed={zoomed}
            dragging={dragging}
            mode={viewMode}
            onPointerDown={(e) => {
              // Dragging the image or the divider both count as a touch: the
              // comparison gesture may start on the canvas, not only the grip.
              setTouched(true);
              onPointerDown(e);
            }}
            onWheel={onWheel}
            onDoubleClick={onDoubleClick}
            onKeyDown={(e) => {
              // Keyboard interaction with the comparison counts as "touched":
              // the coachmark must retire for keyboard users too.
              setTouched(true);
              onKeyDown(e);
            }}
            setSplit={split}
          />
          {result && !touched && !working && viewMode === "split" && (
            <div
              className="pointer-events-none absolute z-10 -translate-x-1/2 rounded-full bg-[#f5f4f0] px-3 py-1.5 text-[12px] font-medium whitespace-nowrap text-[#0e0d0c] shadow-lg"
              style={{ left: `${dividerX}px`, top: `${rect.y + 12}px` }}
            >
              Drag to compare
            </div>
          )}
          {/* Corner hint: scroll to zoom · drag to pan/compare */}
          <div className="pointer-events-none absolute bottom-3 left-1/2 hidden -translate-x-1/2 rounded-full bg-black/60 px-3 py-1 text-[11px] text-[#a8a29e] backdrop-blur md:block">
            {result ? "Scroll to zoom · drag divider or image" : "Scroll to zoom · pick a scale below"}
          </div>
        </div>
      </div>

      <div className="flex shrink-0 flex-col items-center gap-2 bg-[#0e0d0c] px-3 pt-3 pb-4 sm:px-5">
        {batch && (
          <p role="status" className="text-[12.5px] font-medium text-[#a8a29e]">
            Batch {batch.done + 1}/{batch.total} · {batch.name}
          </p>
        )}
        {pickError && (
          <p role="alert" className="text-[12.5px] font-medium text-[#ff9d94]">
            {pickError}
          </p>
        )}
        <BatchTray items={batchResults} onDownload={onDownloadOne} />
        <Controls
          scale={scale}
          setScale={setScale}
          exportFormat={exportFormat}
          setExportFormat={setExportFormat}
          jpegBg={jpegBg}
          setJpegBg={setJpegBg}
          precise={job.kind === "done" && Boolean(job.precise)}
          noiseIso={framesN > 1 || preciseSrc ? null : noiseIso}
          noiseOn={noiseOn}
          setNoiseOn={setNoiseOn}
          noisy={job.kind === "done" && Boolean(job.noisyEps)}
          psf={job.kind === "done" ? job.psfSigma : undefined}
          softness={softness}
          setSoftness={setSoftness}
          canSoftness={framesN === 1 && !preciseSrc && scale !== 8}
          batchMode={batchMode}
          setBatchMode={setBatchMode}
          inDims={`${input.w}×${input.h}`}
          outDims={
            job.kind === "done" && job.scale === scale
              ? `${job.output.w}×${job.output.h}`
              : `${input.w * scale}×${input.h * scale}`
          }
          canUse8={fitsEightX(input.w, input.h, preciseIo)}
          eightXLimit={eightXLimit}
          isBurst={framesN > 1}
          canRun={job.kind === "ready" || job.kind === "done" || job.kind === "error"}
          working={working}
          canDownload={job.kind === "done"}
          onUpscale={() =>
            void upscale(scale, {
              eps: noiseOn && noiseIso ? epsFromIso(noiseIso) : 0,
              softness,
            })
          }
          onCancel={onCancel}
          onDownload={() => {
            if (job.kind === "done") download(job.output, job.name, job.scale, job.precise);
          }}
          onVerify={job.kind === "done" ? runVerify : undefined}
          verifyText={verifyText}
          onPickFiles={onPickFiles}
        />
      </div>
      {dragOver && (
        <div className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-6 backdrop-blur-[2px]">
          <div className="rounded-3xl border-2 border-dashed border-[#f5f4f0] bg-[#171512] px-10 py-8 text-center">
            <p className="text-[16px] font-semibold text-[#f5f4f0]">Drop to replace image</p>
            <p className="mt-1 text-[13px] text-[#a8a29e]">Single image or up to 8 frames to fuse</p>
          </div>
        </div>
      )}
    </div>
  );
}

/** Batch results are kept individually: each has its own download button. */
function BatchTray({
  items,
  onDownload,
}: {
  items: { name: string; output: StudioImage; precise?: PreciseResult; scale: Scale }[];
  onDownload: (r: { name: string; output: StudioImage; precise?: PreciseResult; scale: Scale }) => void;
}) {
  if (items.length === 0) return null;
  return (
    <div
      role="list"
      aria-label="Batch results"
      className="flex w-full max-w-[720px] flex-wrap justify-center gap-1.5"
    >
      {items.map((r, i) => (
        <div
          role="listitem"
          key={`${r.name}-${i}`}
          className="flex items-center gap-1 rounded-full border border-[#2a2724] bg-[#171512] px-2 py-1 text-[11px] text-[#a8a29e]"
        >
          <span className="max-w-[140px] truncate">{r.name}</span>
          <button
            onClick={() => onDownload(r)}
            aria-label={`Download ${r.name}`}
            className="rounded-full bg-[#f5f4f0] px-2 py-0.5 text-[10px] font-bold text-[#0e0d0c]"
          >
            ↓
          </button>
        </div>
      ))}
    </div>
  );
}
