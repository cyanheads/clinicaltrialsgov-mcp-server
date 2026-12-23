/**
 * @fileoverview Matching for `adverseEventTerm` on clinicaltrials_get_study_results:
 * which of a caller's entries an adverse event's term or organ system contains.
 * A study with no match reads as one where the event did not occur, so an entry
 * is compared across the spellings the registry files one event under.
 * @module mcp-server/tools/utils/adverse-event-terms
 */

import { wordsOf } from './text-fold.js';

/**
 * The longest spelling that matches whole words only. An abbreviation this
 * short sits inside unrelated words: `MI` in `Anaemia`, `PE` in `Peripheral`.
 */
const WHOLE_WORD_MAX_CHARS = 3;

/**
 * The longest first or last word of an entry that matches a whole word: `E coli`
 * sits inside `Infective colitis`, and `Hepatitis A` inside `Hepatitis acute`. A
 * word of three is left to match inside another, as `dry eye` does in `Dry eyes`.
 */
const WHOLE_EDGE_WORD_MAX_CHARS = 2;

/**
 * A folded word with its British spelling read as American: `anaemia` as
 * `anemia`, `tumour` as `tumor`, `necrotising` as `necrotizing`. A word of three
 * letters or fewer stays as written, since `toe` would become `te` and `ae` the
 * `e` of `Hepatitis E`.
 */
function americanSpelling(word: string): string {
  if (word.length <= WHOLE_WORD_MAX_CHARS) return word;
  return word
    .replace(/[ao]e/g, 'e')
    .replace(/our/g, 'or')
    .replace(/is(?=[aeiou])/g, 'iz');
}

/**
 * The two spellings a text is compared in: as folded with possessives joined on,
 * then with possessives dropped and British spellings read as American. The
 * first stays because the second alone would lose an entry cut inside a digraph:
 * `gastro` is in `gastroenteritis` but not in `gastrenteritis`.
 */
function spellingsOf(text: string): [asFolded: string, american: string] {
  const words = wordsOf(text);
  return [words.map((w) => w.full).join(' '), words.map((w) => americanSpelling(w.base)).join(' ')];
}

/**
 * Whether an entry holds a letter or digit to match on. One that holds none,
 * such as `%`, folds to nothing, which every text contains.
 */
export function hasMatchableText(entry: string): boolean {
  return wordsOf(entry).some(({ base }) => /[\p{L}\p{N}]/u.test(base));
}

/**
 * One spelling of an entry as it is looked for in a text that has a space on
 * each side: with a space of its own wherever it has to end at a word's edge.
 */
function needleOf(spelling: string): string {
  const isShort = spelling.length <= WHOLE_WORD_MAX_CHARS;
  const firstWordChars = `${spelling} `.indexOf(' ');
  const lastWordChars = spelling.length - spelling.lastIndexOf(' ') - 1;
  const before = isShort || firstWordChars <= WHOLE_EDGE_WORD_MAX_CHARS ? ' ' : '';
  const after = isShort || lastWordChars <= WHOLE_EDGE_WORD_MAX_CHARS ? ' ' : '';
  return `${before}${spelling}${after}`;
}

/**
 * A lookup from a registry text to the entries it contains, in the order given.
 * An entry matches in either spelling, anywhere in the text; one whose spelling
 * is three characters or fewer must match whole words, and so must a first or
 * last word of one or two. Each entry has to pass `hasMatchableText`. Results
 * are kept per text for the life of the matcher, since the studies of one call
 * repeat most terms.
 */
export function eventTermMatcher(
  entries: readonly string[],
): (text: string | undefined) => readonly string[] {
  const needles = entries.map((entry) => ({
    entry,
    spellings: spellingsOf(entry).map(needleOf),
  }));
  const byText = new Map<string, readonly string[]>();
  return (text) => {
    if (text === undefined) return [];
    let matched = byText.get(text);
    if (matched === undefined) {
      const haystacks = spellingsOf(text).map((s) => ` ${s} `);
      matched = needles
        .filter(({ spellings }) => spellings.some((s, i) => haystacks[i]?.includes(s)))
        .map(({ entry }) => entry);
      byText.set(text, matched);
    }
    return matched;
  };
}
