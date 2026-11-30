export function foldSearchText(text: string) {
  const lower = text.toLowerCase();
  if (!/\P{ASCII}/u.test(lower)) return lower;
  return lower.replace(/\p{Script=Latin}[\p{Script=Latin}\p{M}]*/gu, span =>
    span.normalize('NFD').replace(/[\p{M}&&\p{Diacritic}&&[\p{Script_Extensions=Latin}\p{Script=Inherited}]]+/gv, ''),
  );
}

export const PEOPLE_LIMIT_MESSAGE = 'Enter up to 12 names and 300 characters in People.';

/** The names in a People filter, or null when it has more than 12 names or 300 characters. */
export function peopleNames(value: string): string[] | null {
  const names = parseSearchTerms(value);
  return value.length > 300 || names.length > 12 ? null : names;
}

export function parsePeople(value: string) {
  const names = peopleNames(value);
  if (!names) throw new Error(PEOPLE_LIMIT_MESSAGE);
  return names;
}

const nameWords = /[\p{L}\p{M}\p{N}]+/gu;

/**
 * The search terms that can also match a person's name by word starts, as People does: those with a space and at
 * least two words, so `joost proef` finds Joost de Proef. A single word already matches within a name.
 */
export function nameTerms(terms: string[]) {
  return terms.filter(term => /\s/u.test(term) && (term.match(nameWords)?.length ?? 0) >= 2);
}

/**
 * Whether lowercase `text` holds every word of one of `terms`, as it must for any name in it to match that term by
 * word starts. A quick check before reading the names themselves.
 */
export function mayMatchNames(text: string, terms: string[]) {
  const folded = /\P{ASCII}/u.test(text) ? foldSearchText(text) : text;
  return terms.some(term => (foldSearchText(term).match(nameWords) ?? []).every(word => folded.includes(word)));
}

function matchesName(name: string, term: string) {
  if (name.includes(term)) return true;
  if (!/\s/u.test(term)) return false;
  const wordPattern = /[\p{L}\p{M}\p{N}]+/gu;
  const parts = term.match(wordPattern);
  if (!parts || parts.length < 2) return false;
  const words = name.match(wordPattern) || [];
  let previous = -1;
  return parts.every(part => {
    previous = words.findIndex((word, index) => index > previous && word.startsWith(part));
    return previous !== -1;
  });
}

export function parseSearchTerms(value: string) {
  return [
    ...new Set(
      value
        .split(',')
        .map(term => term.trim().toLowerCase())
        .filter(Boolean),
    ),
  ].sort();
}

export function matchesPersonName(name: string, terms: string[]) {
  const normalized = name.trim().toLowerCase();
  if (!normalized) return false;
  if (terms.some(term => normalized.includes(term))) return true;
  const folded = foldSearchText(normalized);
  return terms.some(term => matchesName(folded, foldSearchText(term)));
}
