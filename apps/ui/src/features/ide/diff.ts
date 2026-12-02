/**
 * A tiny unified diff for the IDE review pane.
 *
 * The daemon sends both sides as text (`FsDiff`), so the client only needs line
 * alignment. Lines both sides share at the start and end are matched first,
 * then the middle is aligned with Myers' algorithm, whose cost grows with the
 * number of edits rather than the file's size. An unchanged file is therefore
 * all context however long it is. Only past an edit budget does the middle
 * degrade to "all before removed, all after added", so a huge rewrite cannot
 * freeze the pane.
 */
export type DiffLineKind = "context" | "added" | "removed";

export type DiffLine = {
  kind: DiffLineKind;
  text: string;
  /** One-based line number on the old side, when present. */
  oldLine: number | null;
  /** One-based line number on the new side, when present. */
  newLine: number | null;
};

export type DiffStats = {
  added: number;
  removed: number;
};

/** The most added plus removed lines the aligner looks for in the middle. */
const MAX_EDITS = 2_000;
/** Line comparisons the aligner may spend, about (old + new lines) × edits. */
const MAX_WORK = 50_000_000;

const KEEP = 0;
const REMOVE = 1;
const ADD = 2;
type Op = typeof KEEP | typeof REMOVE | typeof ADD;

export function computeDiff(before: string, after: string): DiffLine[] {
  const left = before.length === 0 ? [] : before.split("\n");
  const right = after.length === 0 ? [] : after.split("\n");
  // A trailing newline produces a final empty element; it is not a real line.
  if (left.at(-1) === "") left.pop();
  if (right.at(-1) === "") right.pop();

  // Shared lines at either end are context whatever happens in between.
  let head = 0;
  while (head < left.length && head < right.length && left[head] === right[head]) head += 1;
  let leftEnd = left.length;
  let rightEnd = right.length;
  while (leftEnd > head && rightEnd > head && left[leftEnd - 1] === right[rightEnd - 1]) {
    leftEnd -= 1;
    rightEnd -= 1;
  }

  const lines: DiffLine[] = [];
  let i = 0;
  let j = 0;
  const emit = (op: Op) => {
    if (op === KEEP) {
      lines.push({ kind: "context", text: left[i] ?? "", oldLine: i + 1, newLine: j + 1 });
      i += 1;
      j += 1;
    } else if (op === REMOVE) {
      lines.push({ kind: "removed", text: left[i] ?? "", oldLine: i + 1, newLine: null });
      i += 1;
    } else {
      lines.push({ kind: "added", text: right[j] ?? "", oldLine: null, newLine: j + 1 });
      j += 1;
    }
  };

  for (let index = 0; index < head; index += 1) emit(KEEP);
  const middle = align(left.slice(head, leftEnd), right.slice(head, rightEnd));
  if (middle) {
    for (const op of middle) emit(op);
  } else {
    for (let index = head; index < leftEnd; index += 1) emit(REMOVE);
    for (let index = head; index < rightEnd; index += 1) emit(ADD);
  }
  for (let index = leftEnd; index < left.length; index += 1) emit(KEEP);
  return lines;
}

/**
 * The shortest edit script from `a` to `b` (Myers, 1986), or `null` when it
 * would take more edits than the budget allows. Within one change, removed
 * lines come before added ones.
 */
function align(a: string[], b: string[]): Op[] | null {
  const n = a.length;
  const m = b.length;
  if (n === 0 || m === 0) {
    return [...Array<Op>(n).fill(REMOVE), ...Array<Op>(m).fill(ADD)];
  }
  const max = Math.min(n + m, MAX_EDITS, Math.max(1, Math.floor(MAX_WORK / (n + m))));
  const offset = max + 1;
  // v[offset + k] is the furthest x reached on diagonal k = x - y.
  const v = new Int32Array(2 * max + 3);
  // trace[d] holds diagonals -d..d after round d, for walking the path back.
  const trace: Int32Array[] = [];
  for (let d = 0; d <= max; d += 1) {
    for (let k = -d; k <= d; k += 2) {
      let x =
        k === -d || (k !== d && (v[offset + k - 1] ?? 0) < (v[offset + k + 1] ?? 0))
          ? (v[offset + k + 1] ?? 0)
          : (v[offset + k - 1] ?? 0) + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x += 1;
        y += 1;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        trace.push(v.slice(offset - d, offset + d + 1));
        return backtrack(trace, n, m);
      }
    }
    trace.push(v.slice(offset - d, offset + d + 1));
  }
  return null;
}

function backtrack(trace: Int32Array[], n: number, m: number): Op[] {
  const ops: Op[] = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 1; d > 0; d -= 1) {
    const previous = trace[d - 1];
    const at = (k: number) => previous?.[k + d - 1] ?? 0;
    const k = x - y;
    const fromK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const fromX = at(fromK);
    const fromY = fromX - fromK;
    while (x > fromX && y > fromY) {
      ops.push(KEEP);
      x -= 1;
      y -= 1;
    }
    ops.push(fromK === k + 1 ? ADD : REMOVE);
    x = fromX;
    y = fromY;
  }
  while (x > 0 && y > 0) {
    ops.push(KEEP);
    x -= 1;
    y -= 1;
  }
  return ops.reverse();
}

export function diffStats(lines: DiffLine[]): DiffStats {
  let added = 0;
  let removed = 0;
  for (const line of lines) {
    if (line.kind === "added") added += 1;
    else if (line.kind === "removed") removed += 1;
  }
  return { added, removed };
}

/**
 * Collapses long runs of unchanged lines and labels each run the way a unified
 * diff does: `@@ -oldStart,oldCount +newStart,newCount @@ context`.
 *
 * `context` lines around a change are kept so a reviewer can see what the
 * change sits inside. Lines outside every hunk collapse into the gap between
 * two headers, which is what the reference documents show.
 */
export type DiffHunk = {
  kind: "hunk";
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  /** The nearest preceding context line, used as the trailing @@ label. */
  context: string | null;
};

export type DiffRow = DiffLine | DiffHunk;

/** The nearest non-blank context line before `start`, trimmed for the header. */
function hunkContext(lines: DiffLine[], start: number): string | null {
  for (let index = start - 1; index >= 0; index -= 1) {
    const line = lines[index];
    if (line?.kind !== "context") continue;
    const text = line.text.trim();
    if (text.length > 0) return text.length > 72 ? `${text.slice(0, 71)}…` : text;
  }
  return null;
}

export function collapseDiff(lines: DiffLine[], context = 3): DiffRow[] {
  const keep = new Set<number>();
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index]?.kind === "context") continue;
    for (let offset = index - context; offset <= index + context; offset += 1) {
      if (offset >= 0 && offset < lines.length) keep.add(offset);
    }
  }

  const runs: number[][] = [];
  let run: number[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (keep.has(index)) run.push(index);
    else if (run.length > 0) {
      runs.push(run);
      run = [];
    }
  }
  if (run.length > 0) runs.push(run);

  const rows: DiffRow[] = [];
  let lastOld = 0;
  let lastNew = 0;
  let cursor = 0;
  for (const indices of runs) {
    const firstIndex = indices[0] ?? 0;
    // Track the line numbers of the collapsed gap so the header starts where
    // the previous hunk stopped.
    for (let index = cursor; index < firstIndex; index += 1) {
      const line = lines[index];
      if (line?.oldLine != null) lastOld = line.oldLine;
      if (line?.newLine != null) lastNew = line.newLine;
    }
    const first = lines[firstIndex];
    let oldCount = 0;
    let newCount = 0;
    for (const index of indices) {
      const line = lines[index];
      if (line?.kind !== "added") oldCount += 1;
      if (line?.kind !== "removed") newCount += 1;
    }
    rows.push({
      kind: "hunk",
      oldStart: first?.oldLine ?? lastOld + 1,
      oldCount,
      newStart: first?.newLine ?? lastNew + 1,
      newCount,
      context: hunkContext(lines, firstIndex),
    });
    for (const index of indices) {
      const line = lines[index];
      if (!line) continue;
      rows.push(line);
      if (line.oldLine != null) lastOld = line.oldLine;
      if (line.newLine != null) lastNew = line.newLine;
    }
    cursor = (indices.at(-1) ?? 0) + 1;
  }
  return rows;
}
