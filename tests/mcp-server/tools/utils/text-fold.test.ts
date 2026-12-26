/**
 * @fileoverview Tests for the accent fold and the word split its callers share.
 * Each caller's own suite proves its wiring only.
 * @module tests/mcp-server/tools/utils/text-fold
 */

import { describe, expect, it } from 'vitest';
import { singularOf, unaccentLatin, wordsOf } from '@/mcp-server/tools/utils/text-fold.js';
import { expectLinearGrowth, LINE_BREAK_SHAPES } from '../../../helpers/cpu-timing.js';

describe('unaccentLatin (#244)', () => {
  it.each([
    ['Sjögren', 'Sjogren'],
    ['Sjo\u0308gren', 'Sjogren'],
    ['Sjøgren', 'Sjogren'],
    ['MÉNIÈRE', 'MENIERE'],
    ['Łódź', 'Lodz'],
    ['Gießen', 'Giessen'],
    ['GIEẞEN', 'GIESSEN'],
    ['Næstved Ærø', 'Naestved AEro'],
    ['Sacré-Cœur Œ', 'Sacre-Coeur OE'],
    ['Đà Nẵng', 'Da Nang'],
    ['Guðmundsson Þór', 'Gudmundsson THor'],
    ['Għargħur', 'Gharghur'],
    ['ıstanbul', 'istanbul'],
    ['ǿ', 'o'],
    ['e\u0323\u0301x', 'ex'],
  ])('takes the accents off %j', (text, expected) => {
    expect(unaccentLatin(text)).toBe(expected);
  });

  it.each([
    'Parkinson’s disease, stage II (early)',
    'Sjoegren',
    'Άλφα',
    'が',
    'हिन्दी',
    '한국',
    'й',
    '\u0301',
    '',
  ])('leaves %j as written', (text) => {
    expect(unaccentLatin(text)).toBe(text);
  });
});

/** Each word of `text` as `base`, or `base|full` for a possessive. */
const spelled = (text: string) =>
  wordsOf(text).map(({ base, full }) => (base === full ? base : `${base}|${full}`));

describe('wordsOf (#245, #251)', () => {
  it.each([
    ['Type 2 Diabetes', ['type', '2', 'diabetes']],
    ['Guillain-Barré syndrome', ['guillain', 'barre', 'syndrome']],
    ['E.coli', ['e', 'coli']],
    ['HER2+ breast\u00a0cancer', ['her2', 'breast', 'cancer']],
    ['糖尿病', ['糖尿病']],
    ['हिन्दी', ['हिन्दी']],
    ['+ / -', []],
    ['', []],
  ])('splits %j', (text, words) => {
    expect(spelled(text)).toEqual(words);
  });

  it.each(["'", '’', '‘', 'ʼ', 'ʻ', '´', '′', '＇', '&#39;'])(
    'gives a possessive written with %j both spellings',
    (mark) => {
      expect(spelled(`Parkinson${mark}s disease`)).toEqual(['parkinson|parkinsons', 'disease']);
      expect(spelled(`SJÖGREN${mark}S`)).toEqual(['sjogren|sjogrens']);
    },
  );

  it('reads an apostrophe anywhere else as a break', () => {
    expect(spelled("Graves' disease")).toEqual(['graves', 'disease']);
    expect(spelled("L'Aquila")).toEqual(['l', 'aquila']);
    expect(spelled("Crohn'sche")).toEqual(['crohn', 'sche']);
  });

  it('takes no other trailing s off', () => {
    expect(spelled('Downs Diabetes')).toEqual(['downs', 'diabetes']);
  });

  it.each([
    ['β-thalassemia', ['beta', 'thalassemia']],
    ['Β-Thalassemia', ['beta', 'thalassemia']],
    ['TGF β', ['tgf', 'beta']],
    ['µ-opioid', ['mu', 'opioid']],
    ['μ-opioid', ['mu', 'opioid']],
    ['𝛼 chain', ['alpha', 'chain']],
    ['ς', ['sigma']],
    // Joined to other letters it is part of a word, not a name.
    ['IFNβ', ['ifnβ']],
    ['αβ', ['αβ']],
  ])('reads a lone Greek letter in %j as its name', (text, words) => {
    expect(spelled(text)).toEqual(words);
  });
});

describe('singularOf (#255, #260, #263)', () => {
  it.each([
    // Regular -s plurals (stem >= 4).
    ['burns', 'burn'],
    ['migraines', 'migraine'],
    ['stones', 'stone'],
    ['seizures', 'seizure'],
    ['ulcers', 'ulcer'],
    ['fractures', 'fracture'],
    ['tumors', 'tumor'],
    ['oedemas', 'oedema'],
    ['edemas', 'edema'],
    ['hemorrhages', 'hemorrhage'],
    ['downs', 'down'],
    // -aches and the -uses of a word in -use strip -s only (not -es).
    ['aches', 'ache'],
    ['headaches', 'headache'],
    ['backaches', 'backache'],
    ['stomachaches', 'stomachache'],
    ['abuses', 'abuse'],
    ['bruises', 'bruise'],
    ['overdoses', 'overdose'],
    ['doses', 'dose'],
    // Consonant + -ies (len >= 6) -> -y.
    ['allergies', 'allergy'],
    ['injuries', 'injury'],
    ['bodies', 'body'],
    ['babies', 'baby'],
    ['biopsies', 'biopsy'],
    ['therapies', 'therapy'],
    ['deficiencies', 'deficiency'],
    // Sibilant -es (len >= 6) -> strip -es.
    ['abscesses', 'abscess'],
    ['masses', 'mass'],
    ['illnesses', 'illness'],
    ['rashes', 'rash'],
    ['flushes', 'flush'],
    ['reflexes', 'reflex'],
    ['buzzes', 'buzz'],
    ['itches', 'itch'],
    ['patches', 'patch'],
    ['twitches', 'twitch'],
    ['branches', 'branch'],
    ['arches', 'arch'],
    ['belches', 'belch'],
    // One -z- before -es belongs to the stem, two take -es (#263).
    ['bruizes', 'bruize'],
    ['sneezes', 'sneeze'],
    ['wheezes', 'wheeze'],
    ['seizes', 'seize'],
    // Nouns in -sis (#263).
    ['metastases', 'metastasis'],
    ['cholestases', 'cholestasis'],
    ['urolithiases', 'urolithiasis'],
    ['crises', 'crisis'],
    ['diagnoses', 'diagnosis'],
    ['stenoses', 'stenosis'],
    ['acidoses', 'acidosis'],
    ['prostheses', 'prosthesis'],
    ['analyses', 'analysis'],
    ['lyses', 'lysis'],
    ['ecchymoses', 'ecchymosis'],
    ['sepses', 'sepsis'],
    ['urosepses', 'urosepsis'],
    ['atelectases', 'atelectasis'],
    ['bronchiectases', 'bronchiectasis'],
    ['gastroschises', 'gastroschisis'],
    ['onychoclases', 'onychoclasis'],
    ['dermatochalases', 'dermatochalasis'],
    // And in -xis.
    ['epistaxes', 'epistaxis'],
    ['anaphylaxes', 'anaphylaxis'],
    ['trichorrhexes', 'trichorrhexis'],
    // Nouns in -us.
    ['viruses', 'virus'],
    ['cytomegaloviruses', 'cytomegalovirus'],
    ['sinuses', 'sinus'],
    ['boluses', 'bolus'],
    ['anuses', 'anus'],
    // Words in -se that end like them.
    ['noses', 'nose'],
    ['underdoses', 'underdose'],
    ['purposes', 'purpose'],
    ['cheeses', 'cheese'],
    ['diseases', 'disease'],
    ['bases', 'base'],
    ['transaminases', 'transaminase'],
    ['elastases', 'elastase'],
    ['releases', 'release'],
    ['exercises', 'exercise'],
    ['noises', 'noise'],
    ['responses', 'response'],
    ['relapses', 'relapse'],
    ['synapses', 'synapse'],
    ['phosphatases', 'phosphatase'],
    ['lactases', 'lactase'],
    ['catalases', 'catalase'],
    ['causes', 'cause'],
    ['menopauses', 'menopause'],
    ['spouses', 'spouse'],
    ['misuses', 'misuse'],
    ['overuses', 'overuse'],
    ['disuses', 'disuse'],
    ['relaxes', 'relax'],
    // Len-5 -ies / sibilant -es stay >= 4 chars by stripping -s only.
    ['flies', 'flie'],
    ['boxes', 'boxe'],
    ['ashes', 'ashe'],
    // Vowel + -ies strips -s only.
    ['boies', 'boie'],
  ])('folds regular plural %j to %j', (plural, singular) => {
    expect(singularOf(plural)).toBe(singular);
    expect(singularOf(singular)).toBe(singular);
  });

  it.each([
    // Short words (< 5 chars): 4-letter acronyms and 3-char stems stay intact.
    '',
    's',
    'as',
    'gas',
    'aids',
    'sars',
    'pots',
    'ards',
    'pcos',
    'ears',
    'arms',
    'lips',
    'eyes',
    'dies',
    // Non-s words.
    'burn',
    'allergy',
    'rash',
    'headache',
    'seizure',
    // Singular -ss, -is, -us words.
    'abscess',
    'stress',
    'loss',
    'mass',
    'dizziness',
    'sepsis',
    'pancreatitis',
    'thrombosis',
    'fibrosis',
    'metastasis',
    'psoriasis',
    'cirrhosis',
    'lupus',
    'virus',
    'sinus',
    'mellitus',
    'venous',
    'fetus',
    // Non-plural -s words.
    'ascites',
    'caries',
    'diabetes',
    'erysipelas',
    'facies',
    'faeces',
    'feces',
    'herpes',
    'measles',
    'meninges',
    'menses',
    'mumps',
    'pancreas',
    'psoas',
    'rabies',
    'rickets',
    'scabies',
    'series',
    'shingles',
    'species',
    'varices',
    'vertices',
  ])('leaves %j unchanged', (word) => {
    expect(singularOf(word)).toBe(word);
  });
});

describe('stays linear on caller-sized text', { timeout: 0 }, () => {
  const shapes: ReadonlyArray<[name: string, shape: (n: number) => string]> = [
    ...LINE_BREAK_SHAPES,
    ['one letter carrying every mark', (n) => `a${'\u0301\u0323'.repeat(n / 2)}`],
    ['marks after no letter', (n) => '\u0301\u0323'.repeat(n / 2)],
    ['accented letters', (n) => 'éø'.repeat(n / 2)],
    ['possessives', (n) => "x's ".repeat(n / 4)],
    ['one long word', (n) => `${'x'.repeat(n)}'`],
    ['unfinished entities', (n) => '&#39'.repeat(n / 4)],
    ['long plural word ending in -ies', (n) => `${'b'.repeat(n)}ies`],
    ['long plural word ending in -tches', (n) => `${'a'.repeat(n)}tches`],
    ['repeated -ies suffix', (n) => 'ies'.repeat(n / 3)],
  ];
  it.each(shapes)('unaccentLatin: %s', (_name, shape) => {
    expectLinearGrowth(unaccentLatin, shape);
  });
  it.each(shapes)('wordsOf: %s', (_name, shape) => {
    expectLinearGrowth(wordsOf, shape);
  });
  it.each(shapes)('singularOf: %s', (_name, shape) => {
    expectLinearGrowth(singularOf, shape);
  });
});
