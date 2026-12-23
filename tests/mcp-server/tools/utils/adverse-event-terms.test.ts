/**
 * @fileoverview Tests for the adverseEventTerm match: spellings, word edges, and
 * which entries a text matched. The results tool's own suite proves its wiring.
 * @module tests/mcp-server/tools/utils/adverse-event-terms
 */

import { describe, expect, it } from 'vitest';
import {
  eventTermMatcher,
  hasMatchableText,
} from '@/mcp-server/tools/utils/adverse-event-terms.js';
import { expectLinearGrowth, LINE_BREAK_SHAPES } from '../../../helpers/cpu-timing.js';

/** Whether one entry matches one registry text. */
const matches = (entry: string, text: string) => eventTermMatcher([entry])(text).length > 0;

describe('eventTermMatcher (#251)', () => {
  it.each([
    ['pancreatitis', 'Pancreatitis acute'],
    ['PANCREATITIS', 'Obstructive pancreatitis'],
    ['pancreatitis acute', 'Pancreatitis acute'],
    // Part of a word.
    ['gastro', 'Gastroenteritis'],
    ['cytopenia', 'Thrombocytopenia'],
    ['edema', 'Angioedema'],
    // British and American spellings, either way round.
    ['diarrhea', 'Diarrhoea'],
    ['diarrhoea', 'Diarrhea'],
    ['hemorrhage', 'Thalamus haemorrhage'],
    ['haemorrhage', 'Hemorrhage intracranial'],
    ['edema', 'Oedema peripheral'],
    ['tumor', 'Ovarian germ cell endodermal sinus tumour stage i'],
    ['tumour lysis syndrome', 'Tumor lysis syndrome'],
    ['necrotizing fasciitis', 'Necrotising Fasciitis'],
    ['generalised', 'Generalized pruritus'],
    ['behavior', 'Self-destructive behaviour'],
    ['hem disorder', 'Haem disorder'],
    // Possessives, with either apostrophe or none.
    ['Crohn disease', "Crohn's disease"],
    ['Crohns disease', 'Crohn’s disease'],
    ["Crohn's disease", 'Crohn disease'],
    ["Crohn's disease", 'CROHNS DISEASE'],
    // Accents and punctuation.
    ['Guillain Barre', 'Guillain-Barré syndrome'],
    ['Sjögren', "Sjogren's syndrome"],
    ['protein creatinine ratio', 'Urine protein/creatinine ratio increased'],
    ['neoplasms benign, malignant', 'Neoplasms benign, malignant and unspecified'],
    ['β thalassaemia', 'Beta-thalassemia'],
  ])('%j finds %j', (entry, text) => {
    expect(matches(entry, text)).toBe(true);
  });

  it.each([
    ['heart attack', 'Myocardial infarction'],
    ['pancreatitis acute', 'Acute pancreatitis'],
    ['covid19', 'COVID-19'],
    ['Downs syndrome', 'Down syndrome'],
    ['pancreatitis', ''],
    ['pancreatitis', '†'],
  ])('%j does not find %j', (entry, text) => {
    expect(matches(entry, text)).toBe(false);
  });

  it('matches an entry of three characters or fewer on whole words only', () => {
    expect(matches('MI', 'Anaemia')).toBe(false);
    expect(matches('MI', 'Acute MI')).toBe(true);
    expect(matches('mi', 'MI (acute)')).toBe(true);
    expect(matches('PE', 'Peripheral oedema')).toBe(false);
    expect(matches('ALT', 'Asphalt burn')).toBe(false);
    expect(matches('ALT', 'ALT increased')).toBe(true);
    expect(matches('A.', 'Hepatitis A')).toBe(true);
    // One character more is matched inside words.
    expect(matches('naem', 'Anaemia')).toBe(true);
  });

  it.each([
    ['E. coli', 'Infective colitis', 'E. coli sepsis'],
    ['A fib', 'Tibia fibula fracture', 'A-fib'],
    ['GI bleed', 'Ophthalmologi bleed', 'Upper GI bleeding'],
    ['hepatitis A', 'Hepatitis acute', 'Hepatitis A'],
    ['acute MI', 'Acute migraine', 'Acute MI'],
    ['breast cancer stage I', 'Breast cancer stage II', 'Breast cancer stage I'],
    ['protein C', 'Urine protein/creatinine ratio increased', 'Protein C deficiency'],
  ])(
    'matches a first or last word of one or two characters whole: %j does not find %j but finds %j',
    (entry, other, own) => {
      expect(matches(entry, other)).toBe(false);
      expect(matches(entry, own)).toBe(true);
    },
  );

  it.each([
    ['dry eye', 'Dry eyes'],
    ['myocardial inf', 'Myocardial infarction'],
  ])('still finds a longer last word inside another: %j finds %j', (entry, text) => {
    expect(matches(entry, text)).toBe(true);
  });

  it('judges the length on each spelling, so a digraph read as one letter adds no stray match', () => {
    expect(matches('faec', 'Faecaloma')).toBe(true);
    expect(matches('faec', 'Infection')).toBe(false);
    expect(matches('haem', 'Haemorrhage')).toBe(true);
    expect(matches('haem', 'Chemotherapy')).toBe(false);
  });

  it.each([
    ['AE', 'Hepatitis E'],
    ['OE', 'Recurrent E. coli Infection'],
    ['TE', 'Toe amputation'],
    ['toe', 'TE fistula'],
    ['AED', 'EHR-identified ED or hospital care'],
    ['our', 'Stroke or aphasia'],
  ])(
    'keeps the spelling of a word of three letters or fewer: %j does not find %j',
    (entry, text) => {
      expect(matches(entry, text)).toBe(false);
    },
  );

  it('names every entry a text matches, in the order given', () => {
    const matcher = eventTermMatcher(['acute', 'heart attack', 'pancreatitis', 'gastro']);
    expect(matcher('Pancreatitis acute')).toEqual(['acute', 'pancreatitis']);
    expect(matcher('Gastroenteritis')).toEqual(['gastro']);
    expect(matcher('Headache')).toEqual([]);
    // The same text again, as another study reports it.
    expect(matcher('Pancreatitis acute')).toEqual(['acute', 'pancreatitis']);
  });

  it('matches nothing in a text the record leaves out', () => {
    expect(eventTermMatcher(['undefined', 'unspecified'])(undefined)).toEqual([]);
  });
});

describe('hasMatchableText (#251)', () => {
  it.each(['pancreatitis', 'MI', '5', '%5', 'β', '糖尿病', "'s"])('accepts %j', (entry) => {
    expect(hasMatchableText(entry)).toBe(true);
  });

  it.each(['', ' ', '%', '+/-', '†', '\u200b', '\u0301', '&#39;', '’'])('refuses %j', (entry) => {
    expect(hasMatchableText(entry)).toBe(false);
  });
});

describe('stays linear on long text', { timeout: 0 }, () => {
  const shapes: ReadonlyArray<[name: string, shape: (n: number) => string]> = [
    ...LINE_BREAK_SHAPES,
    ['digraphs in one word', (n) => 'aeoe'.repeat(n / 4)],
    ['-our- and -is- in one word', (n) => 'ourisaisi'.repeat(n / 9)],
    ['short words', (n) => 'toe '.repeat(n / 4)],
    ['possessives', (n) => "x's ".repeat(n / 4)],
    ['one letter carrying every mark', (n) => `a${'\u0301\u0323'.repeat(n / 2)}`],
    ['no word at all', (n) => '%'.repeat(n)],
  ];
  it.each(shapes)('as an entry: %s', (_name, shape) => {
    expectLinearGrowth((entry) => eventTermMatcher([entry])('Pancreatitis acute'), shape);
  });
  it.each(shapes)('as a registry text: %s', (_name, shape) => {
    expectLinearGrowth((text) => eventTermMatcher(['pancreatitis', 'MI'])(text), shape);
  });
  it.each(shapes)('as a blank check: %s', (_name, shape) => {
    expectLinearGrowth(hasMatchableText, shape);
  });
});
