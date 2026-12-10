"use client";

import type { StudioModel } from "../../application/selectors";
import { Button } from "./ui";

export type StatusTone = "idle" | "working" | "ok" | "error";

const DOT: Record<StatusTone, string> = {
  idle: "bg-zinc-400",
  working: "bg-amber-500",
  ok: "bg-ok",
  error: "bg-danger",
};

export function TopBar({
  model,
  status,
  tone,
  onReset,
  onNewFiles,
  onExport,
}: {
  model: StudioModel;
  status: string;
  tone: StatusTone;
  onReset: () => void;
  onNewFiles: (files: File[]) => void;
  onExport: () => void;
}) {
  return (
    <header className="flex h-12 shrink-0 items-center gap-3 border-b border-line bg-surface px-4">
      <button
        onClick={onReset}
        title="Back to start"
        aria-label="Back to start"
        className="text-[13px] font-semibold tracking-tight text-ink focus-visible:rounded focus-visible:ring-2 focus-visible:ring-accent"
      >
        Vice
      </button>
      <span className="h-4 w-px bg-line" aria-hidden="true" />
      <span className="min-w-0 truncate text-[13px] text-ink max-sm:hidden" title={model.fileName}>
        {model.fileName}
      </span>
      <span className="num hidden text-[12px] text-faint sm:inline">{model.inDims}</span>

      <div className="ml-auto flex min-w-0 items-center gap-2">
        <span
          role="status"
          aria-live="polite"
          className="inline-flex min-w-0 max-w-[42vw] items-center gap-1.5 truncate text-[11px] text-muted sm:text-[12px]"
        >
          <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${DOT[tone]}`} aria-hidden="true" />
          {status}
        </span>
        <label className="inline-flex h-7 cursor-pointer items-center rounded-md px-2.5 text-[12px] font-medium text-muted transition-colors hover:bg-surface-2 hover:text-ink">
          New
          <input
            type="file"
            accept="image/*"
            multiple
            className="sr-only"
            onChange={(e) => {
              const files = [...(e.target.files ?? [])];
              e.target.value = "";
              if (files.length > 0) onNewFiles(files);
            }}
          />
        </label>
        <Button
          variant="primary"
          size="sm"
          onClick={onExport}
          disabled={!model.canExport}
        >
          Export
        </Button>
      </div>
    </header>
  );
}
