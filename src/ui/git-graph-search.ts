import type { GitHistoryPage } from '../contract.ts';
import { foldSearchText, parseSearchTerms, peopleNames, PEOPLE_LIMIT_MESSAGE } from '../search-terms.ts';
import { splitActivitySearch } from './activity-search.ts';

export type Range = readonly [start: number, end: number];
type Field = 'subject' | 'author' | 'email' | 'body' | 'sha' | `ref:${string}`;
export type Hits = Map<Field, Range[]>;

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
  // As the search does, only a term with a space matches a name by word starts.
  if (!/\s/u.test(term)) return [];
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

/**
 * A Git Graph search, read with Activity's rules: the text before ` | people:` holds terms separated by commas, any of
 * which may match; the names after it must match the author. Null when the box is empty.
 */
export function parseGraphSearch(value: string) {
  const { search, people } = splitActivitySearch(value);
  const needles = parseSearchTerms(search);
  const names = peopleNames(people);
  if (!names) return { search, people, needles, names: [], error: PEOPLE_LIMIT_MESSAGE };
  if (!needles.length && !names.length) return null;
  return { search, people, needles, names, error: search.length > 300 ? 'Enter up to 300 characters in Git Graph search.' : '' };
}

/** Where each search term and name appears in a commit's fields, so the row can mark them. */
export function graphHighlights(commit: GitHistoryPage['commits'][number], needles: string[], names: string[]): Hits {
  const hits: Hits = new Map();
  const fields: [Field, string][] = [
    ['sha', commit.id],
    ['subject', commit.subject],
    ['author', commit.author],
    ['email', commit.authorEmail ?? ''],
    ['body', commit.body ?? ''],
    ...commit.refs.map((ref): [Field, string] => [`ref:${ref.fullName}`, ref.label]),
  ];
  for (const needle of needles) {
    const folded = foldSearchText(needle);
    for (const [field, value] of fields) {
      // The author also matches a term of two or more words by word starts, as People does.
      if (field === 'author') add(hits, field, nameRanges(value, needle));
      else {
        const range = substring(value, needle, folded);
        if (range) add(hits, field, [range]);
      }
    }
  }
  add(
    hits,
    'author',
    names.flatMap(name => nameRanges(commit.author, name)),
  );
  return hits;
}
