/**
 * @fileoverview The words, commas, operators, and parentheses of a plain
 * `locationQuery`, and the places its words spell.
 * @module mcp-server/tools/utils/location-tokens
 */

import {
  type BareWord,
  OPERATOR_WORDS,
  type QuotedPhrase,
  readSyntax,
} from './expression-syntax.js';

/** A word or a quoted phrase of a place. */
export type Term = BareWord | QuotedPhrase;

/** One place of a location: its words and quoted phrases, and the text they span. */
export interface Place {
  terms: Term[];
  text: string;
}

/** What joins or groups the lists of a location. */
export interface Joint {
  /** Whether the text says it another way: a lowercase `or`, or a comma beside a parenthesis. */
  isImplied: boolean;
  kind: '(' | ')' | 'AND' | 'OR' | 'NOT';
}

/**
 * One token of a location. `OR` is a word here until `resolveOrs` says it joins, and
 * `isAnd` marks the comma that `resolveAnds` reads an `and` as, `isInAddress` the one that
 * `resolveSpaces` puts between a city and its region.
 */
export type LocationToken =
  { kind: 'term'; term: Term } | { kind: ','; isAnd?: true; isInAddress?: true } | Joint;

/** Whether a token is part of a comma-separated list, not what joins or groups lists. */
export const isInList = (token: LocationToken | undefined): boolean =>
  token?.kind === 'term' || token?.kind === ',';

/** The place a run of words and phrases spells in `text`. */
export function placeOf(text: string, terms: Term[]): Place {
  const last = terms.at(-1);
  return { terms, text: last ? text.slice(terms[0]?.start, last.start + last.text.length) : '' };
}

/**
 * A word as the terms it holds, a `;`, `|`, or `/` in it set apart (`MA;`,
 * `Paris/Lyon`). One with an operator's name in it stays whole, since its text
 * would be read as the operator.
 */
function splitWord(word: BareWord): BareWord[] {
  const pieces = [...word.text.matchAll(/[;|/]|[^;|/]+/g)].map(({ 0: text, index }) => ({
    ...word,
    text,
    start: word.start + index,
  }));
  return pieces.some(({ text }) => text !== 'OR' && OPERATOR_WORDS.has(text)) ? [word] : pieces;
}

/**
 * A location's tokens, or `undefined` where its author wrote field syntax (`[ ]`,
 * a backslash, a bare `ALL` or `MISSING`) or left a quote open.
 */
export function readTokens(text: string): LocationToken[] | undefined {
  if (text.includes('\\')) return;
  const tokens: LocationToken[] = [];
  for (const part of readSyntax(text)) {
    switch (part.kind) {
      case 'argument':
        return;
      case 'phrase':
        if (!/^".+"$/s.test(part.text)) return;
        tokens.push({ kind: 'term', term: part });
        break;
      case 'delimiter':
        if (part.text === ',') tokens.push({ kind: ',' });
        else if (part.text === '(' || part.text === ')')
          tokens.push({ kind: part.text, isImplied: false });
        else return;
        break;
      case 'word':
        if (part.text === 'AND' || part.text === 'NOT')
          tokens.push({ kind: part.text, isImplied: false });
        else if (part.text !== 'OR' && OPERATOR_WORDS.has(part.text)) return;
        else for (const term of splitWord(part)) tokens.push({ kind: 'term', term });
    }
  }
  return tokens;
}

/** Whether a term is the `and` or `&` of a list. Uppercase `AND` is an operator, never a term. */
export const isConjunction = (term: Term | undefined): boolean =>
  term?.kind === 'word' && /^(?:and|&)$/i.test(term.text);

/** Whether a term says that what is before it is at the place after it: `hospitals in Boston`. */
export const isLocator = (term: Term | undefined): boolean =>
  term?.kind === 'word' && (term.text === 'in' || term.text === 'near');

/** Whether a term stands between places and names none: `and`, or a symbol alone. */
export const isSeparator = (term: Term | undefined): boolean =>
  isConjunction(term) || (term?.kind === 'word' && !/[\p{L}\p{N}]/u.test(term.text));

/**
 * The place some terms spell without the `and` or symbol that sets it apart from
 * the place before or after it: `USA, UK, and Canada`. None where no letter or
 * digit is left to match: upstream passes over a `-` between commas, but as an
 * operand of `AND` it matches nothing.
 */
export function namedPlace(text: string, terms: Term[]): Place[] {
  let start = 0;
  let end = terms.length;
  while (start < end && isSeparator(terms[start])) start++;
  while (end > start && isSeparator(terms[end - 1])) end--;
  const place = placeOf(text, terms.slice(start, end));
  return /[\p{L}\p{N}]/u.test(place.text) ? [place] : [];
}

/** The places that a run of terms and commas lists. */
export function placesOf(text: string, list: LocationToken[]): Place[] {
  const entries: Term[][] = [[]];
  for (const token of list) {
    if (token.kind === 'term') entries.at(-1)?.push(token.term);
    else entries.push([]);
  }
  return entries.flatMap((terms) => namedPlace(text, terms));
}
