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
    ['Downs syndrome', 'Down syndrome'],
    // Regular plurals and singulars, either way round (#260).
    ['seizures', 'Seizure'],
    ['headaches', 'Headache'],
    ['backaches', 'Backache'],
    ['stomachaches', 'Stomachache'],
    ['ulcers', 'Duodenal ulcer'],
    ['fractures', 'Ankle fracture'],
    ['fractures', 'Multiple fractures'],
    ['stones', 'Bile duct stone'],
    ['allergies', 'Allergy'],
    ['allergy', 'Allergies'],
    ['kidney injuries', 'Acute kidney injury'],
    ['kidney injury', 'Multiple kidney injuries'],
    ['rashes', 'Rash'],
    ['rash', 'Rashes'],
    ['abscesses', 'Abscess'],
    ['abscess', 'Abscesses'],
    // A plural's singular may still end a longer word (#263).
    ['cysts', 'Ovarian cyst'],
    ['aches', 'Headache'],
    ['stones', 'Gallstone'],
    ['chills', 'Chills (non-serious)'],
    // `-zes` and `-ises` plurals, whatever the British fold does to the `s` (#263).
    ['bruises', 'Bruise'],
    ['bruise', 'Bruises'],
    ['wheezes', 'Expiratory wheeze'],
    ['sneezes', 'Sneeze'],
    // Nouns in `-sis`, which the registry files in both numbers (#263).
    ['crises', 'Hypertensive crisis'],
    ['crisis', 'Hypertensive crises'],
    ['epistaxes', 'Epistaxis'],
    ['sepses', 'Neutropenic sepsis'],
    ['metastasis', 'Metastases to bone'],
    ['metastases', 'Hepatic metastasis'],
    ['metabolic acidoses', 'Metabolic acidosis'],
    ['haemolyses', 'Hemolysis'],
    ['overdoses', 'Accidental overdose'],
    ['viruses', 'Respiratory syncytial virus infection'],
    ['elastases', 'Pancreatic elastase decreased'],
    // A stem that ends in `s` is no plural, and still crosses the two spellings (#263).
    ['hemolys', 'Intravascular haemolysis'],
    ['haemolys', 'Hemolysis'],
    ['paresthes', 'Paraesthesia oral'],
    ['anaesthes', 'Anesthesia'],
    // British spelling combined with plural or multi-word (#257, #260).
    ['haemorrhages', 'gastric hemorrhage'],
    ['haemorrhages', 'Thalamus haemorrhage'],
    ['gastric haemorrhages', 'gastric hemorrhage'],
    ['tumours', 'Tumor lysis syndrome'],
    ['oedemas', 'Pulmonary oedema'],
    ['oedemas', 'Pulmonary edema'],
    ['oedema', 'Pulmonary oedemas'],
    ['acute haem', 'Acute hemorrhage'],
    ['acute haem', 'Acute haematoma'],
    // Non-plural -s words still match themselves (#260).
    ['sepsis', 'Sepsis'],
    ['diabetes', 'Diabetes mellitus'],
    ['herpes', 'Herpes zoster'],
    ['faeces', 'Feces'],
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
    ['sepsis', 'Septic shock'],
    ['diabetes', 'Diabetic ketoacidosis'],
    ['herpes', 'Herpetic keratitis'],
    ['pancreatitis', 'Pancreatic mass'],
    ['pancreas', 'Pancreatitis'],
    ['varices', 'Varicella'],
    ['meninges', 'Meningeal'],
    ['series', 'Misery'],
    ['AIDS', 'Hearing aid'],
    ['gas', 'Gastric hemorrhage'],
    ['ears', 'Early'],
    ['ears', 'Heart'],
    ['arms', 'Pharmacology'],
    ['lips', 'Lipid'],
    ['acute haem', 'Acute chemotherapy'],
    // The singular of a plural entry ends at a word's edge (#263).
    ['chills', 'Achilles tendon injury, surgical repair'],
    ['cysts', 'Cystitis'],
    ['cysts', 'Cholecystitis'],
    ['hives', 'Shivering'],
    ['scars', 'Scarlet fever'],
    ['scars', 'Miscarriage'],
    ['clots', 'Clotting time prolonged'],
    ['ulcers', 'Colitis ulcerative'],
    ['ulcers', 'Oesophagitis ulcerative'],
    ['skin ulcers', 'Skin ulceration'],
    ['tumours', 'Tumorous growth'],
    ['bruises', 'Bruised ribs'],
    ['haems', 'Haematoma'],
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

  it('looks for the stem anywhere when the entry is not a plural', () => {
    expect(matches('ulcer', 'Colitis ulcerative')).toBe(true);
    expect(matches('cyst', 'Cystitis')).toBe(true);
    // A plural that is not the last word leaves the last word's end open.
    expect(matches('burns inf', 'Burn infection')).toBe(true);
  });

  it('anchors a shortened 3-char American spelling at word start, blocking mid-word hits (#251, #257)', () => {
    // NCT00913133 haem*/hem* terms all match `haem`.
    for (const term of [
      'haematoma',
      'gastric hemorrhage',
      'hematemesis',
      'rectal hemorrhage',
      'splenic hematoma',
      'subdural hematoma',
      'vaginal hemorrhage',
      'Haemorrhage',
      'Hemorrhage',
    ]) {
      expect(matches('haem', term), `haem -> ${term}`).toBe(true);
    }
    for (const term of ['Chemotherapy', 'Chemical peritonitis', 'Erythema', 'Ischemia']) {
      expect(matches('haem', term), `haem -/-> ${term}`).toBe(false);
    }

    expect(matches('faec', 'Faecaloma')).toBe(true);
    expect(matches('faec', 'Fecaloma')).toBe(true);
    expect(matches('faec', 'Infection')).toBe(false);

    expect(matches('oede', 'Pulmonary oedema')).toBe(true);
    expect(matches('oede', 'Pulmonary edema')).toBe(true);
    // Mid-word `ede` (without literal `oede`, which appears verbatim in `Angioedema`) stays rejected.
    expect(matches('oede', 'Lymphedema')).toBe(false);
    expect(matches('oede', 'Papilledema')).toBe(false);

    expect(matches('oeso', 'Oesophagitis')).toBe(true);
    expect(matches('oeso', 'Esophagitis')).toBe(true);
    // Mid-word `eso` (without literal `oeso`, which appears verbatim in `Gastroesophageal`) stays rejected.
    expect(matches('oeso', 'Mesothelioma')).toBe(false);
    expect(matches('oeso', 'Resorption')).toBe(false);

    expect(matches('paed', 'Paediatric')).toBe(true);
    expect(matches('paed', 'Pediatric')).toBe(true);
    expect(matches('paed', 'Impeded')).toBe(false);

    expect(matches('foet', 'Foetal')).toBe(true);
    expect(matches('foet', 'Fetal')).toBe(true);
    expect(matches('foet', 'Safety')).toBe(false);

    expect(matches('oest', 'Oestrogen')).toBe(true);
    expect(matches('oest', 'Estrogen')).toBe(true);
    expect(matches('oest', 'Chest pain')).toBe(false);
    expect(matches('oest', 'Cardiac arrest')).toBe(false);
    expect(matches('oest', 'Gastrointestinal')).toBe(false);

    // Multi-word entry starting with a shortened 4->3 British prefix anchors at word start too.
    expect(matches('haem stroke', 'Hem stroke')).toBe(true);
    expect(matches('haem stroke', 'Chem stroke')).toBe(false);
  });

  it('keeps raw <= 3-char entries, <= 3-char possessive bases, and 2-char double-shortenings whole-word (#257)', () => {
    expect(matches('hem', 'Hem disorder')).toBe(true);
    expect(matches('hem', 'Hemorrhage')).toBe(false);
    expect(matches('hem', 'Haemorrhage')).toBe(false);
    expect(matches('hem-', 'Hemorrhage')).toBe(false);

    expect(matches("ear's", 'Ear pain')).toBe(true);
    expect(matches("ear's", 'Early')).toBe(false);
    expect(matches("lip's", 'Lip swelling')).toBe(true);
    expect(matches("lip's", 'Lipid')).toBe(false);

    expect(matches('aeoe', 'EE')).toBe(true);
    expect(matches('aeoe', 'EEG')).toBe(false);
    expect(matches('aeoe', 'Eel')).toBe(false);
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
    ['regular plurals', (n) => 'haemorrhages allergies abscesses '.repeat(n / 33)],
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
