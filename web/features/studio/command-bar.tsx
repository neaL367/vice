"use client";

import type { Scale } from "../../domain/model";
import type { StudioModel } from "../../application/selectors";
import { Badge, Button, ChevronDownIcon } from "./ui";

export function CommandBar({
  model,
  onScale,
  onUpscale,
  onCancel,
  onToggleAdvanced,
  advancedOpen,
  hasAdvanced,
}: {
  model: StudioModel;
  onScale: (s: Scale) => void;
  onUpscale: () => void;
  onCancel: () => void;
  onToggleAdvanced: () => void;
  advancedOpen: boolean;
  hasAdvanced: boolean;
}) {
  const scaleChanged = model.done && model.resultScale !== null && model.resultScale !== model.scale;
  return (
    <div className="shrink-0 border-t border-line bg-surface">
      <div className="flex min-h-14 flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2">
        <div
          className="flex h-8 items-center gap-0.5 rounded-md border border-line bg-bg p-0.5"
          role="group"
          aria-label="Scale"
        >
          {([2, 3, 4, 8] as const).map((s) => {
            const disabled =
              model.working ||
              (s === 8 && !model.canUse8) ||
              (model.isBurst && (s === 8 || s === 3));
            const reason = model.working
              ? "Wait for the current job or cancel it"
              : model.isBurst
                ? "Burst fusion is 2× or 4× only"
                : "8× needs more working memory than this device allows";
            const active = model.scale === s;
            return (
              <button
                key={s}
                onClick={() => onScale(s)}
                disabled={disabled}
                aria-pressed={active}
                aria-describedby={disabled && model.isBurst ? "burst-scale-reason" : undefined}
                title={disabled ? reason : undefined}
                className={`num h-7 min-w-9 rounded px-2 text-[13px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-35 ${
                  active
                    ? "bg-ink text-white"
                    : "text-muted hover:bg-surface-2 hover:text-ink"
                }`}
              >
                {s}×
              </button>
            );
          })}
        </div>

        <div className="flex flex-col leading-none">
          <span className="text-[10px] font-medium tracking-[0.08em] text-faint uppercase">
            Output
          </span>
          <span className="num mt-0.5 text-[12px] font-medium text-ink" title={`${model.inDims} → ${model.outDims}`}>
            {model.outDims}
          </span>
        </div>

        {model.done && (
          <div className="flex flex-wrap items-center gap-1.5">
            <span
              className={`num text-[11px] font-medium ${
                model.guarantee.startsWith("exact") ? "text-ok" : "text-warn"
              }`}
              title="Block-sum verification, measured on this result"
            >
              {model.guarantee}
            </span>
            {model.noisy && <Badge tone="warn">noise · sums waived</Badge>}
            {model.psfSigma !== undefined && (
              <Badge tone="warn">softness σ {model.psfSigma.toFixed(2)} · sums waived</Badge>
            )}
            {model.depth16 && <Badge>16-bit</Badge>}
          </div>
        )}

        <div className="ml-auto flex items-center gap-2">
          {hasAdvanced && !model.working && (
            <Button
              variant="ghost"
              size="sm"
              onClick={onToggleAdvanced}
              aria-expanded={advancedOpen}
              aria-controls="advanced-popover"
            >
              Advanced
              {(model.noiseOn || model.softness > 0) && (
                <span className="h-1.5 w-1.5 rounded-full bg-accent" aria-hidden="true" />
              )}
              <ChevronDownIcon />
            </Button>
          )}
          {model.working ? (
            <Button variant="secondary" size="md" onClick={onCancel} aria-label="Cancel processing">
              Cancel
            </Button>
          ) : model.done ? (
            scaleChanged ? (
              <Button variant="primary" size="md" onClick={onUpscale}>
                Apply {model.scale}×
              </Button>
            ) : (
              <Button variant="secondary" size="md" onClick={onUpscale}>
                Re-run
              </Button>
            )
          ) : (
            <Button variant="primary" size="md" onClick={onUpscale} disabled={!model.canRun}>
              Upscale
            </Button>
          )}
        </div>
      </div>
      {model.isBurst && (
        <p id="burst-scale-reason" className="px-4 pb-2 text-[11px] text-muted">
          Burst fusion is 2× or 4× only
        </p>
      )}
    </div>
  );
}
