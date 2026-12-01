import type { ForwardOrderView } from './forward-text.ts';
import type { IssueKey } from './issues.ts';

// The tree of lit squares: the first screen of /undo (UNDOTREE1, 2026-11-18; Whit: "the tree is best
// but its very gratifying to have all those square light up too"). One rectangle per Forward Order,
// squarified so none is a sliver, each holding one square per executive action it undoes. Every
// square in the tree is the same size, so a rectangle's squares are its count. Pure, so the tests
// pin the packing and the page draws divs from it.

export interface FieldBlock {
  /** The order's id, or 'unbundled' for pen items no order names yet. */
  id: string;
  /** 1-based position of the order in the list; 0 for the unbundled block. */
  n: number;
  title: string;
  /** The frame name on the rectangle; the title when the order carries none. */
  frame: string;
  /** Row ids, each a pen item still standing, each in exactly one block. */
  ids: string[];
  issues: IssueKey[];
}

/** Packs the pen items into blocks, one per order in order, each id once. Pen items no order
 *  names go into a last block so the tree and the hero number always agree. An order with no
 *  standing pen item draws no block. */
export function fieldBlocks(
  orders: (Pick<ForwardOrderView, 'id' | 'title' | 'ids' | 'issues'> & { frame?: string })[],
  penIds: readonly string[],
  unbundledTitle: string,
): FieldBlock[] {
  const pen = new Set(penIds);
  const taken = new Set<string>();
  const blocks: FieldBlock[] = [];
  orders.forEach((o, i) => {
    const ids = o.ids.filter((id) => pen.has(id) && !taken.has(id));
    for (const id of ids) taken.add(id);
    blocks.push({ id: o.id, n: i + 1, title: o.title, frame: o.frame ?? o.title, ids, issues: o.issues });
  });
  const rest = penIds.filter((id) => !taken.has(id));
  if (rest.length > 0) {
    blocks.push({ id: 'unbundled', n: 0, title: unbundledTitle, frame: unbundledTitle, ids: rest, issues: [] });
  }
  return blocks.filter((b) => b.ids.length > 0);
}

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Squarified treemap (Bruls, Huizing and van Wijk, 2000): rows are laid along the shorter side,
 *  each row kept while adding the next item lowers its worst aspect ratio. Items arrive largest
 *  first; the boxes come back in the same order and tile the whole area. */
export function squarify<T extends { v: number }>(items: readonly T[], x: number, y: number, w: number, h: number): (T & Box)[] {
  const total = items.reduce((s, it) => s + it.v, 0);
  if (total <= 0 || w <= 0 || h <= 0) return [];
  const scale = (w * h) / total;
  const list = items.map((it) => ({ it, a: it.v * scale }));
  const out: (T & Box)[] = [];
  const worst = (row: { a: number }[], side: number) => {
    const s = row.reduce((t, r) => t + r.a, 0);
    const mx = Math.max(...row.map((r) => r.a));
    const mn = Math.min(...row.map((r) => r.a));
    return Math.max((side * side * mx) / (s * s), (s * s) / (side * side * mn));
  };
  const lay = (row: { it: T; a: number }[]) => {
    const s = row.reduce((t, r) => t + r.a, 0);
    if (w >= h) {
      const cw = s / h;
      let cy = y;
      for (const r of row) {
        const rh = r.a / cw;
        out.push({ ...r.it, x, y: cy, w: cw, h: rh });
        cy += rh;
      }
      x += cw;
      w -= cw;
    } else {
      const ch = s / w;
      let cx = x;
      for (const r of row) {
        const rw = r.a / ch;
        out.push({ ...r.it, x: cx, y, w: rw, h: ch });
        cx += rw;
      }
      y += ch;
      h -= ch;
    }
  };
  let row: { it: T; a: number }[] = [];
  while (list.length) {
    const side = Math.min(w, h);
    const next = list[0];
    if (!row.length || worst([...row, next], side) <= worst(row, side)) {
      row.push(list.shift()!);
      continue;
    }
    lay(row);
    row = [];
  }
  if (row.length) lay(row);
  return out;
}


export interface TreeOptions {
  /** Square side in px the packing starts from; each band of tiles settles within minScale and
   *  maxScale of it, so the squares stay close to one size across the tree. */
  cell: number;
  /** Space between squares, scaled with the square. */
  gap: number;
  /** White gutter between rectangles. */
  gutter: number;
  /** Space inside a rectangle around its label and squares. */
  pad: number;
  /** Name size and line height, for the label estimate. */
  nameSize: number;
  nameLine: number;
  /** Count line size and height, under the name. */
  countSize: number;
  countLine: number;
  /** No rectangle narrower than this, so every name sits in whole words. */
  minW: number;
  /** How far a band's squares may shrink or grow from cell so the band fills the width exactly. */
  minScale: number;
  maxScale: number;
}

export const TREE_DESKTOP: TreeOptions = { cell: 34, gap: 4, gutter: 8, pad: 10, nameSize: 15, nameLine: 19, countSize: 13, countLine: 18, minW: 128, minScale: 0.88, maxScale: 1.15 };
export const TREE_PHONE: TreeOptions = { cell: 16, gap: 2, gutter: 6, pad: 6, nameSize: 13, nameLine: 16, countSize: 13, countLine: 16, minW: 92, minScale: 0.85, maxScale: 1.2 };

/** How many lines a name wraps to in a given width: greedy by word, at a conservative Inter width
 *  of 0.58em a character (the bold name runs about 0.55em). */
export function nameLines(name: string, width: number, size: number): number {
  const per = Math.max(1, Math.floor(width / (size * 0.58)));
  let lines = 1;
  let used = 0;
  for (const word of name.split(/\s+/)) {
    const len = word.length;
    if (used === 0) used = len;
    else if (used + 1 + len <= per) used += 1 + len;
    else {
      lines += 1;
      used = len;
    }
    while (used > per) {
      lines += 1;
      used -= per;
    }
  }
  return lines;
}

export interface TreeRect extends Box {
  id: string;
  n: number;
  frame: string;
  ids: string[];
  /** Columns and rows of squares inside the rectangle; squares fill column by column, so the
   *  first column always runs from under the name to the foot. */
  cols: number;
  rows: number;
  /** Height the name and count take at the top of the rectangle, the same across its band. */
  labelH: number;
  /** This tile's square side and the space between squares (one pair per band). */
  cell: number;
  gap: number;
}

export interface TreeLayout {
  width: number;
  height: number;
  /** The square side the packing started from; each rect carries the one it settled on. */
  cell: number;
  gap: number;
  rects: TreeRect[];
}

interface Tile {
  b: FieldBlock;
  n: number;
  /** The narrowest outer width at which the name takes two lines at most and the count one. */
  nameW: number;
}

interface Band {
  tiles: Tile[];
  widths: number[];
  rows: number;
  cell: number;
  gap: number;
  labelH: number;
  h: number;
  /** Area per action of each tile. */
  per: number[];
}

/** The longest count line a tile can carry, for its width estimate. */
const countText = (n: number) => `Signed, ${n} ${n === 1 ? 'action' : 'actions'}`;

/** One band of tiles side by side, all `rows` squares tall, filling the width exactly: the squares
 *  in the band take the one size, within minScale and maxScale of the base, at which the band's
 *  columns and chrome add up to the width. A tile whose name needs more room than its squares is
 *  widened to the name; that is the only place a tile is larger than its count. */
function bandAt(tiles: readonly Tile[], rows: number, width: number, o: TreeOptions): Band | null {
  if (tiles.some((t) => t.n < rows)) return null;
  const pitch0 = o.cell + o.gap;
  const chrome = o.gutter + 2 * o.pad;
  const sum = (p: number) => {
    const g = (o.gap * p) / pitch0;
    return tiles.reduce((s, t) => s + Math.max(Math.ceil(t.n / rows) * p - g + chrome, t.nameW), 0);
  };
  let lo = pitch0 * o.minScale;
  let hi = pitch0 * o.maxScale;
  if (sum(lo) > width || sum(hi) < width) return null;
  for (let i = 0; i < 32; i++) {
    const mid = (lo + hi) / 2;
    if (sum(mid) > width) hi = mid;
    else lo = mid;
  }
  const p = lo;
  const gap = (o.gap * p) / pitch0;
  const widths = tiles.map((t) => Math.max(Math.ceil(t.n / rows) * p - gap + chrome, t.nameW));
  widths[widths.length - 1] += width - widths.reduce((s, w) => s + w, 0);
  const lines = Math.max(...tiles.map((t, i) => nameLines(t.b.frame, widths[i] - chrome, o.nameSize)));
  const labelH = lines * o.nameLine + o.countLine + 4;
  const h = chrome + labelH + rows * p - gap;
  // No sliver: a tile wider or taller than four to one is refused.
  if (widths.some((w) => Math.max(w / h, h / w) > 4)) return null;
  return { tiles: [...tiles], widths, rows, cell: p - gap, gap, labelH, h, per: tiles.map((t, i) => (widths[i] * h) / t.n) };
}

/** A small seeded shuffle, so the packing is the same on every load and every test run. */
function shuffled<T>(list: readonly T[], seed: number): T[] {
  let a = seed >>> 0;
  const rand = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** The best split of one tile order into bands: every band a run of the order, each tile's area per
 *  action as close to one value as the names allow. Scored by the widest spread of area per action. */
function bestSplit(order: readonly Tile[], width: number, o: TreeOptions): { bands: Band[]; spread: number } | null {
  const N = order.length;
  const options: Band[][][] = Array.from({ length: N }, () => Array.from({ length: N + 1 }, () => []));
  let lo = Infinity;
  let hi = 0;
  for (let a = 0; a < N; a++) {
    for (let z = a + 1; z <= N; z++) {
      const run = order.slice(a, z);
      const most = Math.min(...run.map((t) => t.n));
      for (let rows = 1; rows <= most; rows++) {
        const b = bandAt(run, rows, width, o);
        if (!b) continue;
        options[a][z].push(b);
        for (const v of b.per) {
          lo = Math.min(lo, v);
          hi = Math.max(hi, v);
        }
      }
    }
  }
  if (!Number.isFinite(lo)) return null;
  // For a target area per action c, the split that keeps every tile closest to c; the best c wins.
  let best: { bands: Band[]; spread: number } | null = null;
  const steps = 80;
  for (let s = 0; s <= steps; s++) {
    const c = Math.exp(Math.log(lo) + ((Math.log(hi) - Math.log(lo)) * s) / steps);
    const f: ({ score: number; bands: Band[] } | null)[] = Array(N + 1).fill(null);
    f[0] = { score: 0, bands: [] };
    for (let z = 1; z <= N; z++) {
      for (let a = 0; a < z; a++) {
        const prev = f[a];
        if (!prev) continue;
        for (const b of options[a][z]) {
          const score = Math.max(prev.score, ...b.per.map((v) => Math.abs(Math.log(v / c))));
          if (!f[z] || score < f[z]!.score) f[z] = { score, bands: [...prev.bands, b] };
        }
      }
    }
    const done = f[N];
    if (!done) continue;
    const per = done.bands.flatMap((b) => b.per);
    const spread = Math.max(...per) / Math.min(...per);
    if (!best || spread < best.spread - 1e-9) best = { bands: done.bands, spread };
  }
  return best;
}

/** Lays the blocks out as a strip treemap (Bederson, Shneiderman and Wattenberg, 2002) of the given
 *  width: bands of tiles, each band one height and filling the width, each tile's area in proportion
 *  to its count except where its name needs the room (UNDOAREA1, 2026-11-30; the squarified packing
 *  before it drew the smallest orders about 3.7 times too large and left an empty band at every
 *  tile's foot). Inside a tile the squares fill column by column from under the name to the foot.
 *  The orders are tried largest first, then in a few seeded orders; the most even split wins, and
 *  the bands and the tiles in each are drawn largest first. */
export function treeLayout(blocks: readonly FieldBlock[], width: number, o: TreeOptions): TreeLayout {
  const chrome = o.gutter + 2 * o.pad;
  const tiles: Tile[] = blocks
    .map((b, i) => ({ b, i, n: b.ids.length }))
    .sort((p, q) => q.n - p.n || p.i - q.i)
    .map(({ b, n }) => {
      let w = o.minW;
      const countW = countText(n).length * o.countSize * 0.56;
      while (w < width && (nameLines(b.frame, w - chrome, o.nameSize) > 2 || countW > w - chrome)) w += 2;
      return { b, n, nameW: Math.min(w, width) };
    });
  let best = bestSplit(tiles, width, o);
  // The largest-first order keeps its place unless a seeded order is clearly more even.
  for (let seed = 1; seed <= 40; seed++) {
    const got = bestSplit(shuffled(tiles, seed), width, o);
    if (got && (!best || got.spread < best.spread * 0.92)) best = got;
  }
  if (!best) {
    // Nothing fits the scale range: one tile per band at the base size, so every square still draws.
    const pitch = o.cell + o.gap;
    let y = 0;
    const rects: TreeRect[] = tiles.map((t) => {
      const cols = Math.max(1, Math.floor((width - chrome + o.gap) / pitch));
      const rows = Math.ceil(t.n / cols);
      const labelH = nameLines(t.b.frame, width - chrome, o.nameSize) * o.nameLine + o.countLine + 4;
      const h = chrome + labelH + rows * pitch - o.gap;
      const r = { id: t.b.id, n: t.b.n, frame: t.b.frame, ids: t.b.ids, x: 0, y, w: width, h, cols, rows, labelH, cell: o.cell, gap: o.gap };
      y += h;
      return r;
    });
    return { width, height: y, cell: o.cell, gap: o.gap, rects };
  }
  const bands = best.bands
    .map((b) => {
      const order = b.tiles.map((t, i) => i).sort((p, q) => b.tiles[q].n - b.tiles[p].n || p - q);
      return { ...b, tiles: order.map((i) => b.tiles[i]), widths: order.map((i) => b.widths[i]) };
    })
    .sort((p, q) => q.tiles[0].n - p.tiles[0].n);
  const rects: TreeRect[] = [];
  let y = 0;
  for (const b of bands) {
    let x = 0;
    b.tiles.forEach((t, i) => {
      const w = i === b.tiles.length - 1 ? width - x : b.widths[i];
      rects.push({ id: t.b.id, n: t.b.n, frame: t.b.frame, ids: t.b.ids, x, y, w, h: b.h, cols: Math.ceil(t.n / b.rows), rows: b.rows, labelH: b.labelH, cell: b.cell, gap: b.gap });
      x += w;
    });
    y += b.h;
  }
  return { width, height: y, cell: o.cell, gap: o.gap, rects };
}

/** Where square k of a rectangle sits, relative to the rectangle's top left: column by column, so
 *  the first column reaches the foot and only the last column can stop short. */
export function cellAt(r: TreeRect, k: number, o: Pick<TreeOptions, 'pad' | 'gutter'>): { x: number; y: number } {
  const pitch = r.cell + r.gap;
  return { x: o.gutter / 2 + o.pad + Math.floor(k / r.rows) * pitch, y: o.gutter / 2 + o.pad + r.labelH + (k % r.rows) * pitch };
}
