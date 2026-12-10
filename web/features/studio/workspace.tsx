"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { StudioImage } from "../../domain/model";
import {
  buildStudioModel,
  verifyResult,
  type DownloadRequest,
  type WorkingJob,
} from "../../application/selectors";
import type { SessionState, WorkspaceSession } from "../../application/session";
import { useWorkspaceSession } from "../../application/use-workspace-session";
import { exportImage } from "../../platform/export";
import { AdvancedPopover } from "./advanced-popover";
import { CommandBar } from "./command-bar";
import { CompareHUD, ResultStrip } from "./compare-hud";
import { Dropzone } from "./dropzone";
import { ExportDialog, type ExportSpec } from "./export-dialog";
import { ImageStage } from "./image-stage";
import { TopBar, type StatusTone } from "./top-bar";
import { Button, XIcon } from "./ui";
import { useView } from "./use-view";

// Composition only: the session owns workflow, options and errors; the
// viewport owns its local geometry; this file wires them and renders.
export function Workspace() {
  const { state, session } = useWorkspaceSession();
  const { job, options, notice, batch, batchResults, sourceId } = state;
  const [toast, setToast] = useState<string | null>(null);

  const sessionRef = useRef(session);
  useEffect(() => {
    sessionRef.current = session;
  }, [session]);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 6000);
    return () => clearTimeout(timer);
  }, [toast]);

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
      if (files.length > 0) void sessionRef.current.openFiles(files);
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, []);

  function download(r: DownloadRequest, spec?: ExportSpec) {
    const format = spec?.format ?? options.exportFormat;
    const jpegBg = spec?.jpegBg ?? options.jpegBg;
    const quality = spec?.quality ?? options.exportQuality;
    const name = spec?.name ?? r.name;
    void exportImage({
      image: r.output,
      depth16: r.depth16,
      name,
      scale: r.scale,
      format,
      quality,
      jpegBg,
    }).catch((e) =>
      setToast(
        e instanceof Error
          ? e.message
          : "Export failed — try a smaller scale or the PNG format.",
      ),
    );
  }

  if (job.kind === "idle") {
    return (
      <div className="flex min-h-0 flex-1 flex-col bg-bg">
        <Dropzone
          onFiles={(fs) => void session.openFiles(fs)}
          pickError={notice?.message ?? null}
          batchMode={options.batchMode}
          setBatchMode={session.setBatchMode}
        />
        {batch && (
          <p role="status" className="border-t border-line px-4 py-2 text-[11px] text-muted">
            Batch {batch.done + 1}/{batch.total} · {batch.name}
          </p>
        )}
        <ResultStrip items={batchResults} onDownload={download} />
        {toast && <Toast message={toast} onClose={() => setToast(null)} />}
      </div>
    );
  }

  const input = job.input;
  if (!input) {
    return (
      <div className="flex min-h-0 flex-1 flex-col bg-bg">
        <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6">
          <p role="alert" className="text-[14px] font-medium text-danger">
            Something went wrong
          </p>
          <p className="max-w-md text-center text-[12px] text-muted">
            {job.kind === "error" ? job.message : "Could not process this image."}
          </p>
          <Button variant="primary" size="md" onClick={() => session.reset()}>
            Back to start
          </Button>
        </div>
      </div>
    );
  }

  const frames = job.frames?.length ?? 1;
  return (
    <>
      <ActiveWorkspace
        key={`${sourceId}-${job.name}-${input.w}x${input.h}-${frames}`}
        state={state}
        input={input}
        session={session}
        download={download}
      />
      {toast && <Toast message={toast} onClose={() => setToast(null)} />}
    </>
  );
}

function ActiveWorkspace({
  state,
  input,
  session,
  download,
}: {
  state: SessionState;
  input: StudioImage;
  session: WorkspaceSession;
  download: (r: DownloadRequest, spec?: ExportSpec) => void;
}) {
  const job = state.job as WorkingJob;
  const options = state.options;
  const guarantee = useMemo(
    () => (job.kind === "done" ? verifyResult(job, input) : ""),
    [job, input],
  );
  const model = useMemo(
    () => buildStudioModel(job, input, options, guarantee),
    [job, input, options, guarantee],
  );
  const result = job.kind === "done" ? job.output : null;
  const working = job.kind === "working";
  const frames = job.frames?.length ?? 1;
  const notice = state.notice;
  const batch = state.batch;
  const batchResults = state.batchResults;

  const [viewMode, setViewMode] = useState<"split" | "diff">("split");
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [touched, setTouched] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const dragDepth = useRef(0);

  const {
    attachBox,
    measure,
    rect,
    fraction,
    dividerX,
    box,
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

  const status =
    job.kind === "done"
      ? `Ready · ${(job.ms / 1000).toFixed(1)}s${frames > 1 ? ` · fused ${frames}` : ""}`
      : job.kind === "working"
        ? frames > 1
          ? `Fusing ${frames} frames…`
          : "Processing…"
        : job.kind === "error"
          ? "Something went wrong"
          : "Preview";
  const tone: StatusTone =
    job.kind === "done" ? "ok" : job.kind === "working" ? "working" : job.kind === "error" ? "error" : "idle";

  const split = (f: number) => {
    setTouched(true);
    setSplit(f);
  };
  const runUpscale = () => {
    setAdvancedOpen(false);
    void session.upscale();
  };
  const hasAdvanced = model.noiseIso !== null || model.canSoftness;
  const inlineError = job.kind === "error" ? job.message : notice?.message ?? null;

  function imageFiles(dt: DataTransfer | null): File[] {
    if (!dt) return [];
    return [...(dt.files ?? [])].filter((f) => f.type.startsWith("image/"));
  }

  return (
    <div
      className="flex min-h-0 flex-1 flex-col bg-bg"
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
        if (!e.dataTransfer?.types.includes("Files")) return;
        e.preventDefault();
        dragDepth.current = 0;
        setDragOver(false);
        const files = imageFiles(e.dataTransfer);
        if (files.length > 0) void session.openFiles(files);
      }}
    >
      <TopBar
        model={model}
        status={status}
        tone={tone}
        onReset={() => session.reset()}
        onNewFiles={(files) => void session.openFiles(files)}
        onExport={() => setExportOpen(true)}
      />

      {inlineError && (
        <div
          role="alert"
          className="flex items-center gap-2 border-b border-red-200 bg-red-50 px-4 py-2 text-[12px] text-danger"
        >
          <span className="min-w-0 flex-1 truncate">{inlineError}</span>
          {job.kind === "error" && (
            <button
              onClick={runUpscale}
              className="rounded px-1.5 py-0.5 font-medium underline underline-offset-2 hover:bg-red-100"
            >
              Retry
            </button>
          )}
          {notice && (
            <button
              onClick={() => session.dismissNotice()}
              aria-label="Dismiss notice"
              className="inline-flex h-6 w-6 items-center justify-center rounded hover:bg-red-100"
            >
              <XIcon />
            </button>
          )}
        </div>
      )}

      {batch && (
        <p role="status" className="border-b border-line bg-surface px-4 py-1.5 text-[11px] text-muted">
          Batch {batch.done + 1}/{batch.total} · {batch.name}
        </p>
      )}

      <div className="relative min-h-0 flex-1 bg-stage">
        <ImageStage
          input={input}
          result={result}
          working={working}
          progress={job.kind === "working" ? job.progress : null}
          attachBox={attachBox}
          measure={measure}
          rect={rect}
          fraction={fraction}
          dividerX={dividerX}
          zoomed={zoomed}
          dragging={dragging}
          mode={viewMode}
          onPointerDown={(e) => {
            setTouched(true);
            onPointerDown(e);
          }}
          onWheel={onWheel}
          onDoubleClick={onDoubleClick}
          onKeyDown={(e) => {
            setTouched(true);
            onKeyDown(e);
          }}
          setSplit={split}
        />

        <CompareHUD
          hasResult={Boolean(result)}
          mode={viewMode}
          top={rect.y + rect.h + 52 < box.h ? rect.y + rect.h + 10 : undefined}
          onFit={resetView}
          onHundred={zoomToHundred}
          onZoomIn={() => zoomBy(1.25)}
          onZoomOut={() => zoomBy(1 / 1.25)}
          onCenter={centerComparison}
          onToggleDiff={() => setViewMode((m) => (m === "split" ? "diff" : "split"))}
        />

        {result && !touched && !working && viewMode === "split" && (
          <div
            className="pointer-events-none absolute z-20 -translate-x-1/2 rounded bg-black/75 px-2 py-1 text-[11px] font-medium whitespace-nowrap text-white"
            style={{ left: `${dividerX}px`, top: `${rect.y + 12}px` }}
          >
            Drag to compare
          </div>
        )}
      </div>

      <ResultStrip items={batchResults} onDownload={(r) => download(r)} />

      <CommandBar
        model={model}
        onScale={session.setScale}
        onUpscale={runUpscale}
        onCancel={session.cancel}
        onToggleAdvanced={() => setAdvancedOpen((v) => !v)}
        advancedOpen={advancedOpen}
        hasAdvanced={hasAdvanced}
      />

      {hasAdvanced && (
        <AdvancedPopover
          model={model}
          open={advancedOpen}
          onClose={() => setAdvancedOpen(false)}
          onNoise={session.setNoiseOn}
          onSoftness={session.setSoftness}
        />
      )}

      {exportOpen && (
        <ExportDialog
          model={model}
          open
          onClose={() => setExportOpen(false)}
          onDownload={(spec) => {
            if (job.kind === "done")
              download(
                {
                  name: job.name,
                  output: job.output,
                  scale: job.scale,
                  depth16: job.depth16,
                },
                spec,
              );
          }}
          onFormat={session.setExportFormat}
          onQuality={session.setExportQuality}
          onJpegBg={session.setJpegBg}
        />
      )}

      {dragOver && (
        <div className="pointer-events-none fixed inset-0 z-40 flex items-center justify-center bg-bg/80">
          <div className="rounded-lg border-2 border-dashed border-accent px-8 py-6 text-center">
            <p className="text-[14px] font-semibold text-ink">Drop to replace image</p>
            <p className="mt-1 text-[12px] text-muted">Single image or up to 8 frames to fuse</p>
          </div>
        </div>
      )}
    </div>
  );
}

function Toast({ message, onClose }: { message: string; onClose: () => void }) {
  return (
    <div
      role="alert"
      className="fixed bottom-4 left-1/2 z-50 flex max-w-[min(90vw,480px)] -translate-x-1/2 items-center gap-2 rounded-md bg-ink px-3 py-2 text-[12px] text-white shadow-[0_8px_24px_rgba(0,0,0,0.18)]"
    >
      <span className="min-w-0 flex-1">{message}</span>
      <button
        onClick={onClose}
        aria-label="Dismiss message"
        className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-white/70 hover:bg-white/10 hover:text-white"
      >
        <XIcon />
      </button>
    </div>
  );
}
