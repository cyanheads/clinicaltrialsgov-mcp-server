/**
 * @fileoverview How directly a study's own condition list names a requested
 * condition, the score clinicaltrials_find_eligible ranks its candidates by.
 * @module mcp-server/tools/utils/condition-match
 */

import { queryTermContent } from './query-helpers.js';
import { singularOf, type Word, wordsOf } from './text-fold.js';

/**
 * Words that say nothing about which disease a condition is, so "Cardiovascular
 * Disease" does not match "Von Willebrand Diseases" on the word they share.
 */
const GENERIC_WORDS = new Set([
  'disease',
  'diseases',
  'disorder',
  'disorders',
  'syndrome',
  'syndromes',
  'condition',
  'conditions',
]);

/** A `+`, or a minus that closes a word or stands alone in parentheses: `HER2+`, `HER2-`, `HER2(-)`. */
const SIGN = /\+|(?<=[\p{L}\p{M}\p{N}(])[-\u2013\u2212](?![\p{L}\p{M}\p{N}])/gu;

/** One word of a condition name, with its regular-plural singular precomputed. */
interface ConditionWord extends Word {
  singular: string;
}

/** A condition name as the tiers compare it. */
interface ConditionName {
  /** Its words that are not generic. */
  significant: ConditionWord[];
  /** Its signs in order, each `+` or `-`. */
  signs: string;
  words: ConditionWord[];
}

function conditionName(text: string): ConditionName {
  const words = wordsOf(text).map((word) => ({ ...word, singular: singularOf(word.base) }));
  return {
    words,
    significant: words.filter(({ base }) => !GENERIC_WORDS.has(base)),
    signs: Array.from(text.matchAll(SIGN), ([sign]) => (sign === '+' ? '+' : '-')).join(''),
  };
}

/** Every spelling the words go by. */
function spellings(words: ConditionWord[]): Set<string> {
  return new Set(words.flatMap(({ base, full, singular }) => [base, full, singular]));
}

/** Whether a word shares any spelling with a known set. */
function hasWord(known: Set<string>, { base, full, singular }: ConditionWord): boolean {
  return known.has(base) || known.has(full) || known.has(singular);
}

/** Whether two words share a spelling, as `Parkinson's` does with `Parkinson` and `Parkinsons`, or `Burns` with `Burn`. */
function sameWord(a: ConditionWord, b: ConditionWord): boolean {
  return (
    a.singular === b.singular ||
    a.base === b.full ||
    a.full === b.base ||
    a.full === b.full ||
    a.singular === b.full ||
    a.full === b.singular
  );
}

/** Whether two names are the same words in the same order, with the same signs. */
function sameName(a: ConditionName, b: ConditionName): boolean {
  return (
    a.words.length > 0 &&
    a.words.length === b.words.length &&
    a.signs === b.signs &&
    a.words.every((word, i) => sameWord(word, b.words[i] as ConditionWord))
  );
}

/**
 * Score how directly a study's own listed conditions match the patient's
 * requested conditions. ClinicalTrials.gov's `query.cond` is a fuzzy relevance
 * search that pulls in tangential trials via the MeSH umbrella (e.g. a Von
 * Willebrand bleeding-disorder trial matches "Cardiovascular Disease" through a
 * distant MeSH ancestor). This score re-ranks those tangential matches below
 * trials whose own condition list actually names a requested condition — a
 * transparent, deterministic rule, not a relevance estimate. Recall is
 * unchanged: every upstream match is still returned, only reordered.
 *
 * Both sides become words the same way (`wordsOf`) and fold regular plurals to
 * their singular (`singularOf`), so case, accents, a possessive, a Greek letter
 * or its name, and singular/plural forms make no difference (#245, #255).
 *
 * Tiers (best across the study's conditions × requested conditions):
 *   3 — the same name: the same words in the same order, and the same signs, so
 *       "HER2+ Breast Cancer" is not "HER2- Breast Cancer"
 *   2 — the study condition holds every significant word of a requested
 *       condition, so it names the same concept or a more specific subtype,
 *       whatever the word order ("Type 2 Diabetes" matches both "Type 2
 *       Diabetes Mellitus" and "Diabetes Mellitus, Type 2"; "Cardiovascular
 *       Disease" matches "Atherosclerotic Cardiovascular Disease"). A one-word
 *       request earns it only when generic words are all the study condition
 *       adds ("Crohn's" and "Crohn Disease"): "Hypertension" must not credit
 *       the distinct disease "Pulmonary Arterial Hypertension" as a subtype
 *   1 — a shared significant word ("Type 2 Diabetes" ↔ "Diabetes Mellitus")
 *   0 — no direct overlap (matched only through upstream fuzziness)
 */
export function conditionMatchScore(studyConditions: string[], requested: string[]): number {
  // The text the condition query carries (quotes stripped), so a quoted
  // condition ranks the studies it finds exactly as its bare form does.
  const requests = requested.map((condition) => conditionName(queryTermContent(condition)));
  let best = 0;
  for (const condition of studyConditions) {
    const study = conditionName(condition);
    const studySpellings = spellings(study.significant);
    const inStudy = (word: ConditionWord) => hasWord(studySpellings, word);
    for (const request of requests) {
      if (sameName(request, study)) return 3;
      const shared = request.significant.filter(inStudy).length;
      if (shared === 0) continue;
      best = Math.max(
        best,
        shared === request.significant.length && isSubtype(request, study) ? 2 : 1,
      );
    }
  }
  return best;
}

/**
 * Whether a study condition that holds every significant word of the request may
 * be credited as the same concept or a subtype of it: always when the request
 * has several words, and for one word when the condition adds only generic ones.
 */
function isSubtype(request: ConditionName, study: ConditionName): boolean {
  if (request.words.length > 1) return true;
  const requested = spellings(request.significant);
  return study.significant.every((word) => hasWord(requested, word));
}
