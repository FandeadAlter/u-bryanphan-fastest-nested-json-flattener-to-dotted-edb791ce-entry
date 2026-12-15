# Concepts and benchmarks

## Contract (from kit RULES.txt)

- Entry is `main.ts` at repo root, run as `node main.ts` on Node 22; a
  one-line `main.ts` importing `main.mjs` keeps type-stripping cost minimal.
- Reads the only file in `/input` (`<id>.in`), writes `/output/<id>.out`.
  Input ≤ 4 MiB, top-level array of row objects, nesting ≤ 32, keys never
  empty or duplicated within an object, no row gives two values for one
  column name. Numbers are already in `JSON.stringify` form; arrays'
  text (minus inter-token whitespace) is their `JSON.stringify` form.
- Columns: dotted paths, unique, sorted by JS default string order
  (UTF-16 code units). Dotted keys and nested paths name the same column.
  Empty objects name no column; null names its column, cell empty.
- CSV: LF line ends including after the last line, header always written
  (`[]` → one LF), quoting exactly when a field holds `,`, `"`, LF or CR,
  inner quotes doubled. Byte-for-byte comparison. Least CPU wins.

## Twelve strategies considered

Scored 1–5 for expected speed / correctness risk (5 = fastest / safest).

| # | Strategy | Speed | Safety | Verdict |
|---|----------|-------|--------|---------|
| 1 | Reference-style: `JSON.parse`, recursive walk into a `Map` per row, `JSON.stringify` arrays, regex quoting, `sorted.map(get)` emit | 2 | 5 | Baseline only |
| 2 | Single walk, columns interned in null-prototype object, rows as flat `[index, cell]` pairs, permutation to sorted order, dense array-join emit | 4 | 5 | Engine A core |
| 3 | Two-pass schema-first: collect columns, sort, second walk fills row arrays directly, chunked streaming writes | 4 | 5 | Engine B; wins on long/quoting-heavy text |
| 4 | Streaming JSON tokenizer over decoded text, never `JSON.parse`, copy arrays as raw text minus whitespace | 2 | 2 | Rejected: kit timings put scanners ~70% behind parse-based; escape decoding is error-prone |
| 5 | Byte-level scanner over the file buffer | 2 | 1 | Rejected: same, plus UTF-8/UTF-16 sort-order traps |
| 6 | Sparse emit: insertion-sort a row's few pairs by sorted position, join with cached comma runs | 5 | 4 | Adopted in A when cells < columns/4; big win on wide/practice |
| 7 | `Map` instead of null-prototype object for column interning | 3 | 5 | Measured slower overall (deep nesting much worse) |
| 8 | `Object.keys` loops instead of `for-in` | 3 | 5 | Measured slower (array allocation per object) |
| 9 | Explicit-stack iterative walk | 2 | 4 | Rejected: kit timings and intuition both against it |
| 10 | Whole-output rope (`out += line`) + one `writeFileSync` | 3 | 5 | Flattening cost at write cancels the gain; lines-array join and 16–64 KiB chunked writes measured better |
| 11 | Shape/template caching keyed by row key sets | 3 | 2 | Rejected: key order is randomized per row, cache hit rate and signature cost both poor |
| 12 | Sample-based engine selection: sample ≤48 rows, pick B when few columns/cells but many bytes per row, else A | 5 | 4 | Adopted; correctness independent of the choice, both engines fuzz-verified |
| 13 | Micro: prefix-dot path building, regex quote test + `replaceAll`, `'' + number`, empty-array shortcut, in-place column sort, cached comma runs, `package.json` `type: module` | 4 | 5 | Adopted where measured positive |

Best two developed and benchmarked head-to-head: **A** (strategy 2+6) and
**B** (strategy 3), combined via strategy 12.

## Benchmarks

Generated workloads mimicking the ten hidden-test shapes described in the
rules (log, wide sparse, arrays, deep nesting, numbers, quoting-heavy
text, API users, mixed shapes, long values) plus the kit's public
practice case (812,271 B in, 1,465,386 B out, ~912 columns). Fresh
process per run, interleaved round-robin, median of 15, local Node 24
(grader is Node 22; relative order is what matters). Times include
~83 ms of Node startup per run on this machine.

| Workload | Input | Reference-style | A only | B only | Final (selector) |
|----------|-------|----------------:|-------:|-------:|-----------------:|
| arrays | 194 KB | 98.6 | 98.5 | 95.6 | 97.5 |
| deep | 305 KB | 121.8 | 114.8 | 111.4 | 119.1 |
| log | 885 KB | 128.3 | 116.0 | 113.6 | 118.0 |
| long | 1,057 KB | 118.0 | 119.4 | 106.9 | 107.9 |
| mixed | 195 KB | 110.6 | 98.3 | 100.1 | 97.7 |
| numbers | 428 KB | 115.2 | 108.9 | 108.4 | 107.3 |
| text | 759 KB | 121.7 | 113.1 | 111.1 | 113.0 |
| users | 357 KB | 114.2 | 107.1 | 113.4 | 111.8 |
| wide | 193 KB | 127.8 | 104.4 | 112.5 | 109.6 |
| practice (kit) | 812 KB | 218.9 | 157.4 | 170.3 | 155.7 |
| **Total median** | | **1275.1** | **1138.1** | **1143.3** | **1137.7** |

Net of the ~83 ms/run startup control (830 ms over 10 runs): reference
≈445 ms vs final ≈308 ms of CPU — **≈1.45× faster** (≈31% less CPU).
On the practice case alone, net ≈136 ms vs ≈73 ms — ≈1.87×.
In-process (JIT-warm, parse+build only) the adaptive engine summed
114 ms vs 194 ms reference-style across the same sets.

Selector behavior: B chosen for long/text/arrays shapes (few columns,
few cells per row, >250 bytes/row), A elsewhere; the selector total
matches A-only overall while capturing B's ~11% win on long values.

## Correctness checks

- All 5 kit examples byte-exact (`cmp`): brief sample, edges, empty
  array, no-columns, and the 1.46 MB practice output.
- `/input/<id>.in` → `/output/<id>.out` verified end-to-end via
  `node main.ts`.
- 300 randomized fuzz cases (nested objects/arrays, dotted/comma/quote/
  newline/CR/tab keys, `__proto__`/`constructor`/`toString`, emoji and
  U+E000 keys, exponent numbers, nulls, empty objects/arrays) diffed
  byte-for-byte against an independent reference implementation, with
  engine A forced, engine B forced, and the selector — all identical.
- Hand-written edge case: `__proto__` as leaf and as nested object,
  dotted key vs nested path sharing a column across rows, surrogate-pair
  escapes, control characters, arrays containing objects — identical.

## Revision (2026-12-15, post kit-check)

Kit check flagged `thinking_revised` (entrypoint arrived in one write).
Genuine revision pass, re-verified before/after:

- `main.ts`: header comment explaining why the entrypoint delegates to
  `main.mjs` (type-stripping touches one line; logic loads as plain ESM).
- `main.mjs`: engine-selector sample scan now stops early once a
  threshold is crossed (`cols >= 50` or `cells >= 12 * sampleN`).
  Both counters only grow, so the A/B decision is unchanged; the old
  scan kept walking all ≤48 sample rows even when B was already ruled
  out. Threshold rationale documented at the selector.
- Verification: sample input (dotted/nested column merge, quoting,
  null, array cells) byte-identical before/after; original-vs-revised
  (`git show HEAD:` copies) byte-identical on empty, no-columns,
  `__proto__`/quote/newline edge, long-text engine-B, dense-cells, and
  wide cases.
- Benchmark (generated wide-first-rows shape: 48 rows × 4,000 columns,
  2.39 MB in, 0.93 MB out; fresh process, interleaved orig/new,
  median of 15, local Node 24): original 298.4 ms → revised 263.6 ms
  median (~35 ms, ~12% on this shape; the skipped duplicate sample
  walk). Output sha256 unchanged. Shapes that never trip the early
  exit (engine-B long text, ordinary rows) are unaffected apart from
  one boolean check per sampled cell.
