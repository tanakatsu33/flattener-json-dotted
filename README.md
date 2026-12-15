# flattener-json-dotted

[![Bounty](https://make.fun/badge/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce.svg)](https://make.fun/bounty/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce)
[![Rank](https://make.fun/badge/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce/tanakatsu33/flattener-json-dotted/rank.svg)](https://make.fun/bounty/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce)
[![Reward](https://make.fun/badge/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce/tanakatsu33/flattener-json-dotted/reward.svg)](https://make.fun/bounty/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce)

This is an entry for the make.fun speed bounty
[Fastest Nested JSON Flattener to Dotted CSV](https://make.fun/bounty/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce).

It reads a JSON array of objects and writes it out as one CSV table. Each object becomes a row, nested
objects are flattened into dotted column names (`user.name`, `a.b.c`), and the columns are sorted with
JavaScript's default string order (UTF-16 code units).

## Running it

You need Node.js 22. The program uses only the standard library and has nothing to install.

```sh
mkdir -p /input /output
cp some-test.in /input/test.in      # /input must hold exactly one <id>.in file
node main.ts                        # writes /output/test.out
```

If `MAKEFUN_INPUT_DIR` and `MAKEFUN_OUTPUT_DIR` are set (as make.fun's `grade-local` process driver sets them),
the program uses those directories instead of `/input` and `/output`.

## Files

- `main.ts` is the entry point. Its one line is `import './main.mjs';`, which is the layout the bounty rules
  describe. Keeping the code in a `.mjs` file means Node's TypeScript stripper only has to process one
  line.
- `main.mjs` holds the program itself.

## How it works

The common path avoids `JSON.parse` and re-serialization. A hand-rolled scanner makes a single pass over
the input text:

- **Bytes in, bytes out.** The file is read as `latin1`, so every char is one UTF-8 byte. Every JSON
  structural char is ASCII, and no byte inside a multi-byte UTF-8 sequence is, so the scanner can work
  on the raw bytes directly. Cells are byte slices, and the output is written back as `latin1`, byte for
  byte. Only `\uXXXX` escapes (which are turned into UTF-8, with surrogate pairs combined) and the column
  sort (which compares decoded UTF-16 text) need to know about UTF-8.
- **Native hops instead of char loops.** Cached "next occurrence" positions for `"` `\` `,` `[` `]`, space,
  LF, tab and CR are refreshed with `indexOf` only once the scan has passed them. Strings, string
  escapes and arrays are crossed in a few native calls rather than char by char. Indented input repeats
  the same whitespace run at each depth, so the scanner remembers that run per depth and skips it with
  a single `startsWith`.
- **Values are copied, not rebuilt.** Number tokens, `true` and `false` are copied verbatim. A string is
  decoded only when it contains a backslash. An array cell is the array's raw span with the whitespace
  between tokens removed. Whitespace inside strings is kept, and a JSON string can only hold a raw space,
  never a raw tab, LF or CR.
- **Lean bookkeeping.** Columns are gathered in a trie of keys made of `Map`s, so names like `__proto__`
  or `constructor` are just data. A dotted name is built only when its trie entry is first created.
  Paths that join to the same name, such as a nested `a`→`b` and a literal `"a.b"` key, share one column.
  Each cell is stored as a 4-int record (column, start, end, kind) in a typed array, and no value
  strings are built during the scan.
- **Exceptional keys.** Duplicate object keys, same-row dotted-path collisions and unpaired surrogates
  use a `JSON.parse`-based fallback, preserving JavaScript's key identity, overwrite and enumeration
  semantics. An unpaired surrogate becomes U+FFFD only when the final CSV is encoded as UTF-8.
- **Output.** The columns are sorted once. Each row's cells are put in column order by insertion sort
  for up to 32 cells, or native numeric sort for wider rows,
  and the gaps between them are filled with runs of commas. A field is quoted exactly when it contains
  a comma, a double quote, an LF or a CR, and its inner quotes are doubled. Each cell's text is produced
  just before it is written, and the output goes to the file in 64 KiB chunks, so very little survives
  a young-generation GC.
- **Runtime flags.** The run is short, so the program turns off TurboFan with
  `v8.setFlagsFromString('--no-opt')`. Background optimizing compiles cost more CPU than they save
  on the practice input. GC threading flags stay at their defaults: setting `--single-threaded-gc`
  after startup can crash Node 22 during concurrent marking on valid near-limit inputs.

## Correctness checks

The output matched the five public examples byte for byte. It also matched a separate `JSON.parse`-based
reference implementation on several hundred randomly generated inputs. Those inputs used compact,
indented, CRLF and irregular whitespace, random escapes including surrogate pairs, keys holding dots,
commas, quotes and control chars, and arrays nested inside arrays and objects. A subsequent adversarial audit passed 1,043 byte comparisons on Node 22.18.0, including
1,000 seeded fuzz cases, the five public examples, wide rows, lone surrogates, duplicate/colliding
keys, post-flush fallbacks and a 3.8 MiB input.

## License

MIT. See [LICENSE](LICENSE).
