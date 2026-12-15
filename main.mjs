// Fastest Nested JSON Flattener to Dotted CSV.
//
// Reads the only file in /input (<id>.in), writes /output/<id>.out.
// Two engines, chosen by a cheap sample of the first rows:
//  A (default): one walk interning columns in a null-prototype object,
//     rows kept as flat [columnIndex, escapedCell] pairs, then emitted
//     dense (array join) or sparse (insertion-sorted pairs + cached
//     comma runs) depending on row density.
//  B (few columns, few cells per row, large bytes per row — long or
//     quoting-heavy text): collect columns first, sort, then a second
//     walk fills each row array directly and streams it out in chunks,
//     so large escaped strings are not retained for the whole table.
// Both share: JSON.parse, for-in walks with prefix-dot path building,
// regex quote detection, JSON.stringify for arrays, JS default sort.
import { readdirSync, readFileSync, writeFileSync, openSync, writeSync, closeSync } from 'node:fs';

const argIn = process.argv[2];
let inPath, outPath;
if (argIn) {
  inPath = argIn;
  outPath = process.argv[3];
} else {
  const name = readdirSync('/input')[0];
  inPath = '/input/' + name;
  outPath = '/output/' + name.replace(/\.in$/, '.out');
}
const text = readFileSync(inPath, 'utf8');
const data = JSON.parse(text);

const NEED = /[,"\n\r]/;
const esc = (s) =>
  NEED.test(s) ? '"' + (s.indexOf('"') !== -1 ? s.replaceAll('"', '""') : s) + '"' : s;

// --- sample-based engine choice (correctness does not depend on it) ---
// Engine B only pays off when rows carry many bytes (>250/row, so the
// retained escaped strings of engine A get expensive) spread over few
// columns (<50 distinct in the sample) and few cells per row (<12):
// then streaming row-by-row beats holding the whole table. Wide or
// dense inputs stay on A, whose sparse emit handles them better.
// cols/cells only grow during the scan, so once either threshold is
// crossed B is impossible and the scan stops early instead of walking
// the remaining sample rows (matters when the first rows are huge).
let useB = false;
if (data.length > 0 && text.length / data.length > 250) {
  const sampleN = data.length < 48 ? data.length : 48;
  const cellLimit = 12 * sampleN;
  const seen = Object.create(null);
  let cols = 0;
  let cells = 0;
  let over = false;
  const scan = (o, prefix) => {
    for (const k in o) {
      if (over) return;
      const v = o[k];
      const path = prefix + k;
      if (v !== null && typeof v === 'object' && !Array.isArray(v)) scan(v, path + '.');
      else {
        cells++;
        if (seen[path] === undefined) {
          seen[path] = 1;
          cols++;
        }
        if (cols >= 50 || cells >= cellLimit) over = true;
      }
    }
  };
  for (let i = 0; i < sampleN && !over; i++) scan(data[i], '');
  useB = !over && cols < 50 && cells / sampleN < 12;
}

if (useB) {
  // Engine B: collect columns, sort, fill row arrays directly, stream out.
  const seen = Object.create(null);
  const colNames = [];
  const collect = (o, prefix) => {
    for (const k in o) {
      const v = o[k];
      const path = prefix + k;
      if (v !== null && typeof v === 'object' && !Array.isArray(v)) collect(v, path + '.');
      else if (seen[path] === undefined) {
        seen[path] = 1;
        colNames.push(path);
      }
    }
  };
  for (let r = 0; r < data.length; r++) collect(data[r], '');
  const sorted = colNames.sort();
  const n = sorted.length;
  const colIdx = Object.create(null);
  for (let i = 0; i < n; i++) colIdx[sorted[i]] = i;
  const fill = (o, prefix, arr) => {
    for (const k in o) {
      const v = o[k];
      const path = prefix + k;
      const t = typeof v;
      if (t === 'object') {
        if (v === null) arr[colIdx[path]] = '';
        else if (Array.isArray(v)) arr[colIdx[path]] = v.length === 0 ? '[]' : esc(JSON.stringify(v));
        else fill(v, path + '.', arr);
      } else if (t === 'string') arr[colIdx[path]] = esc(v);
      else if (t === 'number') arr[colIdx[path]] = '' + v;
      else arr[colIdx[path]] = v ? 'true' : 'false';
    }
  };
  const fd = openSync(outPath, 'w');
  let buf = sorted.map(esc).join(',') + '\n';
  for (let r = 0; r < data.length; r++) {
    const arr = new Array(n);
    fill(data[r], '', arr);
    buf += arr.join(',') + '\n';
    if (buf.length > 65536) {
      writeSync(fd, buf);
      buf = '';
    }
  }
  if (buf) writeSync(fd, buf);
  closeSync(fd);
} else {
  // Engine A: single walk, interned columns, flat pair rows, adaptive emit.
  const colIdx = Object.create(null);
  const colNames = [];
  const rows = [];
  let pairs = null;
  const add = (path, cell) => {
    let idx = colIdx[path];
    if (idx === undefined) {
      idx = colNames.length;
      colIdx[path] = idx;
      colNames.push(path);
    }
    pairs.push(idx, cell);
  };
  const walk = (o, prefix) => {
    for (const k in o) {
      const v = o[k];
      const path = prefix + k;
      const t = typeof v;
      if (t === 'object') {
        if (v === null) add(path, '');
        else if (Array.isArray(v)) add(path, v.length === 0 ? '[]' : esc(JSON.stringify(v)));
        else walk(v, path + '.');
      } else if (t === 'string') add(path, esc(v));
      else if (t === 'number') add(path, '' + v);
      else add(path, v ? 'true' : 'false');
    }
  };
  for (let r = 0; r < data.length; r++) {
    pairs = [];
    rows.push(pairs);
    walk(data[r], '');
  }
  const n = colNames.length;
  const sorted = colNames.sort();
  const pos = new Int32Array(n);
  for (let i = 0; i < n; i++) pos[colIdx[sorted[i]]] = i;
  const thresh = n / 4;
  const runs = [];
  const run = (k) => (runs[k] ??= ','.repeat(k));
  const lines = new Array(rows.length + 1);
  lines[0] = sorted.map(esc).join(',');
  for (let r = 0; r < rows.length; r++) {
    const p = rows[r];
    const m = p.length / 2;
    if (m < thresh) {
      // Sparse row: insertion-sort the few pairs by sorted position,
      // then join with cached comma runs for the empty stretches.
      if (m === 0) {
        lines[r + 1] = run(n > 0 ? n - 1 : 0);
        continue;
      }
      for (let i = 1; i < m; i++) {
        const idx = p[i * 2];
        const cell = p[i * 2 + 1];
        const pp = pos[idx];
        let j = i - 1;
        while (j >= 0 && pos[p[j * 2]] > pp) {
          p[(j + 1) * 2] = p[j * 2];
          p[(j + 1) * 2 + 1] = p[j * 2 + 1];
          j--;
        }
        p[(j + 1) * 2] = idx;
        p[(j + 1) * 2 + 1] = cell;
      }
      let s = '';
      let cur = 0;
      for (let i = 0; i < m; i++) {
        const pp = pos[p[i * 2]];
        s += run(i === 0 ? pp : pp - cur + 1) + p[i * 2 + 1];
        cur = pp + 1;
      }
      if (cur < n) s += run(n - cur);
      lines[r + 1] = s;
    } else {
      const arr = new Array(n);
      for (let i = 0; i < p.length; i += 2) arr[pos[p[i]]] = p[i + 1];
      lines[r + 1] = arr.join(',');
    }
  }
  writeFileSync(outPath, lines.join('\n') + '\n');
}
