import React from 'react';
import { motion } from 'framer-motion';
import type { FloorPlan, FloorTable } from '../../core/config/types';
import { STAMP_EASE } from '../../lib/motion';

export type TableState = 'free' | 'selected' | 'booked' | 'small';

const points = (list: [number, number][]) => list.map((point) => point.join(',')).join(' ');

/** Chair positions: around a round table, or along the side facing away from the couch. */
function chairs(table: FloorTable): [number, number][] {
  const [x, y] = table.at;
  if ('round' in table.shape) {
    const distance = table.shape.round + 15;
    return Array.from({ length: table.seats }, (_, index) => {
      const angle = (index / table.seats) * Math.PI * 2 - Math.PI / 2;
      return [x + Math.cos(angle) * distance, y + Math.sin(angle) * distance];
    });
  }
  const { width, height, couch } = table.shape;
  const count = couch ? table.seats - 2 : table.seats;
  const along = (index: number, length: number) => ((index + 1) / (count + 1) - 0.5) * length;
  return Array.from({ length: count }, (_, index): [number, number] => {
    switch (couch) {
      case 'bottom': return [x + along(index, width), y - height / 2 - 14];
      case 'top': return [x + along(index, width), y + height / 2 + 14];
      case 'left': return [x + width / 2 + 14, y + along(index, height)];
      default: return [x - width / 2 - 14, y + along(index, height)];
    }
  });
}

function couchRect(table: FloorTable) {
  if ('round' in table.shape || !table.shape.couch) return null;
  const { width, height, couch } = table.shape;
  const [x, y] = table.at;
  const depth = 34;
  const gap = 6;
  const vertical = couch === 'left' || couch === 'right';
  const w = vertical ? depth : width + 10;
  const h = vertical ? height + 10 : depth;
  const cx = couch === 'left' ? x - width / 2 - gap - depth / 2 : couch === 'right' ? x + width / 2 + gap + depth / 2 : x;
  const cy = couch === 'top' ? y - height / 2 - gap - depth / 2 : couch === 'bottom' ? y + height / 2 + gap + depth / 2 : y;
  return <rect x={cx - w / 2} y={cy - h / 2} width={w} height={h} rx={10} className="fill-ink/10 stroke-ink/30" strokeWidth={3} />;
}

const TOP_STYLE: Record<TableState, string> = {
  free: 'fill-surface stroke-primary',
  selected: 'fill-accent stroke-primary',
  booked: 'fill-ink/[0.06] stroke-ink/30',
  small: 'fill-surface stroke-ink/25',
};

const TableMark: React.FC<{ table: FloorTable; state: TableState; onPick: () => void; label: string }> = ({ table, state, onPick, label }) => {
  const [x, y] = table.at;
  const interactive = state === 'free' || state === 'selected';
  const size = 'round' in table.shape ? table.shape.round : Math.min(table.shape.width, table.shape.height) / 2;
  const top = 'round' in table.shape
    ? <circle cx={x} cy={y} r={table.shape.round} />
    : <rect x={x - table.shape.width / 2} y={y - table.shape.height / 2} width={table.shape.width} height={table.shape.height} rx={8} />;

  return (
    <g
      role="button"
      tabIndex={interactive ? 0 : -1}
      aria-pressed={state === 'selected'}
      aria-disabled={!interactive}
      aria-label={label}
      onClick={interactive ? onPick : undefined}
      onKeyDown={(event) => {
        if (interactive && (event.key === 'Enter' || event.key === ' ')) {
          event.preventDefault();
          onPick();
        }
      }}
      className={`group outline-none ${interactive ? 'cursor-pointer' : 'cursor-not-allowed'} ${state === 'small' ? 'opacity-45' : ''}`}
    >
      {/* A finger-sized target around the small tables, invisible. */}
      <circle cx={x} cy={y} r={Math.max(size + 30, 60)} fill="transparent" />
      <circle cx={x} cy={y} r={Math.max(size + 30, 60)} className="fill-none stroke-primary opacity-0 group-focus-visible:opacity-100" strokeWidth={5} strokeDasharray="14 10" />
      {chairs(table).map(([cx, cy], index) => (
        <circle key={index} cx={cx} cy={cy} r={10} className={state === 'booked' ? 'fill-ink/10' : 'fill-ink/25'} />
      ))}
      {couchRect(table)}
      <motion.g
        key={state === 'selected' ? 'stamped' : 'rest'}
        initial={state === 'selected' ? { scale: 0.62 } : false}
        animate={{ scale: 1 }}
        transition={{ duration: 0.38, ease: STAMP_EASE }}
        style={{ transformBox: 'fill-box', transformOrigin: 'center' }}
        className={`${TOP_STYLE[state]} transition-colors group-hover:[&>*:first-child]:stroke-[7px]`}
        strokeWidth={state === 'selected' ? 6 : 4}
        strokeDasharray={state === 'booked' ? '10 8' : undefined}
      >
        {top}
        <text
          x={x}
          y={y}
          textAnchor="middle"
          dominantBaseline="central"
          strokeWidth={0}
          className={`font-display font-extrabold ${state === 'booked' ? 'fill-ink/40' : 'fill-primary'}`}
          fontSize={size >= 50 ? 44 : 38}
        >
          {table.number}
        </text>
      </motion.g>
    </g>
  );
};

/**
 * The restaurant's own floor, drawn from config. Rooms and stools are for
 * orientation; only the tables are controls (toggle buttons, Enter or Space).
 */
export const FloorPlanPicker: React.FC<{
  plan: FloorPlan;
  stateOf: (table: FloorTable) => TableState;
  labelOf: (table: FloorTable, state: TableState) => string;
  onPick: (table: FloorTable) => void;
  title: string;
}> = ({ plan, stateOf, labelOf, onPick, title }) => (
  <svg viewBox={plan.viewBox.join(' ')} className="block h-auto w-full select-none" role="group" aria-label={title}>
    {/* The building is filled navy and the rooms sit on it, so the gaps between them read as walls. */}
    <polygon points={points(plan.outline)} className="fill-primary stroke-primary" strokeWidth={14} strokeLinejoin="round" />
    {plan.rooms.map((room) => (
      <g key={room.name} aria-hidden="true">
        <polygon points={points(room.points)} className="fill-paper" />
        {room.kind === 'service' && <polygon points={points(room.points)} className="fill-ink/[0.08]" />}
        <text
          x={room.labelAt[0]}
          y={room.labelAt[1]}
          textAnchor="middle"
          dominantBaseline="central"
          className={`font-display font-extrabold ${room.kind === 'seating' ? 'fill-ink/30' : 'fill-ink/45'}`}
          fontSize={room.kind === 'seating' ? 40 : 28}
        >
          {room.name}
        </text>
      </g>
    ))}
    {plan.stools?.map(([cx, cy], index) => (
      <circle key={index} cx={cx} cy={cy} r={17} className="fill-surface stroke-ink/35" strokeWidth={4} aria-hidden="true" />
    ))}
    {plan.tables.map((table) => {
      const state = stateOf(table);
      return <TableMark key={table.id} table={table} state={state} label={labelOf(table, state)} onPick={() => onPick(table)} />;
    })}
  </svg>
);
