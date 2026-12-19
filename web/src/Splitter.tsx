import { useCallback, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';

/** A panel width kept in localStorage, so a resized panel stays that way. */
export function useStoredWidth(key: string, initial: number): [number, (w: number) => void] {
  const [width, setWidth] = useState(() => {
    const saved = Number(localStorage.getItem(key));
    return Number.isFinite(saved) && saved > 0 ? saved : initial;
  });
  const set = useCallback(
    (w: number) => {
      setWidth(w);
      localStorage.setItem(key, String(Math.round(w)));
    },
    [key],
  );
  return [width, set];
}

interface Props {
  /** Current width of the panel on the left of the divider. */
  width: number;
  onChange: (w: number) => void;
  min: number;
  /** Space that must stay free to the right of the divider. */
  keepRight: number;
  /** Width restored by a double-click. */
  initial: number;
  label: string;
}

/** A draggable divider that resizes the panel on its left. Arrow keys work too. */
export function Splitter({ width, onChange, min, keepRight, initial, label }: Props) {
  const drag = useRef<{ x: number; width: number; max: number } | null>(null);
  const [active, setActive] = useState(false);

  /** Widest the left panel may get, given where it starts on screen. */
  const maxFor = (el: HTMLElement) => {
    const left = el.getBoundingClientRect().left - width;
    return Math.max(min, window.innerWidth - left - keepRight);
  };
  const clamp = (w: number, max: number) => Math.min(max, Math.max(min, w));

  const down = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    // Capturing keeps the drag alive over frames and outside the window.
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { x: e.clientX, width, max: maxFor(e.currentTarget) };
    setActive(true);
  };
  const move = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (d) onChange(clamp(d.width + e.clientX - d.x, d.max));
  };
  const up = () => {
    drag.current = null;
    setActive(false);
  };
  const key = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 64 : 16;
    if (e.key === 'ArrowLeft') onChange(clamp(width - step, maxFor(e.currentTarget)));
    else if (e.key === 'ArrowRight') onChange(clamp(width + step, maxFor(e.currentTarget)));
    else if (e.key === 'Home') onChange(min);
    else if (e.key === 'Enter') onChange(clamp(initial, maxFor(e.currentTarget)));
    else return;
    e.preventDefault();
  };

  return (
    <div
      className={`splitter${active ? ' active' : ''}`}
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={Math.round(width)}
      aria-valuemin={min}
      tabIndex={0}
      title="Drag to resize · double-click to reset"
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={up}
      onDoubleClick={(e) => onChange(clamp(initial, maxFor(e.currentTarget)))}
      onKeyDown={key}
    />
  );
}
