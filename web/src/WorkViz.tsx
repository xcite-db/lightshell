// The graphics of the Tasks tab. One language throughout: a status has one colour and one shape,
// a ring is one thing cut into its parts, and a line is a plan with its items as stations.

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FocusEvent, type MouseEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { WorkItem, WorkStatus } from '../../server/src/protocol.ts';

export const STATUSES: { id: WorkStatus; label: string; hint: string }[] = [
  { id: 'todo', label: 'To do', hint: 'Waiting in the queue' },
  { id: 'doing', label: 'Doing', hint: 'Someone is working on it' },
  { id: 'review', label: 'To review', hint: 'Work on it stopped and left something to look at' },
  { id: 'done', label: 'Done', hint: 'Finished' },
];
export const statusLabel = (s: WorkStatus) => STATUSES.find((x) => x.id === s)?.label ?? s;

/** A status as a small mark, told apart by its shape as well as its colour. */
export function StatusMark({ s, live, size = 14 }: { s: WorkStatus; live?: boolean; size?: number }) {
  return (
    <svg className={`wk-mark s-${s}${live ? ' live' : ''}`} width={size} height={size} viewBox="0 0 16 16" aria-hidden="true">
      {s === 'todo' && <circle cx="8" cy="8" r="5.75" className="line" />}
      {s === 'doing' && (
        <>
          <circle cx="8" cy="8" r="6" className="line" />
          <circle cx="8" cy="8" r="3" className="fill" />
        </>
      )}
      {s === 'review' && <rect x="3.2" y="3.2" width="9.6" height="9.6" rx="1.8" transform="rotate(45 8 8)" className="fill" />}
      {s === 'done' && (
        <>
          <circle cx="8" cy="8" r="7" className="fill" />
          <path d="M4.8 8.3l2.2 2.2 4.2-4.6" className="cut" />
        </>
      )}
    </svg>
  );
}

/** A small box of words beside what is pointed at or has the keyboard's focus. */
export function useTip(): { tip: ReactNode; on: (content: ReactNode) => Record<string, unknown> } {
  const [at, setAt] = useState<{ x: number; y: number; below: boolean; content: ReactNode } | null>(null);
  const show = (el: Element, content: ReactNode) => {
    const r = el.getBoundingClientRect();
    const below = r.top < 90;
    setAt({ x: Math.min(window.innerWidth - 130, Math.max(130, r.left + r.width / 2)), y: below ? r.bottom + 8 : r.top - 8, below, content });
  };
  const hide = () => setAt(null);
  return {
    tip: at && createPortal(
      <div className={`wk-tip${at.below ? ' below' : ''}`} style={{ left: at.x, top: at.y }} role="tooltip">
        {at.content}
      </div>,
      document.body,
    ),
    on: (content) => ({
      onMouseEnter: (e: MouseEvent<Element>) => show(e.currentTarget, content),
      onMouseLeave: hide,
      onFocus: (e: FocusEvent<Element>) => e.currentTarget.matches(':focus-visible') && show(e.currentTarget, content),
      onBlur: hide,
      onMouseDown: hide,
    }),
  };
}

export interface Part {
  s: WorkStatus;
  text: string;
}

/** The parts of an item's work, from its steps: while it is being done, the first that is not done is the one under way. */
export function stepParts(w: WorkItem): Part[] {
  const steps = w.progress?.steps ?? [];
  const now = w.status === 'doing' ? steps.findIndex((x) => !x.done) : -1;
  return steps.map((x, i) => ({ s: x.done ? 'done' : i === now ? 'doing' : 'todo', text: x.text }));
}

/** A ring cut into its parts. With many parts it is one arc for each status. */
export function Dial({ parts, size = 104, live, label, children }: { parts: Part[]; size?: number; live?: boolean; label: string; children?: ReactNode }) {
  const { tip, on } = useTip();
  const width = size >= 80 ? 7 : size >= 44 ? 5 : 3.5;
  const r = (size - width) / 2 - 1;
  const round = 2 * Math.PI * r;
  const single = parts.length > 0 && parts.length * 7 < round;
  const arcs: { s: WorkStatus; n: number; text: string }[] = single
    ? parts.map((p) => ({ s: p.s, n: 1, text: p.text }))
    : (['done', 'review', 'doing', 'todo'] as WorkStatus[]).map((s) => ({ s, n: parts.filter((p) => p.s === s).length, text: statusLabel(s) })).filter((a) => a.n);
  const gap = arcs.length > 1 ? 2.5 : 0;
  let from = 0;
  return (
    <span className={`wk-dial${live ? ' live' : ''}`} style={{ width: size, height: size }}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} role="img" aria-label={label}>
        {!arcs.length && <circle cx={size / 2} cy={size / 2} r={r} strokeWidth={width} className="arc s-todo" />}
        {!arcs.length && live && <circle cx={size / 2} cy={size / 2} r={r} strokeWidth={width} className="arc s-doing sweep" strokeDasharray={`${round * 0.22} ${round}`} />}
        {arcs.map((a, i) => {
          const len = (a.n / parts.length) * round;
          const at = from;
          from += len;
          return (
            <circle
              key={i}
              cx={size / 2}
              cy={size / 2}
              r={r}
              strokeWidth={width}
              className={`arc s-${a.s}`}
              strokeDasharray={`${Math.max(1, len - gap)} ${round}`}
              strokeDashoffset={-at}
              transform={`rotate(-90 ${size / 2} ${size / 2})`}
              {...on(
                <>
                  <StatusMark s={a.s} size={12} /> {single ? a.text : `${a.n} ${a.text.toLowerCase()}`}
                </>,
              )}
            />
          );
        })}
      </svg>
      {children !== undefined && <span className="wk-dial-in">{children}</span>}
      {tip}
    </span>
  );
}

/** Steps as a thin row of segments, for places with one line to spare. */
export function Segments({ parts, label }: { parts: Part[]; label?: string }) {
  if (!parts.length) return null;
  const done = parts.filter((p) => p.s === 'done').length;
  return (
    <span className="wk-segs" title={label ?? `${done} of ${parts.length} done`}>
      {parts.length <= 14 ? (
        <span className="wk-seg-row" aria-hidden="true">
          {parts.map((p, i) => (
            <i key={i} className={`s-${p.s}`} />
          ))}
        </span>
      ) : (
        <span className="wk-seg-row" aria-hidden="true">
          {done > 0 && <i className="s-done" style={{ flexGrow: done }} />}
          {done < parts.length && <i className="s-todo" style={{ flexGrow: parts.length - done }} />}
        </span>
      )}
      <span className="num">
        {done}/{parts.length}
      </span>
    </span>
  );
}

/** Everything in the queue as one bar, from finished to waiting. */
export function FlowBar({ items, onPick }: { items: WorkItem[]; onPick: () => void }) {
  const { tip, on } = useTip();
  const parts = (['done', 'review', 'doing', 'todo'] as WorkStatus[]).map((s) => ({ s, n: items.filter((w) => w.status === s).length }));
  const share = (n: number) => `${Math.round((n / items.length) * 100)}%`;
  return (
    <div className="wk-flow">
      <div className="wk-flow-bar">
        {parts.map(
          ({ s, n }) =>
            n > 0 && (
              <button key={s} className={`s-${s}`} style={{ flexGrow: n }} aria-label={`${statusLabel(s)}: ${n} of ${items.length}, ${share(n)}. Show the board`} onClick={onPick} {...on(`${statusLabel(s)}: ${n} of ${items.length} (${share(n)})`)} />
            ),
        )}
      </div>
      <div className="wk-flow-key">
        {parts.map(({ s, n }) => (
          <span key={s} className={n ? '' : 'none'}>
            <StatusMark s={s} size={12} /> <b>{n}</b> {statusLabel(s).toLowerCase()}
          </span>
        ))}
      </div>
      {tip}
    </div>
  );
}

const LOG = /^(\d{4}-\d\d-\d\d) (\d\d:\d\d) — (.*)$/s;
/** A line of an item's log taken apart; no time when it was not written by lightshell. */
export function logLine(l: string): { at?: number; text: string } {
  const m = LOG.exec(l);
  const at = m ? new Date(`${m[1]}T${m[2]}`).getTime() : NaN;
  return m && Number.isFinite(at) ? { at, text: m[3] } : { text: l };
}

/** When an item was finished: as its log says, or else when its file last changed. */
export function finishedAt(w: WorkItem): number | undefined {
  if (w.status !== 'done') return undefined;
  for (let i = w.log.length - 1; i >= 0; i--) {
    const l = logLine(w.log[i]);
    if (l.at && /^Marked done|in the default branch\.$|issue was closed/.test(l.text)) return l.at;
  }
  return w.updated;
}

const ORDER: Record<WorkStatus, number> = { done: 0, review: 1, doing: 2, todo: 3 };
const MOST = 22;

/** The items of a plan in the order they are gone through: finished, under way, waiting as queued. */
export function alongLine(items: WorkItem[]): WorkItem[] {
  return items
    .map((w, i) => ({ w, i, at: finishedAt(w) ?? 0 }))
    .sort((a, b) => ORDER[a.w.status] - ORDER[b.w.status] || a.at - b.at || a.i - b.i)
    .map((x) => x.w);
}

/** One plan as a line, with its items as the stations. What does not fit is counted at either end. */
export function PlanLine({ items, live, current, onPick, onMore }: { items: WorkItem[]; live: (w: WorkItem) => boolean; current?: number | null; onPick: (w: WorkItem) => void; onMore: () => void }) {
  const { tip, on } = useTip();
  const all = alongLine(items);
  const done = all.filter((w) => w.status === 'done');
  const open = all.filter((w) => w.status !== 'done');
  const roomForDone = Math.max(3, MOST - open.length);
  const before = all.length > MOST ? Math.max(0, done.length - roomForDone) : 0;
  const shown = [...done.slice(before), ...open].slice(0, MOST);
  const after = all.length - before - shown.length;
  return (
    <div className="wk-line">
      {before > 0 && (
        <button className="wk-more s-done" onClick={onMore} title={`${before} more done`}>
          {before}
        </button>
      )}
      {shown.map((w, i) => (
        <span key={w.file} className={`wk-stop s-${w.status}${i === 0 && !before ? ' first' : ''}`}>
          <button
            className={w.id === current ? 'current' : ''}
            aria-label={`${w.id} ${w.title}: ${statusLabel(w.status)}`}
            onClick={() => onPick(w)}
            {...on(
              <>
                <b>
                  {w.id} {w.title}
                </b>
                <span>
                  <StatusMark s={w.status} size={12} /> {statusLabel(w.status)}
                  {w.progress?.steps.length ? ` · ${w.progress.steps.filter((x) => x.done).length} of ${w.progress.steps.length} steps` : ''}
                </span>
              </>,
            )}
          >
            <StatusMark s={w.status} live={live(w)} size={18} />
          </button>
        </span>
      ))}
      {after > 0 && (
        <button className="wk-more" onClick={onMore} title={`${after} more`}>
          +{after}
        </button>
      )}
      {tip}
    </div>
  );
}

const DAY = 86_400_000;
const dayOf = (t: number) => new Date(t).setHours(0, 0, 0, 0);
const dayName = (t: number) => new Date(t).toLocaleDateString([], { month: 'short', day: 'numeric' });

/** How the queue grew and how it was worked off, a day at a time; nothing before there are three days to show. */
export function BurnUp({ items }: { items: WorkItem[] }) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [over, setOver] = useState<number | null>(null);
  const today = dayOf(Date.now());
  const days = useMemo(() => {
    if (!items.length) return [];
    const first = Math.min(...items.map((w) => dayOf(Math.min(w.created, finishedAt(w) ?? Infinity))));
    // By the calendar, not by 24 hours: a day may have 23 or 25.
    const count = Math.min(60, Math.round((today - first) / DAY) + 1);
    return Array.from({ length: count }, (_, i) => {
      const at = new Date(today);
      at.setDate(at.getDate() - (count - 1 - i));
      const end = new Date(at).setHours(24, 0, 0, 0);
      return { at: at.getTime(), all: items.filter((w) => w.created < end).length, done: items.filter((w) => (finishedAt(w) ?? Infinity) < end).length };
    });
  }, [items, today]);
  const enough = days.length >= 3;
  useLayoutEffect(() => {
    if (!box.current) return;
    const el = box.current;
    const see = new ResizeObserver(() => setWidth(el.clientWidth));
    see.observe(el);
    setWidth(el.clientWidth);
    return () => see.disconnect();
  }, [enough]);
  if (!enough) return null;
  const H = 150;
  const m = { l: 28, r: 62, t: 10, b: 22 };
  const top = Math.max(...days.map((d) => d.all), 4);
  const tick = [1, 2, 5, 10, 20, 50, 100, 200, 500].find((n) => top / n <= 4) ?? 1000;
  const max = Math.ceil(top / tick) * tick;
  const w = Math.max(0, width - m.l - m.r);
  const x = (i: number) => m.l + (i / (days.length - 1)) * w;
  const y = (n: number) => m.t + (1 - n / max) * (H - m.t - m.b);
  const line = (k: 'all' | 'done') => days.map((d, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)} ${y(d[k]).toFixed(1)}`).join('');
  const last = days[days.length - 1];
  const at = over === null ? null : days[over];
  // The two names at the end are kept from running into each other.
  const apart = Math.abs(y(last.all) - y(last.done)) < 15 ? 8 : 0;
  return (
    <div
      ref={box}
      className="wk-burn"
      tabIndex={0}
      role="group"
      aria-label={`Items in the queue and items done over ${days.length} days. Arrow keys go through the days.`}
      onKeyDown={(e) => {
        const by = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0;
        if (!by) return;
        e.preventDefault();
        setOver((i) => Math.max(0, Math.min(days.length - 1, (i ?? days.length - 1) + by)));
      }}
      onBlur={() => setOver(null)}
      onMouseMove={(e) => {
        const px = e.clientX - e.currentTarget.getBoundingClientRect().left;
        setOver(w ? Math.max(0, Math.min(days.length - 1, Math.round(((px - m.l) / w) * (days.length - 1)))) : null);
      }}
      onMouseLeave={() => setOver(null)}
    >
      {width > 0 && (
        <svg width={width} height={H} aria-hidden="true">
          {Array.from({ length: max / tick + 1 }, (_, i) => i * tick).map((n) => (
            <g key={n}>
              <line x1={m.l} x2={m.l + w} y1={y(n)} y2={y(n)} className="grid" />
              <text x={m.l - 8} y={y(n) + 4} textAnchor="end">
                {n}
              </text>
            </g>
          ))}
          <text x={m.l} y={H - 5}>
            {dayName(days[0].at)}
          </text>
          <text x={m.l + w} y={H - 5} textAnchor="end">
            Today
          </text>
          <path d={`${line('done')}L${x(days.length - 1)} ${y(0)}L${x(0)} ${y(0)}Z`} className="wash" />
          <path d={line('all')} className="all" />
          <path d={line('done')} className="done" />
          {at && over !== null && <line x1={x(over)} x2={x(over)} y1={m.t} y2={H - m.b} className="cross" />}
          <circle cx={x(over ?? days.length - 1)} cy={y((at ?? last).all)} r="4" className="dot all" />
          <circle cx={x(over ?? days.length - 1)} cy={y((at ?? last).done)} r="4" className="dot done" />
          <text x={m.l + w + 10} y={y(last.all) + 4 - apart} className="name">
            {last.all} in all
          </text>
          <text x={m.l + w + 10} y={y(last.done) + 4 + apart} className="name">
            {last.done} done
          </text>
        </svg>
      )}
      {at && over !== null && (
        <div className="wk-burn-tip" style={over > days.length / 2 ? { right: width - x(over) + 10 } : { left: x(over) + 10 }} role="status">
          <b>{dayName(at.at)}</b>
          <span>
            {at.done} done of {at.all}
          </span>
        </div>
      )}
    </div>
  );
}

/** The time now, told again every so often while `on`; for clocks of work under way. */
export function useNow(on: boolean, every = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    setNow(Date.now());
    const timer = window.setInterval(() => !document.hidden && setNow(Date.now()), every);
    return () => window.clearInterval(timer);
  }, [on, every]);
  return now;
}

/** 4:07, or 1:12:30. */
export function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const two = (n: number) => String(n).padStart(2, '0');
  return s < 3600 ? `${Math.floor(s / 60)}:${two(s % 60)}` : `${Math.floor(s / 3600)}:${two(Math.floor((s % 3600) / 60))}:${two(s % 60)}`;
}

