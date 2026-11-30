import type { GitHistoryPage } from '../contract.ts';
import { foldSearchText, peopleNames, PEOPLE_LIMIT_MESSAGE } from '../search-terms.ts';

export type Range = readonly [start: number, end: number];
type Field = 'subject' | 'author' | 'email' | 'body' | 'sha' | 'head' | `ref:${string}`;
type Hits = Map<Field, Range[]>;
export type GraphMatches = { rows: Map<string, Hits>; error: string };

function parse(text: string) {
  const alternatives: string[][] = [[]];
  let people = '';
  let error = '';
  const input = text.trim();
  // A quoted phrase can include punctuation, commas or the literal people marker.
  const tokens = /"(?:[^"\\]|\\.)*"|\|\s*people:|[\s,]+|[^\s,"]+?(?=\|\s*people:|[\s,"]|$)|"/giu;
  for (const { 0: token, index } of input.matchAll(tokens)) {
    const rest = input.slice(index);
    const marker = /^(?:\|\s*)?people:/i.exec(rest);
    if (marker && (index === 0 || token.startsWith('|'))) {
      people = rest.slice(marker[0].length).trim();
      if (!people) error = 'Enter an author after people:.';
      break;
    }
    if (/^[\s,]+$/u.test(token)) {
      if (token.includes(',')) alternatives.push([]);
    } else if (token === '"') {
      error = 'Close the quotation mark to search for a phrase.';
      break;
    } else if (token.startsWith('"')) {
      const phrase = token
        .slice(1, -1)
        .replace(/\\(["\\])/gu, '$1')
        .trim();
      if (phrase) alternatives.at(-1)?.push(phrase);
    } else {
      alternatives.at(-1)?.push(token);
    }
  }
  const names = peopleNames(people);
  return {
    alternatives: alternatives.filter(group => group.length),
    names,
    error: names ? error : PEOPLE_LIMIT_MESSAGE,
  };
}

const graphemes = new Intl.Segmenter();

function substring(value: string, needle: string, folded: string): Range | undefined {
  const original = value.toLowerCase();
  const lower = needle.toLowerCase();
  const raw = original.indexOf(lower);
  if (raw >= 0 && original.length === value.length) return [raw, raw + lower.length];

  const normalized = foldSearchText(value);
  const start = normalized.indexOf(folded);
  if (start < 0 || !folded) return undefined;
  if (normalized === original && original.length === value.length) return [start, start + folded.length];
  let offset = 0;
  let from: number | undefined;
  for (const { segment, index } of graphemes.segment(value)) {
    offset += foldSearchText(segment).length;
    if (offset <= start) continue;
    from ??= index;
    if (offset >= start + folded.length) return [from, index + segment.length];
  }
  return undefined;
}

function nameRanges(name: string, term: string): Range[] {
  const match = substring(name, term, foldSearchText(term));
  if (match) return [match];
  const words = term.match(/[\p{L}\p{M}\p{N}]+/gu);
  if (!words || words.length < 2) return [];
  const ranges: Range[] = [];
  const candidates = name.matchAll(/[\p{L}\p{M}\p{N}]+/gu);
  for (const word of words) {
    const prefix = foldSearchText(word);
    let next = candidates.next();
    while (!next.done && !foldSearchText(next.value[0]).startsWith(prefix)) next = candidates.next();
    if (next.done) return [];
    const { 0: value, index } = next.value;
    const range = substring(value, word, prefix);
    if (!range) return [];
    ranges.push([index + range[0], index + range[1]]);
  }
  return ranges;
}

function add(hits: Hits, field: Field, ranges: Range[]) {
  if (ranges.length) hits.set(field, [...(hits.get(field) ?? []), ...ranges]);
}

function matchAuthors(commit: GitHistoryPage['commits'][number], names: string[], hits: Hits) {
  if (!names.length) return true;
  const name = names.flatMap(term => nameRanges(commit.author, term));
  if (name.length) {
    add(hits, 'author', name);
    return true;
  }
  const email = names.flatMap(term => {
    const range = substring(commit.authorEmail ?? '', term, foldSearchText(term));
    return range ? [range] : [];
  });
  add(hits, 'email', email);
  return email.length > 0;
}

export const searchableBody = (body: string | undefined) => body?.trim().replace(/\s+/gu, ' ') ?? '';

function matchText(commit: GitHistoryPage['commits'][number], head: string, terms: string[]) {
  const fields: [Field, string][] = [
    ['subject', commit.subject],
    ['author', commit.author],
    ...commit.refs.map((ref): [Field, string] => [`ref:${ref.fullName}`, ref.label]),
  ];
  if (commit.id === head) fields.push(['head', 'HEAD']);
  const hits: Hits = new Map();
  let message: string | undefined;
  for (const term of terms) {
    let found = false;
    const folded = foldSearchText(term);
    for (const [field, value] of fields) {
      const range = substring(value, term, folded);
      if (!range) continue;
      add(hits, field, [range]);
      found = true;
    }
    if (commit.id.startsWith(term.toLowerCase())) {
      add(hits, 'sha', [[0, term.length]]);
      found = true;
    }
    if (found) continue;
    const email = substring(commit.authorEmail ?? '', term, folded);
    const body = substring((message ??= searchableBody(commit.body)), term, folded);
    if (!email && !body) return null;
    if (email) add(hits, 'email', [email]);
    if (body) add(hits, 'body', [body]);
  }
  return hits;
}

export function searchGraph(page: GitHistoryPage | null, query: string): GraphMatches | null {
  const { alternatives, names, error } = parse(query);
  const rows: GraphMatches['rows'] = new Map();
  if (error || !names) return { rows, error };
  if (!alternatives.length && !names.length) return null;
  for (const commit of page?.commits ?? []) {
    const hits: Hits = new Map();
    if (!matchAuthors(commit, names, hits)) continue;
    const groups = alternatives.flatMap(terms => {
      const group = matchText(commit, page?.head ?? '', terms);
      return group ? [group] : [];
    });
    if (alternatives.length && !groups.length) continue;
    for (const group of groups) for (const [field, ranges] of group) add(hits, field, ranges);
    rows.set(commit.id, hits);
  }
  return { rows, error: '' };
}
