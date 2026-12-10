"use client";

import { useState } from "react";
import type { ExportFormat } from "../../domain/model";
import type { StudioModel } from "../../application/selectors";
import { Button, Dialog } from "./ui";

export interface ExportSpec {
  format: ExportFormat;
  quality: number;
  jpegBg: "white" | "black";
  name: string;
}

const FORMATS: { value: ExportFormat; label: string; ext: string }[] = [
  { value: "png", label: "PNG", ext: "png" },
  { value: "webp", label: "WebP", ext: "webp" },
  { value: "avif", label: "AVIF", ext: "avif" },
  { value: "jpeg", label: "JPEG", ext: "jpg" },
];

export function ExportDialog({
  model,
  open,
  onClose,
  onDownload,
  onFormat,
  onQuality,
  onJpegBg,
}: {
  model: StudioModel;
  open: boolean;
  onClose: () => void;
  onDownload: (spec: ExportSpec) => void;
  onFormat: (f: ExportFormat) => void;
  onQuality: (q: number) => void;
  onJpegBg: (bg: "white" | "black") => void;
}) {
  const [format, setFormat] = useState<ExportFormat>(model.exportFormat);
  const [quality, setQuality] = useState(Math.round(model.exportQuality * 100));
  const [jpegBg, setJpegBg] = useState<"white" | "black">(model.jpegBg);
  const [name, setName] = useState(model.fileName.replace(/\.[^.]+$/, "") || "image");

  const ext = FORMATS.find((f) => f.value === format)?.ext ?? "png";
  const exportScale = model.resultScale ?? model.scale;
  const outName = `${name || "image"}-${exportScale}x.${ext}`;

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Export"
      footer={
        <>
          <Button variant="secondary" size="md" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            size="md"
            aria-label={`Download ${format.toUpperCase()}`}
            onClick={() => {
              const stem = name.trim() || "image";
              onFormat(format);
              onQuality(quality / 100);
              onJpegBg(jpegBg);
              onDownload({ format, quality: quality / 100, jpegBg, name: stem });
              onClose();
            }}
          >
            Download
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <div>
          <label htmlFor="export-name" className="text-[11px] font-medium tracking-[0.04em] text-muted uppercase">
            Name
          </label>
          <input
            id="export-name"
            data-autofocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="mt-1.5 h-8 w-full rounded-md border border-line bg-surface px-2.5 text-[13px] text-ink outline-none focus-visible:border-accent focus-visible:ring-2 focus-visible:ring-accent"
          />
          <p className="mt-1 text-[11px] text-faint">{outName}</p>
        </div>

        <div>
          <p className="text-[11px] font-medium tracking-[0.04em] text-muted uppercase">Format</p>
          <div className="mt-1.5 flex gap-1" role="group" aria-label="Format">
            {FORMATS.map((f) => (
              <Button
                key={f.value}
                size="sm"
                variant={format === f.value ? "primary" : "secondary"}
                aria-pressed={format === f.value}
                onClick={() => {
                  setFormat(f.value);
                  onFormat(f.value);
                }}
              >
                {f.label}
              </Button>
            ))}
          </div>
        </div>

        {format !== "png" && (
          <div>
            <div className="flex items-center justify-between">
              <label htmlFor="export-quality" className="text-[11px] font-medium tracking-[0.04em] text-muted uppercase">
                Quality
              </label>
              <span className="num text-[12px] text-ink">{quality}</span>
            </div>
            <input
              id="export-quality"
              type="range"
              min={50}
              max={100}
              step={1}
              value={quality}
              onChange={(e) => {
                const v = Number(e.target.value);
                setQuality(v);
                onQuality(v / 100);
              }}
              className="mt-2 w-full"
            />
          </div>
        )}

        {format === "jpeg" && (
          <div>
            <p className="text-[11px] font-medium tracking-[0.04em] text-muted uppercase">Background</p>
            <div className="mt-1.5 flex gap-1">
              {(["white", "black"] as const).map((bg) => (
                <button
                  key={bg}
                  type="button"
                  aria-label={`${bg} background`}
                  aria-pressed={jpegBg === bg}
                  onClick={() => {
                    setJpegBg(bg);
                    onJpegBg(bg);
                  }}
                  className={`inline-flex h-7 items-center gap-1.5 rounded-md border px-2 text-[12px] font-medium capitalize ${
                    jpegBg === bg ? "border-ink text-ink" : "border-line text-muted hover:bg-surface-2"
                  }`}
                >
                  <span
                    className={`h-3 w-3 rounded-sm border border-line-strong ${
                      bg === "white" ? "bg-white" : "bg-black"
                    }`}
                    aria-hidden="true"
                  />
                  {bg}
                </button>
              ))}
            </div>
            <p className="mt-1 text-[11px] text-faint">Flattens transparency for JPEG.</p>
          </div>
        )}

        <p className="num border-t border-line pt-3 text-[11px] text-muted">
          {model.outDims}
          {model.depth16 && format === "png" ? " · 16-bit PNG" : " · 8-bit"}
        </p>
      </div>
    </Dialog>
  );
}
