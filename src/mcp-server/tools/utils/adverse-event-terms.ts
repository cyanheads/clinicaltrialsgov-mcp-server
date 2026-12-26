/**
 * @fileoverview Matching for `adverseEventTerm` on clinicaltrials_get_study_results:
 * which of a caller's entries an adverse event's term or organ system contains.
 * A study with no match reads as one where the event did not occur, so an entry
 * is compared across the spellings the registry files one event under.
 * @module mcp-server/tools/utils/adverse-event-terms
 */

import { singularOf, type Word, wordsOf } from './text-fold.js';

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
 * The three spellings a text and an entry are compared in, word by word:
 *
 * 1. As folded, with possessives joined on. The others alone would lose an entry
 *    cut inside a digraph: `gastro` is in `gastroenteritis` but not in
 *    `gastrenteritis`.
 * 2. With possessives dropped and British spellings read as American. The third
 *    alone would lose a stem that ends in `s`, which reads as a plural there:
 *    `hemolys` for `Haemolysis` (#263).
 * 3. The same with each plural folded to its singular. The plural goes first,
 *    since the British fold turns the `-ises` of `bruises` and `crises` into an
 *    ending that is no plural.
 */
function spellingsOf(words: Word[]): [asFolded: string[], american: string[], singular: string[]] {
  return [
    words.map(({ full }) => full),
    words.map(({ base }) => americanSpelling(base)),
    words.map(({ base }) => americanSpelling(singularOf(base))),
  ];
}

/**
 * Whether an entry holds a letter or digit to match on. One that holds none,
 * such as `%`, folds to nothing, which every text contains.
 */
export function hasMatchableText(entry: string): boolean {
  return wordsOf(entry).some(({ base }) => /[\p{L}\p{N}]/u.test(base));
}

/** The ends of an entry's spelling that must meet a word's edge whatever its length. */
interface Anchors {
  end?: boolean;
  start?: boolean;
}

/**
 * One spelling of an entry as it is looked for in a text that has a space on
 * each side: with a space of its own wherever it has to end at a word's edge.
 */
function needleOf(spelling: string, anchors: Anchors = {}): string {
  const isShort = spelling.length <= WHOLE_WORD_MAX_CHARS;
  const firstWordChars = `${spelling} `.indexOf(' ');
  const lastWordChars = spelling.length - spelling.lastIndexOf(' ') - 1;
  const before = anchors.start || isShort || firstWordChars <= WHOLE_EDGE_WORD_MAX_CHARS;
  const after = anchors.end || isShort || lastWordChars <= WHOLE_EDGE_WORD_MAX_CHARS;
  return `${before ? ' ' : ''}${spelling}${after ? ' ' : ''}`;
}

/**
 * What an entry is looked for as in each of a text's `spellingsOf`.
 *
 * A plural last word is looked for as its singular, which must then end a word:
 * `cysts` finds `Ovarian cyst` and not `Cystitis` (#263). The caller named a
 * thing, not a stem, and a stem is what an entry in the singular looks for. The
 * start stays open, so `aches` finds `Headache`.
 *
 * When a possessive-stripped base longer than three characters shortens to three
 * under `americanSpelling` (`haem` → `hem`, `faec` → `fec`, `oede` → `ede`),
 * anchor that spelling at word start only (a leading space, on a multi-word entry
 * such as `haem stroke` as well) so it finds word-initial American events while
 * blocking mid-word hits (`Chemotherapy`, `Infection`, `Chem stroke`). Raw
 * ≤ 3-char entries (`hem`, `MI`), ≤ 3-char possessive bases (`ear's`), and forms
 * shortened below three (`aeoe` → `ee`) stay whole-word.
 */
function entryNeedles(entry: string): string[] {
  const words = wordsOf(entry);
  const [asFolded, american, singular] = spellingsOf(words);
  const needle = (spelling: string[], end: boolean) => {
    const start =
      (words[0]?.base.length ?? 0) > WHOLE_WORD_MAX_CHARS &&
      spelling[0]?.length === WHOLE_WORD_MAX_CHARS;
    const text = spelling.join(' ');
    return start && !end && words.length === 1 ? ` ${text}` : needleOf(text, { start, end });
  };
  const lastBase = words.at(-1)?.base ?? '';
  return [
    needleOf(asFolded.join(' ')),
    needle(american, false),
    needle(singular, singularOf(lastBase) !== lastBase),
  ];
}

/**
 * A lookup from a registry text to the entries it contains, in the order given.
 * An entry matches in any of the three spellings (`spellingsOf`), anywhere in the
 * text; a plural's singular must end a word there, and one whose spelling is
 * three characters or fewer must match whole words (except a longer British
 * spelling shortened to three, which matches word starts), and so must a first or
 * last word of one or two. Each entry has to pass `hasMatchableText`. Results are
 * kept per text for the life of the matcher, since the studies of one call
 * repeat most terms.
 */
export function eventTermMatcher(
  entries: readonly string[],
): (text: string | undefined) => readonly string[] {
  const needles = entries.map((entry) => ({
    entry,
    spellings: entryNeedles(entry),
  }));
  const byText = new Map<string, readonly string[]>();
  return (text) => {
    if (text === undefined) return [];
    let matched = byText.get(text);
    if (matched === undefined) {
      const haystacks = spellingsOf(wordsOf(text)).map((words) => ` ${words.join(' ')} `);
      matched = needles
        .filter(({ spellings }) => spellings.some((s, i) => haystacks[i]?.includes(s)))
        .map(({ entry }) => entry);
      byText.set(text, matched);
    }
    return matched;
  };
}
