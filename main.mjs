// Fastest nested JSON flattener to dotted CSV.
//
// A single-pass hand-rolled scanner over the input text (no JSON.parse).
// The scan walks the input once: it gathers the columns in a trie of keys and
// remembers every cell as a compact (column, start, end, kind) record in a
// typed array, without building any value strings. Then the columns are
// sorted once and the rows are written from those records: numbers, true,
// false and plain strings are copied verbatim, a string is decoded only when
// it holds a backslash escape, and an array is its raw span with the
// whitespace between its tokens removed. Each cell's text is made just before
// it is written out, so almost nothing survives a young-generation GC.
import { setFlagsFromString } from 'node:v8';
import { readFileSync, readdirSync, openSync, writeSync, closeSync, writeFileSync } from 'node:fs';

// The run is short: optimizing compiles on background threads cost more CPU
// than they save, and baseline code is plenty for these loops.
setFlagsFromString('--no-opt');
// Do not change GC threading flags after startup: Node 22 can abort when
// concurrent marking has already started (reproducible on ~4 MiB inputs).

const inDir = process.env.MAKEFUN_INPUT_DIR || '/input';
const outDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';

let inName = '';
for (const f of readdirSync(inDir)) {
  if (f.endsWith('.in')) { inName = f; break; }
}

// The input is read as latin1: one char per byte, so the scanner works on the
// raw UTF-8 bytes (every JSON structural char is ASCII and no byte of a
// multi-byte sequence is), cells are byte slices, and the output is written
// back as latin1, byte for byte. Only escapes and the column sort need to
// know about UTF-8.
const s = readFileSync(inDir + '/' + inName, 'latin1');
const n = s.length;

let p = 0; // scan position
let needsReference = false;

// Rare cases need JavaScript's original UTF-16 key identity or object-key
// overwrite/enumeration semantics. Keep them off the byte-oriented fast path.
function writeReference() {
  const columns = new Set();
  const rows = JSON.parse(Buffer.from(s, 'latin1').toString('utf8')).map(row => {
    const flat = new Map();
    function visit(obj, prefix) {
      for (const key of Object.keys(obj)) {
        const value = obj[key];
        const name = prefix === null ? key : prefix + '.' + key;
        if (value !== null && typeof value === 'object' && !Array.isArray(value)) visit(value, name);
        else {
          columns.add(name);
          flat.set(name, value === null ? '' : typeof value === 'string' ? value : JSON.stringify(value));
        }
      }
    }
    visit(row, null);
    return flat;
  });
  const cols = [...columns].sort();
  const quote = v => /[",\n\r]/.test(v) ? '"' + v.replaceAll('"', '""') + '"' : v;
  const lines = [cols.map(quote).join(',')];
  for (const row of rows) lines.push(cols.map(c => quote(row.get(c) ?? '')).join(','));
  writeFileSync(outDir + '/' + inName.slice(0, -3) + '.out', lines.join('\n') + '\n');
  process.exit(0);
}

// Cached "next occurrence" positions. Each holds the first occurrence of its
// char at or after some earlier position, so whenever it is >= the current
// position it is exactly the next occurrence; it is recomputed with a native
// indexOf only once the scan has passed it (n when none is left).
let nBS = -1;    // '\\'
let nComma = -1; // ','
let nOpen = -1;  // '['
let nClose = -1; // ']'
let nQuote = -1; // '"'
let nSpace = -1; // ' '
let nLF = -1;    // '\n'
let nTab = -1;   // '\t'
let nCR = -1;    // '\r'

// Cell kinds (the writer turns a cell's span into its CSV field).
const K_RAW = 0;   // copy verbatim: number, true, false, string needing no quotes
const K_QUOTE = 1; // wrap in quotes: string holding a comma (and no quote)
const K_ESC = 2;   // string with escapes: decode, then quote if needed
const K_ESC_Q = 4; // string with escapes and a raw comma: decode and quote
const K_ARR = 3;   // array (low bits 3), with the flags below
const A_STR = 4;   // holds a string: quote it, doubling its quotes
const A_COMMA = 8; // holds a comma: quote it
const A_WS = 16;   // holds whitespace: strip what is between tokens
const A_SPACE = 32; // a string inside holds a space: strip around strings only

// Cell records: 4 ints each (column id, start, end, kind).
let cells = new Int32Array(Math.max(1024, (n >> 3) * 4));
let nCells = 0;
let rowEnds = new Int32Array(1024);
let nRows = 0;

function addCell(col, a, b, kind) {
  if (nCells + 4 > cells.length) {
    const bigger = new Int32Array(cells.length * 2);
    bigger.set(cells);
    cells = bigger;
  }
  cells[nCells] = col;
  cells[nCells + 1] = a;
  cells[nCells + 2] = b;
  cells[nCells + 3] = kind;
  nCells += 4;
}

// Column bookkeeping: a trie per object level keyed by the key text, so the hot
// path never builds dotted names. Entries that join to the same dotted name
// (a.b vs "a.b") share one column id via nameToId. Maps throughout, so keys
// like __proto__ or constructor are plain data.
const nameToId = new Map();
const names = [];
const rootTrie = new Map();

function colIdOf(e) {
  let id = e.c;
  if (id < 0) {
    id = nameToId.get(e.n);
    if (id === undefined) {
      id = names.length;
      names.push(e.n);
      nameToId.set(e.n, id);
    }
    e.c = id;
  }
  return id;
}

// Simple escapes: decoded text, indexed by the char code after the backslash.
const ESC = [];
ESC[34] = '"'; ESC[92] = '\\'; ESC[47] = '/'; ESC[98] = '\b';
ESC[102] = '\f'; ESC[110] = '\n'; ESC[114] = '\r'; ESC[116] = '\t';

// Hex digit values by char code (either case), and one-char strings for the
// ASCII code points an escape can produce.
const HEX = new Int32Array(128);
for (let c = 48; c <= 57; c++) HEX[c] = c - 48;
for (let c = 0; c < 6; c++) HEX[65 + c] = HEX[97 + c] = 10 + c;
const ASCII = [];
for (let c = 0; c < 128; c++) ASCII[c] = String.fromCharCode(c);

function hex4(i) {
  return (HEX[s.charCodeAt(i)] << 12) | (HEX[s.charCodeAt(i + 1)] << 8) |
    (HEX[s.charCodeAt(i + 2)] << 4) | HEX[s.charCodeAt(i + 3)];
}

// Decode the string text s[start, end) (end is the closing quote) into UTF-8
// bytes held as latin1 chars. Sets decQuote when an escape decodes to a
// comma, quote, LF or CR (raw commas are found during the scan). Hops from
// escape to escape with indexOf, copying the text between them as slices.
let decQuote = false;
function decodeAt(start, end) {
  let out = '';
  let seg = start;
  let qf = false;
  let i = s.indexOf('\\', start);
  while (i >= 0 && i < end) {
    if (i > seg) out += s.slice(seg, i);
    const e = s.charCodeAt(i + 1);
    if (e === 117) {
      const code = hex4(i + 2);
      i += 6;
      if (code < 0x80) {
        if (code === 44 || code === 34 || code === 10 || code === 13) qf = true;
        out += ASCII[code];
      } else if (code < 0x800) {
        out += String.fromCharCode(0xc0 | (code >> 6), 0x80 | (code & 63));
      } else if (code < 0xd800 || code > 0xdfff) {
        out += String.fromCharCode(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
      } else if (code <= 0xdbff && i + 6 <= end && s.charCodeAt(i) === 92 &&
                 s.charCodeAt(i + 1) === 117 && hex4(i + 2) >= 0xdc00 && hex4(i + 2) <= 0xdfff) {
        const cp = 0x10000 + ((code - 0xd800) << 10) + (hex4(i + 2) - 0xdc00);
        i += 6;
        out += String.fromCharCode(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
      } else {
        // Node replaces unpaired surrogates with U+FFFD on UTF-8 output.
        // Keys must retain their distinct UTF-16 identities until sorting.
        needsReference = true;
        out += '\xef\xbf\xbd';
      }
    } else {
      if (e === 110 || e === 114 || e === 34) qf = true;
      out += ESC[e];
      i += 2;
    }
    seg = i;
    i = s.charCodeAt(i) === 92 ? i : s.indexOf('\\', i);
  }
  decQuote = qf;
  return end > seg ? out + s.slice(seg, end) : out;
}

// Position of the quote closing a string whose first quote candidate is q
// (skips quotes escaped by an odd run of backslashes).
function realQuote(q) {
  while (s.charCodeAt(q - 1) === 92) {
    let k = q - 2;
    while (s.charCodeAt(k) === 92) k--;
    if (((q - 1 - k) & 1) === 0) break;
    q = s.indexOf('"', q + 1);
  }
  return q;
}

// Find the end of the string starting at p (just after its opening quote);
// sets strEsc when it holds an escape. Returns the closing quote's position.
let strEsc = false;
function stringEnd() {
  const start = p;
  let q = s.indexOf('"', start);
  if (nBS < start) {
    nBS = s.indexOf('\\', start);
    if (nBS < 0) nBS = n;
  }
  if (nBS > q) {
    strEsc = false;
  } else {
    strEsc = true;
    q = realQuote(q);
  }
  p = q + 1;
  return q;
}

const WS_ALL = /[\t\n\r ]+/g;

// Scan the array at p (at '['); returns its kind flags and leaves p after it.
// Hops between brackets and quotes with indexOf. JSON strings cannot hold a
// raw tab, LF or CR, so the only whitespace inside a string is a space.
function scanArray() {
  const start = p;
  let i = start + 1;
  let depth = 1;
  let kind = K_ARR;
  let g = i; // start of the current stretch outside strings
  for (;;) {
    if (nQuote < i) { nQuote = s.indexOf('"', i); if (nQuote < 0) nQuote = n; }
    if (nClose < i) { nClose = s.indexOf(']', i); if (nClose < 0) nClose = n; }
    if (nOpen < i) { nOpen = s.indexOf('[', i); if (nOpen < 0) nOpen = n; }
    const c = nClose;
    if (nQuote < c && nQuote < nOpen) {
      const a = nQuote;
      const b = realQuote(s.indexOf('"', a + 1));
      if (nSpace < g) { nSpace = s.indexOf(' ', g); if (nSpace < 0) nSpace = n; }
      if (nSpace < a) {
        kind |= A_WS; // a space between tokens
        nSpace = s.indexOf(' ', a);
        if (nSpace < 0) nSpace = n;
      }
      if (nSpace < b) kind |= A_SPACE;
      kind |= A_STR;
      i = g = b + 1;
    } else if (nOpen < c) {
      depth++;
      i = nOpen + 1;
    } else {
      i = c + 1;
      if (--depth === 0) break;
    }
  }
  p = i;
  // Whitespace between tokens: a space outside the strings, or any tab, LF
  // or CR (a JSON string cannot hold those raw).
  if (nSpace < g) { nSpace = s.indexOf(' ', g); if (nSpace < 0) nSpace = n; }
  if (nSpace < i) kind |= A_WS;
  if (nLF < start) { nLF = s.indexOf('\n', start); if (nLF < 0) nLF = n; }
  if (nTab < start) { nTab = s.indexOf('\t', start); if (nTab < 0) nTab = n; }
  if (nCR < start) { nCR = s.indexOf('\r', start); if (nCR < 0) nCR = n; }
  if (nLF < i || nTab < i || nCR < i) kind |= A_WS;
  if (nComma < start) { nComma = s.indexOf(',', start); if (nComma < 0) nComma = n; }
  if (nComma < i) kind |= A_COMMA;
  return kind;
}

// The text of the array s[a, b) less the whitespace outside its strings.
function stripArray(a, b) {
  let out = '';
  let seg = a;
  let i = a;
  while (i < b) {
    const c = s.charCodeAt(i);
    if (c === 34) {
      i = realQuote(s.indexOf('"', i + 1)) + 1;
    } else if (c <= 32) {
      if (i > seg) out += s.slice(seg, i);
      do i++; while (s.charCodeAt(i) <= 32);
      seg = i;
    } else i++;
  }
  return seg < b ? out + s.slice(seg, b) : out;
}

// Whitespace runs between tokens, remembered per nesting depth: indented input
// repeats the same run (a line end plus the indentation) at each depth, so a
// native startsWith usually skips it in one step. wsKey holds the run before a
// key (after '{' or ','), wsEnd the run before a closing brace or bracket.
const wsKey = [];
const wsEnd = [];

// Skip the whitespace at p (s[p] is whitespace); returns the next char code.
function skipWs(slots, d) {
  const w = slots[d];
  if (w !== undefined && s.startsWith(w, p)) {
    const q = p + w.length;
    const c = s.charCodeAt(q);
    if (c > 32) { p = q; return c; }
  }
  const st = p;
  let c;
  do c = s.charCodeAt(++p); while (c <= 32);
  slots[d] = s.slice(st, p);
  return c;
}

// Parse an object's fields at depth d; p is just after '{'.
function parseObject(trie, prefix, d) {
  let c = s.charCodeAt(p);
  if (c <= 32) c = skipWs(wsKey, d);
  if (c === 125) { p++; return; }
  for (;;) {
    const ks = ++p; // just after the key's opening quote
    const ke = stringEnd();
    // Keys are decoded only when they hold an escape.
    const key = strEsc ? decodeAt(ks, ke) : s.slice(ks, ke);
    while (s.charCodeAt(p) !== 58) p++;
    c = s.charCodeAt(++p);
    if (c <= 32) {
      do c = s.charCodeAt(++p); while (c <= 32);
    }
    let e = trie.get(key);
    if (e === undefined) {
      e = { c: -1, t: null, n: prefix === null ? key : prefix + '.' + key, r: nRows };
      trie.set(key, e);
    } else {
      if (e.r === nRows) needsReference = true; // duplicate object key
      e.r = nRows;
    }
    if (c === 34) {
      const a = ++p;
      const q = stringEnd();
      if (nComma < a) { nComma = s.indexOf(',', a); if (nComma < 0) nComma = n; }
      const kind = strEsc ? (nComma < q ? K_ESC_Q : K_ESC) : (nComma < q ? K_QUOTE : K_RAW);
      addCell(colIdOf(e), a, q, kind);
    } else if (c === 123) {
      p++;
      let t = e.t;
      if (t === null) t = e.t = new Map();
      parseObject(t, e.n, d + 1);
    } else if (c === 91) {
      const a = p;
      const kind = scanArray();
      addCell(colIdOf(e), a, p, kind);
    } else if (c === 110) { // null: names the column, empty cell
      // Keep an empty record so null also detects a colliding dotted path.
      addCell(colIdOf(e), p, p, K_RAW);
      p += 4;
    } else if (c === 116) {
      addCell(colIdOf(e), p, p + 4, K_RAW);
      p += 4;
    } else if (c === 102) {
      addCell(colIdOf(e), p, p + 5, K_RAW);
      p += 5;
    } else { // number: copied verbatim
      const st = p;
      do c = s.charCodeAt(++p);
      while ((c >= 48 && c <= 57) || c === 46 || c === 101 || c === 69 || c === 43 || c === 45);
      addCell(colIdOf(e), st, p, K_RAW);
    }
    c = s.charCodeAt(p);
    if (c <= 32) c = skipWs(wsEnd, d);
    p++;
    if (c === 125) return;
    c = s.charCodeAt(p);
    if (c <= 32) c = skipWs(wsKey, d);
  }
}

// The scan. Top level: an array of rows.
{
  let c;
  while (s.charCodeAt(p) <= 32) p++;
  p++; // '['
  c = s.charCodeAt(p);
  if (c <= 32) c = skipWs(wsKey, 0);
  if (c !== 93) {
    for (;;) {
      p++; // '{'
      parseObject(rootTrie, null, 1);
      c = s.charCodeAt(p);
      if (c <= 32) c = skipWs(wsEnd, 0);
      p++;
      if (nRows === rowEnds.length) {
        const bigger = new Int32Array(nRows * 2);
        bigger.set(rowEnds);
        rowEnds = bigger;
      }
      rowEnds[nRows++] = nCells;
      if (c === 93) break;
      c = s.charCodeAt(p);
      if (c <= 32) c = skipWs(wsKey, 0);
    }
  }
}

if (needsReference) writeReference();

// Sort the columns once: JavaScript's default sort (UTF-16 code units) over
// the names' decoded text; names are held as UTF-8 bytes.
const nc = names.length;
const NON_ASCII = /[\x80-\xff]/;
let sorted;
{
  let wide = false;
  for (let i = 0; i < nc; i++) if (NON_ASCII.test(names[i])) { wide = true; break; }
  if (!wide) sorted = names.slice().sort();
  else {
    const bytesOf = new Map();
    const texts = new Array(nc);
    for (let i = 0; i < nc; i++) {
      const nm = names[i];
      const t = NON_ASCII.test(nm) ? Buffer.from(nm, 'latin1').toString('utf8') : nm;
      texts[i] = t;
      bytesOf.set(t, nm);
    }
    texts.sort();
    sorted = new Array(nc);
    for (let i = 0; i < nc; i++) sorted[i] = bytesOf.get(texts[i]);
  }
}
const rank = new Int32Array(nc);
const NEEDS_Q = /[",\n\r]/;
const header = new Array(nc);
for (let i = 0; i < nc; i++) {
  const nm = sorted[i];
  rank[nameToId.get(nm)] = i;
  header[i] = NEEDS_Q.test(nm) ? '"' + nm.replaceAll('"', '""') + '"' : nm;
}

const COMMAS = [];
function commas(k) {
  let r = COMMAS[k];
  if (r === undefined) r = COMMAS[k] = ','.repeat(k);
  return r;
}

// The CSV field of the cell record at index ci.
function field(ci) {
  const a = cells[ci + 1];
  const b = cells[ci + 2];
  const kind = cells[ci + 3];
  if (kind === K_RAW) return s.slice(a, b);
  if (kind === K_QUOTE) return '"' + s.slice(a, b) + '"';
  if (kind === K_ESC || kind === K_ESC_Q) {
    const v = decodeAt(a, b);
    if (needsReference) writeReference();
    return decQuote || kind === K_ESC_Q ? '"' + v.replaceAll('"', '""') + '"' : v;
  }
  let v;
  if ((kind & A_WS) === 0) v = s.slice(a, b);
  else if ((kind & A_SPACE) === 0) v = s.slice(a, b).replace(WS_ALL, '');
  else v = stripArray(a, b);
  if ((kind & A_STR) !== 0) return '"' + v.replaceAll('"', '""') + '"';
  return (kind & A_COMMA) !== 0 ? '"' + v + '"' : v;
}

// Emit each row: order its cells by column rank (insertion sort for small
// rows, native sort for wide rows) and fill gaps with runs of commas. The output goes
// out in chunks so that its pieces never pile up in the heap.
const fd = openSync(outDir + '/' + inName.slice(0, -3) + '.out', 'w');
function flush(text) {
  const buf = Buffer.from(text, 'latin1');
  let off = 0;
  while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off);
}
const CHUNK = 1 << 16;
const last = nc > 0 ? nc - 1 : 0;
const emptyLine = commas(last) + '\n';
const byRank = new Int32Array(nc);
const rk = [];
let out = header.join(',') + '\n';
let start = 0;
for (let r = 0; r < nRows; r++) {
  const end = rowEnds[r];
  const k = (end - start) >> 2;
  if (k === 0) {
    out += emptyLine;
  } else {
    if (k > 32) {
      // Insertion sort is quadratic for wide rows in reverse column order.
      rk.length = k;
      for (let j = 0; j < k; j++) {
        const ci = start + (j << 2);
        const x = rank[cells[ci]];
        byRank[x] = ci;
        rk[j] = x;
      }
      rk.sort((a, b) => a - b);
      for (let j = 1; j < k; j++) if (rk[j] === rk[j - 1]) writeReference();
    } else {
      for (let j = 0; j < k; j++) {
        const ci = start + (j << 2);
        const x = rank[cells[ci]];
        byRank[x] = ci;
        let m = j - 1;
        while (m >= 0 && rk[m] > x) { rk[m + 1] = rk[m]; m--; }
        if (m >= 0 && rk[m] === x) writeReference(); // dotted paths collide
        rk[m + 1] = x;
      }
    }
    let prev = rk[0];
    let line = commas(prev) + field(byRank[prev]);
    for (let j = 1; j < k; j++) {
      const x = rk[j];
      line += commas(x - prev) + field(byRank[x]);
      prev = x;
    }
    out += line + commas(last - prev) + '\n';
    start = end;
  }
  if (out.length > CHUNK) {
    flush(out);
    out = '';
  }
}
flush(out);
closeSync(fd);
