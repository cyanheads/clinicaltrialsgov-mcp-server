/**
 * @fileoverview One reading of ClinicalTrials.gov's query syntax (Essie), shared
 * by the checks and corrections a tool makes before it sends an expression:
 * operator words a caller meant as text, `ALL` as a value of the sex field, and
 * dates in `RANGE[]` that no calendar has.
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

/** A word outside quotes and brackets that is not an operator's name before its `[…]`. */
interface BareWord {
  /** The `AREA[]` field it is a value of, directly or inside the field's group. */
  field: string | undefined;
  kind: 'word';
  start: number;
  text: string;
}

/** What an operator's `[…]` holds. */
interface OperatorArgument {
  kind: 'argument';
  /** The word before the bracket, or `''` where none stands there. */
  operator: string;
  text: string;
}

/**
 * A quoted phrase, a `[…]`, one delimiter, a run of spaces, or a word. An
 * unclosed phrase or bracket runs to the end of the text, so every character is
 * read once. A backslash shields the character after it.
 */
const TOKEN =
  /"[^"\\]*(?:\\[\s\S][^"\\]*)*"?|\[[^\]]*\]?|[()\],]|\s+|(?:\\[\s\S]?|[^\\"()[\],\s])+/gu;

/**
 * Read an expression into its bare words and operator arguments, in order.
 *
 * A field reaches its value across spaces, `NOT`, and the operators that modify
 * a value (`AREA[Sex]COVERAGE[FullMatch]ALL`), and into a group, whose every
 * operand is then a value of it. It ends at its first operand or a comma:
 * upstream reads the `ALL` of `AREA[Sex]FEMALE ALL` as a term of its own.
 * Linear in the length of the text.
 */
function* readSyntax(expression: string): Generator<BareWord | OperatorArgument> {
  /** For each open `(`, the field its operands are values of. */
  const groups: (string | undefined)[] = [];
  /** The field named last, until its value is read. */
  let awaitingValue: string | undefined;
  /** The last word read, until what follows shows it does not name an operator. */
  let held: BareWord | undefined;

  for (const { 0: token, index } of expression.matchAll(TOKEN)) {
    if (/^\s/.test(token)) continue;

    if (token.startsWith('[')) {
      const operator = held?.text ?? '';
      const text = token.slice(1, token.endsWith(']') ? -1 : undefined);
      held = undefined;
      if (operator === 'AREA') awaitingValue = text.trim();
      else if (!VALUE_MODIFIERS.has(operator)) awaitingValue = undefined;
      yield { kind: 'argument', operator, text };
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
    } else if (/^[)\],"]/.test(token)) {
      if (token === ')') groups.pop();
      awaitingValue = undefined;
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
