import { useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { Shield, X } from 'lucide-react';
import type { Capture, PiiDetection, PiiType, RedactionBox } from '../../../shared/types';
import { displayRectToImageBox, isUsableManualBox, MAX_MANUAL_BOXES } from '../../../shared/pii-regions';

const TYPE_LABEL: Record<PiiType, string> = {
  email: 'Email',
  phone: 'Phone',
  name: 'Name',
  credit_card: 'Card',
  iban: 'IBAN',
  ip: 'IP address',
};

export interface PiiRedactionChoice {
  selectedIds: string[];
  manualBoxes: RedactionBox[];
}

interface Props {
  capture: Capture;
  scan: { imageDataUrl: string; detections: PiiDetection[] };
  onClose: () => void;
  onApply: (choice: PiiRedactionChoice) => Promise<void>;
  busy: boolean;
}

interface ManualRegion {
  key: string;
  box: RedactionBox;
}

export default function PiiRedactModal({ capture, scan, onClose, onApply, busy }: Props) {
  // Detected regions are pre-filled (all selected); the user can remove any of them.
  const [selected, setSelected] = useState<Set<string>>(() => new Set(scan.detections.map(d => d.id)));
  const [manual, setManual] = useState<ManualRegion[]>([]);
  const [dims, setDims] = useState({ w: 1, h: 1 });
  const [draft, setDraft] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const dragStart = useRef<{ x: number; y: number } | null>(null);
  const manualSeq = useRef(0);

  const allOn = selected.size === scan.detections.length && scan.detections.length > 0;
  const total = selected.size + manual.length;

  const toggle = (id: string) => {
    setSelected(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleAll = () => {
    setSelected(allOn ? new Set() : new Set(scan.detections.map(d => d.id)));
  };

  const removeManual = (key: string) => setManual(prev => prev.filter(m => m.key !== key));

  const localPoint = (e: ReactPointerEvent) => {
    const rect = stageRef.current?.getBoundingClientRect();
    if (!rect) return { x: 0, y: 0, w: 1, h: 1 };
    return {
      x: Math.max(0, Math.min(rect.width, e.clientX - rect.left)),
      y: Math.max(0, Math.min(rect.height, e.clientY - rect.top)),
      w: rect.width,
      h: rect.height,
    };
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (busy || e.button !== 0) return;
    // Clicking a region toggles it; don't start a draw from there.
    if ((e.target as HTMLElement).closest('[data-pii-region]')) return;
    if (manual.length >= MAX_MANUAL_BOXES) return;
    const p = localPoint(e);
    dragStart.current = { x: p.x, y: p.y };
    setDraft({ x0: p.x, y0: p.y, x1: p.x, y1: p.y });
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragStart.current) return;
    const p = localPoint(e);
    setDraft({ x0: dragStart.current.x, y0: dragStart.current.y, x1: p.x, y1: p.y });
  };

  const onPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    const start = dragStart.current;
    dragStart.current = null;
    setDraft(null);
    if (!start) return;
    const p = localPoint(e);
    const box = displayRectToImageBox(start, { x: p.x, y: p.y }, { width: p.w, height: p.h }, { width: dims.w, height: dims.h });
    if (!isUsableManualBox(box)) return;
    manualSeq.current += 1;
    const key = `manual-${manualSeq.current}`;
    setManual(prev => (prev.length >= MAX_MANUAL_BOXES ? prev : [...prev, { key, box }]));
  };

  const pct = (box: RedactionBox) => ({
    left: `${(box.x0 / dims.w) * 100}%`,
    top: `${(box.y0 / dims.h) * 100}%`,
    width: `${((box.x1 - box.x0) / dims.w) * 100}%`,
    height: `${((box.y1 - box.y0) / dims.h) * 100}%`,
  });

  const draftStyle = draft ? {
    left: Math.min(draft.x0, draft.x1),
    top: Math.min(draft.y0, draft.y1),
    width: Math.abs(draft.x1 - draft.x0),
    height: Math.abs(draft.y1 - draft.y0),
  } : undefined;

  return (
    <div className="modal-scrim" role="dialog" aria-modal="true" aria-labelledby="pii-redact-title" onClick={onClose}>
      <div className="modal pii-redact-modal" onClick={e => e.stopPropagation()}>
        <div className="modal-head">
          <div>
            <h2 id="pii-redact-title" className="section-title"><Shield size={18} style={{ verticalAlign: -3 }} /> Redact personal data</h2>
            <p className="modal-sub">On-device scan of <strong>{capture.filename}</strong>. Detected regions are pre-filled: click a region or untick it to remove it, and drag on the image to add a region the scan missed.</p>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close"><X size={16} /></button>
        </div>

        <div className="pii-redact-body">
          <div
            className="pii-redact-preview pii-redact-stage"
            ref={stageRef}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={() => { dragStart.current = null; setDraft(null); }}
          >
            <img
              src={scan.imageDataUrl}
              alt=""
              draggable={false}
              onLoad={e => setDims({ w: e.currentTarget.naturalWidth || 1, h: e.currentTarget.naturalHeight || 1 })}
            />
            {scan.detections.map(d => {
              const on = selected.has(d.id);
              return (
                <button
                  type="button"
                  key={d.id}
                  data-pii-region="detected"
                  className={`pii-redact-highlight pii-redact-region${on ? '' : ' pii-redact-region-off'}`}
                  style={pct(d.bbox)}
                  aria-pressed={on}
                  aria-label={`${TYPE_LABEL[d.type]} ${d.value}: ${on ? 'will be redacted, click to remove' : 'removed, click to restore'}`}
                  title={on ? 'Click to remove this region' : 'Click to restore this region'}
                  onClick={() => toggle(d.id)}
                />
              );
            })}
            {manual.map((m, i) => (
              <button
                type="button"
                key={m.key}
                data-pii-region="manual"
                className="pii-redact-highlight pii-redact-region pii-redact-region-manual"
                style={pct(m.box)}
                aria-label={`Manual region ${i + 1}: click to remove`}
                title="Manual region — click to remove"
                onClick={() => removeManual(m.key)}
              />
            ))}
            {draftStyle && <div className="pii-redact-draft" style={draftStyle} />}
          </div>
          <div className="pii-redact-list">
            {scan.detections.length === 0 ? (
              <div className="pii-redact-empty">
                No email, phone, name, card, IBAN, or IP patterns were found in the OCR text for this capture. Drag on the image to redact an area manually.
              </div>
            ) : (
              <>
                <button type="button" className="btn-ghost pii-redact-toggle-all" onClick={toggleAll}>
                  {allOn ? 'Deselect all' : 'Select all'}
                </button>
                <ul>
                  {scan.detections.map(d => (
                    <li key={d.id}>
                      <label className="pii-redact-row">
                        <input type="checkbox" checked={selected.has(d.id)} onChange={() => toggle(d.id)} />
                        <span className="pii-redact-type">{TYPE_LABEL[d.type]}</span>
                        <span className="pii-redact-value">{d.value}</span>
                      </label>
                    </li>
                  ))}
                </ul>
              </>
            )}
            {manual.length > 0 && (
              <ul className="pii-redact-manual-list" aria-label="Manual regions">
                {manual.map((m, i) => (
                  <li key={m.key} className="pii-redact-row">
                    <span className="pii-redact-type">Manual</span>
                    <span className="pii-redact-value">Region {i + 1} · {Math.round(m.box.x1 - m.box.x0)} × {Math.round(m.box.y1 - m.box.y0)} px</span>
                    <button type="button" className="btn-ghost pii-redact-remove" onClick={() => removeManual(m.key)} aria-label={`Remove manual region ${i + 1}`}>Remove</button>
                  </li>
                ))}
              </ul>
            )}
            <p className="pii-redact-hint">Drag on the preview to add a manual region. Click any region on the preview to remove or restore it.</p>
          </div>
        </div>

        <div className="annotation-actions">
          <button type="button" className="btn-ghost" onClick={onClose} disabled={busy}>Cancel</button>
          <button
            type="button"
            className="btn-primary"
            disabled={busy || total === 0}
            onClick={() => onApply({ selectedIds: scan.detections.filter(d => selected.has(d.id)).map(d => d.id), manualBoxes: manual.map(m => m.box) })}
          >
            {busy ? 'Saving…' : `Save redacted copy (${total})`}
          </button>
        </div>
      </div>
    </div>
  );
}
