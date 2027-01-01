/**
 * WMP12-style library search.
 *
 * Behaviour modelled on Windows Media Player 12:
 * - Free text matches word prefixes across Title, Artist, Album, Genre, Composer.
 * - Field syntax: `artist:Dylan`, `genre:Rock`, `rating:4`, `year:1994`, plus
 *   comparison operators (`rating>=4`, `year<2000`) on numeric fields.
 * - Uppercase `AND`, `OR`, `NOT` operators; `OR` lower precedence than `AND`.
 * - Quoted phrases (`"all 4 one"`) must match consecutive words.
 *
 * Queries are parsed once and cached, because the same query is evaluated
 * against ~7,000 tracks on each keystroke.
 */
import { A, getItemInfo, WmpMedia } from './model';

export type SearchField = 'title' | 'artist' | 'album' | 'albumartist' | 'genre' | 'composer' | 'year' | 'rating' | 'playcount';

const KNOWN_FIELDS: Record<string, SearchField> = {
  title: 'title',
  name: 'title',
  song: 'title',
  artist: 'artist',
  author: 'artist',
  album: 'album',
  albumartist: 'albumartist',
  genre: 'genre',
  composer: 'composer',
  year: 'year',
  rating: 'rating',
  playcount: 'playcount',
  plays: 'playcount',
};

/** Fields searched when no `field:` prefix is given (WMP12 default set). */
const DEFAULT_FIELDS: SearchField[] = ['title', 'artist', 'album', 'genre', 'composer'];
const NUMERIC_FIELDS: SearchField[] = ['year', 'rating', 'playcount'];

/**
 * Common given-name variants, symmetric. Strict WMP prefix matching would not
 * connect "Tony" with a library tagged "Anthony Robbins", so text terms expand
 * through this table (e.g. "tony robbins" also matches "Anthony Robbins").
 */
const NAME_ALIASES: Record<string, string[]> = {
  tony: ['anthony'], anthony: ['tony'],
  bob: ['robert'], robert: ['bob', 'bobby'], bobby: ['robert'],
  bill: ['william'], william: ['bill', 'will', 'billy'], will: ['william'], billy: ['william'],
  jim: ['james'], james: ['jim', 'jimmy'], jimmy: ['james'],
  mike: ['michael'], michael: ['mike', 'mickey'],
  dave: ['david'], david: ['dave'],
  steve: ['stephen', 'steven'], stephen: ['steve'], steven: ['steve'],
  chris: ['christopher'], christopher: ['chris'],
  nick: ['nicholas'], nicholas: ['nick'],
  dan: ['daniel'], daniel: ['dan'],
  matt: ['matthew'], matthew: ['matt'],
  jeff: ['jeffrey', 'geoffrey'], jeffrey: ['jeff'],
  tim: ['timothy'], timothy: ['tim'],
  ron: ['ronald'], ronald: ['ron'],
  don: ['donald'], donald: ['don'],
  ken: ['kenneth'], kenneth: ['ken'],
  joe: ['joseph'], joseph: ['joe'],
  tom: ['thomas'], thomas: ['tom', 'tommy'], tommy: ['thomas'],
  sam: ['samuel'], samuel: ['sam'],
  ben: ['benjamin'], benjamin: ['ben'],
  alex: ['alexander'], alexander: ['alex'],
  andy: ['andrew'], andrew: ['andy'],
  greg: ['gregory'], gregory: ['greg'],
  pete: ['peter'], peter: ['pete'],
  rick: ['richard'], richard: ['rick', 'rich', 'dick'],
  john: ['johnny', 'jon', 'jonathan'], johnny: ['john'], jon: ['jonathan'], jonathan: ['jon', 'john'],
  jack: ['john'],
  liz: ['elizabeth'], elizabeth: ['liz', 'beth'], beth: ['elizabeth'],
  kate: ['katherine', 'katie', 'catherine'], katie: ['katherine', 'kate'], katherine: ['kate', 'katie'],
  jen: ['jennifer'], jennifer: ['jen', 'jenny'], jenny: ['jennifer'],
  jess: ['jessica'], jessica: ['jess'],
  becky: ['rebecca'], rebecca: ['becky'],
  sue: ['susan'], susan: ['sue'],
  ed: ['edward', 'eddie'], edward: ['ed', 'eddie'], eddie: ['edward'],
  ted: ['theodore'], theodore: ['ted'],
  chuck: ['charles'], charlie: ['charles'], charles: ['charlie', 'chuck'],
  harry: ['henry'], henry: ['harry', 'hank'], hank: ['henry'],
  meg: ['margaret'], margaret: ['meg', 'maggie'], maggie: ['margaret'],
};

export interface SearchRecord {
  title: string;
  artist?: string;
  album?: string;
  albumartist?: string;
  genre?: string;
  composer?: string;
  year?: string;
  rating?: string;
  playcount?: string;
}

export function searchRecordForMedia(m: WmpMedia): SearchRecord {
  return {
    title: m.name,
    artist: getItemInfo(m, A.author),
    album: getItemInfo(m, A.albumTitle),
    albumartist: getItemInfo(m, A.albumArtist),
    genre: getItemInfo(m, A.genre),
    composer: getItemInfo(m, 'Composer'),
    year: getItemInfo(m, A.year),
    rating: getItemInfo(m, A.userRating),
    playcount: getItemInfo(m, A.playCount),
  };
}

type Op = '=' | '>' | '<' | '>=' | '<=';

type Node =
  | { type: 'term'; field?: SearchField; op: Op; value: string; altValues?: string[]; raw: string }
  | { type: 'not'; child: Node }
  | { type: 'and'; left: Node; right: Node }
  | { type: 'or'; left: Node; right: Node };

/** Tokenises search text, keeping quoted phrases (and field:"phrase") together. */
function tokenize(input: string): string[] {
  const out: string[] = [];
  let i = 0;
  const n = input.length;
  while (i < n) {
    while (i < n && /\s/.test(input[i])) i++;
    if (i >= n) break;
    if (input[i] === '(' || input[i] === ')') {
      // Parentheses are treated as plain separators (WMP query syntax accepts them).
      i++;
      continue;
    }
    let tok = '';
    while (i < n && !/\s/.test(input[i])) {
      if (input[i] === '"') {
        i++;
        while (i < n && input[i] !== '"') {
          tok += input[i++];
        }
        if (i < n) i++; // closing quote
      } else {
        tok += input[i++];
      }
    }
    if (tok) out.push(tok);
  }
  return out;
}

function parseTerm(raw: string): Node {
  let field: SearchField | undefined;
  let op: Op = '=';
  let value = raw;
  const colon = raw.indexOf(':');
  if (colon > 0) {
    const f = KNOWN_FIELDS[raw.slice(0, colon).toLowerCase()];
    if (f) {
      field = f;
      let rest = raw.slice(colon + 1);
      const m = /^(>=|<=|>|<|=)?(.*)$/.exec(rest);
      if (m) {
        op = (m[1] as typeof op) || '=';
        rest = m[2];
      }
      value = rest;
    }
  }
  // Expand common given-name variants for single-word text terms.
  let altValues: string[] | undefined;
  if ((!field || !NUMERIC_FIELDS.includes(field)) && value && !/\s/.test(value)) {
    const aliases = NAME_ALIASES[value.toLowerCase()];
    if (aliases && aliases.length) altValues = aliases;
  }
  return { type: 'term', field, op, value, altValues, raw };
}

function parseQuery(input: string): Node | null {
  const tokens = tokenize(input);
  if (tokens.length === 0) return null;
  let pos = 0;
  const peek = () => tokens[pos];

  function parseOr(): Node {
    let left = parseAnd();
    while (pos < tokens.length && peek() === 'OR') {
      pos++;
      const right = parseAnd();
      left = { type: 'or', left, right };
    }
    return left;
  }

  function parseAnd(): Node {
    let left = parseNot();
    while (pos < tokens.length) {
      const t = peek();
      if (t === 'OR' || t === ')') break;
      if (t === 'AND') {
        pos++;
        const right = parseNot();
        left = { type: 'and', left, right };
      } else {
        // Implicit AND between adjacent terms, e.g. `dylan blowin`
        const right = parseNot();
        left = { type: 'and', left, right };
      }
    }
    return left;
  }

  function parseNot(): Node {
    if (peek() === 'NOT' || peek() === '-') {
      pos++;
      return { type: 'not', child: parseNot() };
    }
    if (peek() === '(') {
      pos++;
      const node = parseOr();
      if (peek() === ')') pos++;
      return node;
    }
    const tok = tokens[pos++] ?? '';
    return parseTerm(tok);
  }

  try {
    const node = parseOr();
    return node;
  } catch {
    return null;
  }
}

const parseCache = new Map<string, Node | null>();
function parseCached(input: string): Node | null {
  const key = input.trim();
  if (parseCache.has(key)) return parseCache.get(key) ?? null;
  const parsed = parseQuery(key);
  if (parseCache.size > 50) parseCache.clear();
  parseCache.set(key, parsed);
  return parsed;
}

function words(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/i)
    .filter(Boolean);
}

/**
 * Word-prefix match (WMP WordWheel): every query word must be a prefix of a
 * word in the field text. Quoted phrases match consecutive words.
 */
function matchesWords(text: string, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const textLower = text.toLowerCase();
  // Phrase with spaces: match the phrase as a run of consecutive words,
  // allowing the last word of the phrase to be a prefix.
  if (/\s/.test(q)) {
    const qWords = words(q);
    if (qWords.length === 0) return true;
    const tWords = words(textLower);
    for (let start = 0; start + qWords.length <= tWords.length; start++) {
      let ok = true;
      for (let k = 0; k < qWords.length; k++) {
        const tw = tWords[start + k];
        const qw = qWords[k];
        if (k === qWords.length - 1) {
          if (!tw.startsWith(qw)) ok = false;
        } else if (tw !== qw) {
          ok = false;
        }
        if (!ok) break;
      }
      if (ok) return true;
    }
    return false;
  }
  const tWords = words(textLower);
  return tWords.some((w) => w.startsWith(q));
}

function numericValue(rec: SearchRecord, field: SearchField): number | null {
  const raw = (rec[field] ?? '').trim();
  if (!raw) return null;
  if (field === 'rating') {
    // Stored as 0-100 in WMP attribute terms; compare as stars 0-5.
    const n = Number(raw);
    if (!isFinite(n)) return null;
    return Math.round((n / 100) * 5);
  }
  const n = Number(raw);
  return isFinite(n) ? n : null;
}

function evalTerm(
  rec: SearchRecord,
  field: SearchField | undefined,
  op: Op,
  value: string,
  raw: string,
  altValues?: string[],
): boolean {
  const text = value.trim();
  const variants = altValues && altValues.length ? [text, ...altValues] : [text];
  if (field) {
    if (NUMERIC_FIELDS.includes(field)) {
      const actual = numericValue(rec, field);
      const wanted = Number(text);
      if (actual === null || !isFinite(wanted)) return false;
      switch (op) {
        case '>':
          return actual > wanted;
        case '<':
          return actual < wanted;
        case '>=':
          return actual >= wanted;
        case '<=':
          return actual <= wanted;
        default:
          return actual === wanted;
      }
    }
    const fieldText = rec[field] ?? '';
    return variants.some((v) => matchesWords(fieldText, v));
  }
  // No field: WMP searches the default field set. Every term must match at
  // least one default field (AND across fields, OR within).
  const fields = DEFAULT_FIELDS;
  return fields.some((f) => variants.some((v) => matchesWords(rec[f] ?? '', v || raw)));
}

function evalNode(rec: SearchRecord, node: Node): boolean {
  switch (node.type) {
    case 'term':
      return evalTerm(rec, node.field, node.op, node.value, node.raw, node.altValues);
    case 'not':
      return !evalNode(rec, node.child);
    case 'and':
      return evalNode(rec, node.left) && evalNode(rec, node.right);
    case 'or':
      return evalNode(rec, node.left) || evalNode(rec, node.right);
  }
}

/** Returns true when the record matches the WMP-style query. Empty query matches all. */
export function matchesSearch(rec: SearchRecord, query: string): boolean {
  const trimmed = query.trim();
  if (!trimmed) return true;
  const ast = parseCached(trimmed);
  if (!ast) return true;
  try {
    return evalNode(rec, ast);
  } catch {
    return true;
  }
}

export function matchesMediaSearch(m: WmpMedia, query: string): boolean {
  if (!query.trim()) return true;
  return matchesSearch(searchRecordForMedia(m), query);
}
