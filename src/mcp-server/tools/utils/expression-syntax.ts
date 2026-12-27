/**
 * @fileoverview One reading of ClinicalTrials.gov's query syntax (Essie), shared
 * by the checks and corrections a tool makes before it sends an expression:
 * operator words a caller meant as text, `ALL` as a value of the sex field,
 * `Côte d’Ivoire` as a free-text country search, commas between phrases and
 * groups, blank `RANGE[]` sides, and dates in `RANGE[]` that no calendar has.
 * @module mcp-server/tools/utils/expression-syntax
 */

/**
 * The operators that take a `[…]` argument. `EXPAND` and `COVER` are upstream's
 * short forms of `EXPANSION` and `COVERAGE`.
 */
export const BRACKET_OPERATORS = [
  'AREA',
  'RANGE',
  'SEARCH',
  'DISTANCE',
  'EXPANSION',
  'EXPAND',
  'COVERAGE',
  'COVER',
  'TILT',
];

/** The words that join or negate operands. */
const JOINING_WORDS = ['AND', 'OR', 'NOT'];

/**
 * The words upstream reads as operators when one is a whole operand: `ALL`
 * matches every study, `MISSING` none, and the rest are refused. Upstream
 * matches them case-sensitively, so `all` and `Missing` are plain words, and so
 * are `MIN` and `MAX` outside a `RANGE[]` (#230).
 */
export const OPERATOR_WORDS = new Set([...BRACKET_OPERATORS, ...JOINING_WORDS, 'ALL', 'MISSING']);

/** The operators written between an `AREA[]` and its value, which leave the value the field's own. */
const VALUE_MODIFIERS = new Set(['EXPANSION', 'EXPAND', 'COVERAGE', 'COVER', 'TILT']);

/** The operators whose `[…]` is itself the value, where every other one waits for what follows. */
const VALUE_OPERATORS = new Set(['RANGE', 'DISTANCE']);

/** A word outside quotes and brackets that is not an operator's name before its `[…]`. */
export interface BareWord {
  /** The `AREA[]` field it is a value of, directly or inside the field's group. */
  field: string | undefined;
  kind: 'word';
  start: number;
  text: string;
}

/** A quoted phrase outside brackets. */
export interface QuotedPhrase {
  /** Whether a closing `"` ended the phrase. */
  closed: boolean;
  /** The `AREA[]` field it is a value of, directly or inside the field's group. */
  field: string | undefined;
  kind: 'phrase';
  start: number;
  text: string;
}

/** A syntax delimiter (`(`, `)`, `,`, or a stray `]`) outside quotes and brackets. */
interface SyntaxDelimiter {
  kind: 'delimiter';
  start: number;
  text: string;
}

/** What an operator's `[…]` holds. */
interface OperatorArgument {
  /** Whether a closing `]` ended the argument. */
  closed: boolean;
  kind: 'argument';
  /** The word before the bracket, or `''` where none stands there. */
  operator: string;
  /** Where that word starts, or the bracket where none stands there. */
  start: number;
  text: string;
}

type SyntaxPart = BareWord | QuotedPhrase | SyntaxDelimiter | OperatorArgument;

/**
 * A quoted phrase, whose closing quote is captured, a `[…]`, one delimiter, a
 * run of spaces, or a word. An unclosed phrase or bracket runs to the end of the
 * text, so every character is read once. A backslash shields the character after
 * it.
 */
const TOKEN =
  /"[^"\\]*(?:\\[\s\S][^"\\]*)*("?)|\[[^\]]*\]?|[()\],]|\s+|(?:\\[\s\S]?|[^\\"()[\],\s])+/gu;

/**
 * Read an expression into its bare words, quoted phrases, delimiters, and
 * operator arguments, in order.
 *
 * A field reaches its value across spaces, `NOT`, and the operators that modify
 * a value (`AREA[Sex]COVERAGE[FullMatch]ALL`), and into a group, whose every
 * operand is then a value of it. It ends at its first operand or a comma:
 * upstream reads the `ALL` of `AREA[Sex]FEMALE ALL` as a term of its own.
 * Linear in the length of the text.
 */
export function* readSyntax(expression: string): Generator<SyntaxPart> {
  /** For each open `(`, the field its operands are values of. */
  const groups: (string | undefined)[] = [];
  /** The field named last, until its value is read. */
  let awaitingValue: string | undefined;
  /** The last word read, until what follows shows it does not name an operator. */
  let held: BareWord | undefined;

  for (const { 0: token, 1: closingQuote, index } of expression.matchAll(TOKEN)) {
    if (/^\s/.test(token)) continue;

    if (token.startsWith('[')) {
      const operator = held?.text ?? '';
      const start = held?.start ?? index;
      const closed = token.endsWith(']');
      const text = token.slice(1, closed ? -1 : undefined);
      held = undefined;
      if (operator === 'AREA') awaitingValue = text.trim();
      else if (!VALUE_MODIFIERS.has(operator)) awaitingValue = undefined;
      yield { kind: 'argument', operator, text, start, closed };
      continue;
    }

    if (held) {
      yield held;
      if (held.text !== 'NOT') awaitingValue = undefined;
      held = undefined;
    }
    const field = awaitingValue ?? groups.at(-1);
    if (token === '(') {
      groups.push(field);
      awaitingValue = undefined;
      yield { kind: 'delimiter', text: token, start: index };
    } else if (token.startsWith('"')) {
      awaitingValue = undefined;
      yield { kind: 'phrase', text: token, start: index, field, closed: closingQuote === '"' };
    } else if (/^[)\],]$/.test(token)) {
      if (token === ')') groups.pop();
      awaitingValue = undefined;
      yield { kind: 'delimiter', text: token, start: index };
    } else {
      held = { kind: 'word', text: token, start: index, field };
    }
  }
  if (held) yield held;
}

/** The expression with each bare word `isText` accepts put in double quotes where it stands. */
function quoteWords(expression: string, isText: (word: BareWord) => boolean): string {
  let quoted = '';
  let copied = 0;
  for (const part of readSyntax(expression)) {
    if (part.kind !== 'word' || !isText(part)) continue;
    quoted += `${expression.slice(copied, part.start)}"${part.text}"`;
    copied = part.start + part.text.length;
  }
  return quoted + expression.slice(copied);
}

/**
 * Quote each operator word that stands as an operand of a condition name, as in
 * `ALL(relapsed)` or `AML,ALL`, where upstream would read it as "every study"
 * instead of the disease (#242). Left bare are `AND`, `OR`, and `NOT`, which
 * join operands in a list as well, an operator with its `[…]`, and `MISSING` as
 * the value of a field, where it tests for one a study leaves empty.
 */
export function quoteOperatorWords(term: string): string {
  return quoteWords(
    term,
    ({ text, field }) =>
      OPERATOR_WORDS.has(text) &&
      !JOINING_WORDS.includes(text) &&
      !(text === 'MISSING' && field !== undefined),
  );
}

/** The names `AREA[]` takes for the sex a study enrolls, in lowercase. */
const SEX_FIELD_NAMES = new Set(['sex', 'gender', 'protocolsection.eligibilitymodule.sex']);

/**
 * Quote `ALL` where it is a value of the sex field. `ALL` is one of the three
 * values that field files, but bare, upstream reads it as "every study", so
 * `AREA[Sex]ALL` matched the male-only and female-only ones too (#242). The
 * field name is matched in any case, since its case is corrected later.
 */
export function quoteSexAll(expression: string): string {
  return quoteWords(
    expression,
    ({ text, field }) =>
      text === 'ALL' && field !== undefined && SEX_FIELD_NAMES.has(field.toLowerCase()),
  );
}

/** The names `AREA[]` takes for the site country field, in lowercase. */
const LOCATION_COUNTRY_FIELD_NAMES = new Set([
  'locationcountry',
  'location-country',
  'country',
  'protocolsection.contactslocationsmodule.locations.country',
]);

const HAS_COTE_DIVOIRE_STRAIGHT = /côte\s+d'ivoire/iu;
const COTE_WORD = /^côte$/iu;
const DIVOIRE_STRAIGHT = /^d'ivoire$/iu;
const DIVOIRE_CURLY = /^d\u2019ivoire$/iu;
const QUOTED_COTE_STRAIGHT = /^"côte\s+d'ivoire"$/iu;
const QUOTED_COTE_CURLY = /^"côte\s+d\u2019ivoire"$/iu;

const isLocationCountryField = (field: string | undefined): boolean =>
  field !== undefined && LOCATION_COUNTRY_FIELD_NAMES.has(field.toLowerCase());

const isWord = (part: SyntaxPart | undefined, text: string): boolean =>
  part?.kind === 'word' && part.text === text;

const isOrWord = (part: SyntaxPart | undefined): boolean => isWord(part, 'OR');

const isBareCurlyAt = (parts: readonly SyntaxPart[], index: number): boolean => {
  if (index < 0) return false;
  const first = parts[index];
  const second = parts[index + 1];
  return (
    first?.kind === 'word' &&
    second?.kind === 'word' &&
    COTE_WORD.test(first.text) &&
    DIVOIRE_CURLY.test(second.text)
  );
};

const isQuotedCurly = (part: SyntaxPart | undefined): boolean =>
  part?.kind === 'phrase' && QUOTED_COTE_CURLY.test(part.text);

/** Match a straight-apostrophe `Côte d'Ivoire` span (quoted phrase or bare two-word run) at `index`. */
function matchStraightAt(
  parts: readonly SyntaxPart[],
  index: number,
): { charEnd: number; charStart: number; field: string | undefined; spanEnd: number } | undefined {
  const part = parts[index];
  if (!part) return undefined;
  if (part.kind === 'phrase' && QUOTED_COTE_STRAIGHT.test(part.text)) {
    return {
      charStart: part.start,
      charEnd: part.start + part.text.length,
      spanEnd: index,
      field: part.field,
    };
  }
  const next = parts[index + 1];
  if (
    part.kind === 'word' &&
    next?.kind === 'word' &&
    COTE_WORD.test(part.text) &&
    DIVOIRE_STRAIGHT.test(next.text)
  ) {
    return {
      charStart: part.start,
      charEnd: next.start + next.text.length,
      spanEnd: index + 1,
      field: part.field,
    };
  }
  return undefined;
}

/**
 * Expand `Côte d'Ivoire` (case-insensitive, straight apostrophe) outside `[…]`
 * and outside `AREA[LocationCountry]` values to `(Côte d'Ivoire OR Côte d’Ivoire)`
 * when bare, and `("Côte d'Ivoire" OR "Côte d’Ivoire")` when it is the entire
 * quoted phrase (#258).
 *
 * ClinicalTrials.gov indexes `LocationCountry` for Côte d’Ivoire with a curly
 * U+2019 apostrophe (the only country with an apostrophe) while indexing prose
 * and facility names with straight `'`, so free-text `locationQuery` and `query`
 * need both spellings to reach all studies. `AREA[LocationCountry]` resolves
 * straight `'` itself, and longer quoted phrases stay untouched.
 *
 * When a caller replays an already-expanded `Côte d'Ivoire OR Côte d’Ivoire`
 * through `toIndexedText`, the curly arm arrives straightened as a duplicate
 * straight pair; recognizing that pair restores the curly arm without wrapping
 * again, keeping the full `toIndexedText` → `expandCoteDIvoire` pipeline
 * idempotent. Linear in the length of the expression.
 */
export function expandCoteDIvoire(expression: string): string {
  if (!HAS_COTE_DIVOIRE_STRAIGHT.test(expression)) return expression;

  const parts = [...readSyntax(expression)];
  const out: string[] = [];
  let copied = 0;
  let lastCurlySpanEnd = -1;

  for (let i = 0; i < parts.length; i++) {
    const match = matchStraightAt(parts, i);
    if (!match) continue;

    const spanStart = i;
    const { charStart, charEnd, spanEnd, field } = match;
    i = spanEnd;
    if (isLocationCountryField(field)) continue;

    const pairedRight =
      isOrWord(parts[spanEnd + 1]) &&
      (isQuotedCurly(parts[spanEnd + 2]) || isBareCurlyAt(parts, spanEnd + 2));
    const pairedLeft =
      isOrWord(parts[spanStart - 1]) &&
      (spanStart - 2 === lastCurlySpanEnd ||
        isQuotedCurly(parts[spanStart - 2]) ||
        isBareCurlyAt(parts, spanStart - 3));
    if (pairedRight || pairedLeft) continue;

    // A pair straightened by `toIndexedText` (`X OR X`) restores the curly right arm in place.
    const rightStraight = isOrWord(parts[spanEnd + 1])
      ? matchStraightAt(parts, spanEnd + 2)
      : undefined;
    if (rightStraight && !isLocationCountryField(rightStraight.field)) {
      const rightMatched = expression.slice(rightStraight.charStart, rightStraight.charEnd);
      out.push(
        expression.slice(copied, rightStraight.charStart),
        rightMatched.replaceAll("'", '\u2019'),
      );
      copied = rightStraight.charEnd;
      lastCurlySpanEnd = rightStraight.spanEnd;
      i = rightStraight.spanEnd;
      continue;
    }

    const matched = expression.slice(charStart, charEnd);
    out.push(
      expression.slice(copied, charStart),
      `(${matched} OR ${matched.replaceAll("'", '\u2019')})`,
    );
    copied = charEnd;
  }

  if (copied === 0) return expression;
  out.push(expression.slice(copied));
  return out.join('');
}

/**
 * What stands on one side of a comma: a whole operand, a gap where there is none
 * (an end of the text or of its group, or a joining word), or anything else,
 * beside which the comma stays.
 */
type CommaSide = 'gap' | 'operand' | 'text';

/** Whether a word is an operand upstream reads by itself, even in a run of others. */
const isOperandWord = (text: string): boolean => text === 'ALL' || text === 'MISSING';

/** The side before a comma. An operator still waiting for its value is no operand. */
function sideBefore(part: SyntaxPart | undefined): CommaSide {
  if (!part) return 'gap';
  switch (part.kind) {
    case 'phrase':
      return 'operand';
    case 'argument':
      return VALUE_OPERATORS.has(part.operator) ? 'operand' : 'text';
    case 'delimiter':
      if (part.text === ')') return 'operand';
      return part.text === '(' ? 'gap' : 'text';
    case 'word':
      if (JOINING_WORDS.includes(part.text)) return 'gap';
      return isOperandWord(part.text) ? 'operand' : 'text';
  }
}

/**
 * The side after a comma. `NOT` opens an operand, except after another `NOT`,
 * which it would cancel. A quote or bracket left open stays beside its comma,
 * for upstream to refuse as written.
 */
function sideAfter(part: SyntaxPart | undefined, before: SyntaxPart | undefined): CommaSide {
  if (!part) return 'gap';
  switch (part.kind) {
    case 'phrase':
      return part.closed ? 'operand' : 'text';
    case 'argument':
      return part.closed && BRACKET_OPERATORS.includes(part.operator) ? 'operand' : 'text';
    case 'delimiter':
      if (part.text === '(') return 'operand';
      return part.text === ')' ? 'gap' : 'text';
    case 'word':
      if (part.text === 'NOT') return isWord(before, 'NOT') ? 'gap' : 'operand';
      if (JOINING_WORDS.includes(part.text)) return 'gap';
      return isOperandWord(part.text) ? 'operand' : 'text';
  }
}

/** What a comma between two parts is sent as, or `undefined` where it stays. */
function commaLink(
  before: SyntaxPart | undefined,
  after: SyntaxPart | undefined,
): string | undefined {
  const sides = [sideBefore(before), sideAfter(after, before)];
  if (sides.includes('text') || !sides.includes('operand')) return;
  if (!sides.includes('gap')) return ' AND ';
  return (sides[0] === 'gap' ? before : after)?.kind === 'word' ? ' ' : '';
}

/**
 * Send the commas that have no bare word beside them as the `AND` they mean
 * (#265). Upstream passes over a comma in a run of words, but by itself, between
 * two quoted phrases or groups or after `RANGE[…]`, it is a term that matches
 * nothing: `"diabetes", "obesity"` finds no study.
 *
 * Commas in a row count as one. They become ` AND ` between two operands and
 * before `NOT`, and go where an operand is on one side only: beside a joining
 * word, just inside a parenthesis, and at an end of the text. With an operand on
 * neither side they stay, since `"diabetes" OR,` finds the diabetes studies and
 * upstream refuses `"diabetes" OR`. `AND` binds as the comma does, so what is
 * around it keeps its grouping.
 *
 * Run it after every pass that reads commas as separators or can leave a phrase
 * or a group beside one. Its own answer comes back unchanged. Linear in the
 * length of the expression.
 */
export function joinOperands(expression: string): string {
  if (!expression.includes(',')) return expression;
  let joined = '';
  let copied = 0;
  let before: SyntaxPart | undefined;
  /** Where the commas since `before` start. */
  let commaStart: number | undefined;
  for (const part of [...readSyntax(expression), undefined]) {
    if (part?.kind === 'delimiter' && part.text === ',') {
      commaStart ??= part.start;
      continue;
    }
    const link = commaStart === undefined ? undefined : commaLink(before, part);
    if (link !== undefined) {
      joined += expression.slice(copied, commaStart).trimEnd() + link;
      copied = part?.start ?? expression.length;
    }
    before = part;
    commaStart = undefined;
  }
  return joined + expression.slice(copied);
}

/** A `RANGE[]` bound written `yyyy-MM`, `yyyy-MM-dd`, `MM/yyyy`, or `MM/dd/yyyy`. */
const DATE_BOUND = /^(?:(\d{4})-(\d{1,2})(?:-(\d{1,2}))?|(\d{1,2})\/(?:(\d{1,2})\/)?(\d{4}))$/;

/**
 * Whether a bound is a date no calendar has. Upstream rolls one in a lower bound
 * over to a later date and fails on one in an upper bound. A day its month does
 * not have is judged in the lower bound only: upstream reads it in an upper one
 * as the month's last day, which is what `RANGE[2024-04-01, 2024-04-31]` means.
 * A month or day of `00` stands for the whole year or month, in either bound.
 */
function isImpossibleDate(bound: string, isLower: boolean): boolean {
  const parts = DATE_BOUND.exec(bound);
  if (!parts) return false;
  const [, isoYear, isoMonth, isoDay, slashMonth, slashDay, slashYear] = parts;
  const month = Number(isoMonth ?? slashMonth);
  const day = Number(isoDay ?? slashDay ?? 0);
  if (month > 12 || day > 31) return true;
  // Day 0 of the next month is the last day of this one.
  const lastDay = new Date(Date.UTC(Number(isoYear ?? slashYear), month, 0)).getUTCDate();
  return isLower && month > 0 && day > lastDay;
}

/**
 * The first date in a `RANGE[]` that no calendar has, as written, or `undefined`
 * (#246). Judged by shape alone: no valid number or age is written like one of
 * the four date forms. Quoted text is not looked at, and neither is a bound
 * upstream refuses by itself, such as a two-digit year.
 */
export function firstImpossibleDate(expression: string): string | undefined {
  for (const part of readSyntax(expression)) {
    if (part.kind !== 'argument' || part.operator !== 'RANGE') continue;
    const [lower = '', upper = ''] = part.text.split(',', 2).map((bound) => bound.trim());
    if (isImpossibleDate(lower, true)) return lower;
    if (isImpossibleDate(upper, false)) return upper;
  }
  return undefined;
}

/**
 * Whether `text` holds a comma whose side — before, between, or after — is
 * empty once whitespace is trimmed. Linear in the length of `text`.
 */
function hasBlankCommaSide(text: string): boolean {
  let comma = text.indexOf(',');
  if (comma === -1) return false;
  let start = 0;
  while (true) {
    if (text.slice(start, comma).trim() === '') return true;
    start = comma + 1;
    comma = text.indexOf(',', start);
    if (comma === -1) return text.slice(start).trim() === '';
  }
}

/**
 * The first closed `RANGE[…]` outside quotes that carries a comma with an empty
 * trimmed side (`RANGE[2015-01-01,]`, `RANGE[,2015-01-01]`, `RANGE[,]`,
 * `RANGE[ , ]`), or `undefined` (#261). Unclosed brackets (`RANGE[2015-01-01,`)
 * are left to ClinicalTrials.gov rather than misreported as a blank range side.
 * Linear in the length of the expression.
 */
export function firstBlankRangeSide(expression: string): string | undefined {
  for (const part of readSyntax(expression)) {
    if (part.kind !== 'argument' || part.operator !== 'RANGE' || !part.closed) continue;
    if (hasBlankCommaSide(part.text)) return `RANGE[${part.text}]`;
  }
  return undefined;
}
