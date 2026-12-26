/**
 * @fileoverview Tests for the score candidates are ranked by.
 * @module tests/mcp-server/tools/utils/condition-match
 */

import { describe, expect, it } from 'vitest';
import { conditionMatchScore } from '@/mcp-server/tools/utils/condition-match.js';
import { expectLinearGrowth, LINE_BREAK_SHAPES } from '../../../helpers/cpu-timing.js';

describe('conditionMatchScore (#79 lexical condition re-rank)', () => {
  it('scores a quoted requested condition as its bare form', () => {
    expect(conditionMatchScore(['ALS'], ['"ALS"'])).toBe(3);
    expect(conditionMatchScore(['Type 2 Diabetes'], ['"Type 2 Diabetes"'])).toBe(3);
    expect(conditionMatchScore(['Type 2 Diabetes'], [' "Type 2 Diabetes" '])).toBe(3);
  });

  it('scores an exact match tier 3, including single-word requests', () => {
    expect(conditionMatchScore(['Type 2 Diabetes'], ['Type 2 Diabetes'])).toBe(3);
    expect(conditionMatchScore(['Hypertension'], ['Hypertension'])).toBe(3);
  });

  it('scores a multi-word subtype tier 2 regardless of word order', () => {
    expect(conditionMatchScore(['Type 2 Diabetes Mellitus'], ['Type 2 Diabetes'])).toBe(2);
    expect(conditionMatchScore(['Diabetes Mellitus, Type 2'], ['Type 2 Diabetes'])).toBe(2);
    // Both word-order variants land in the SAME tier — the word-order fix.
    expect(conditionMatchScore(['Type 2 Diabetes Mellitus'], ['Type 2 Diabetes'])).toBe(
      conditionMatchScore(['Diabetes Mellitus, Type 2'], ['Type 2 Diabetes']),
    );
    // Multi-word even though "disease" is a generic token → subtype still credited.
    expect(
      conditionMatchScore(['Atherosclerotic Cardiovascular Disease'], ['Cardiovascular Disease']),
    ).toBe(2);
  });

  it('drops a single-word false friend to tier 1, below a genuine exact match', () => {
    // "Hypertension" must not credit the distinct disease "Pulmonary Arterial
    // Hypertension" as a subtype — the multi-word gate sends it to tier 1.
    expect(conditionMatchScore(['Pulmonary Arterial Hypertension'], ['Hypertension'])).toBe(1);
    expect(conditionMatchScore(['Pulmonary Arterial Hypertension'], ['Hypertension'])).toBeLessThan(
      conditionMatchScore(['Hypertension'], ['Hypertension']),
    );
  });

  it('scores a sibling subtype as shared-token only (tier 1)', () => {
    // "Type 1 Diabetes Mellitus" is not a superset of "Type 2 Diabetes" (no "2"),
    // so it stays tier 1 — a different disease, not a subtype.
    expect(conditionMatchScore(['Type 1 Diabetes Mellitus'], ['Type 2 Diabetes'])).toBe(1);
  });

  it('scores no direct overlap tier 0', () => {
    expect(conditionMatchScore(['Asthma'], ['Type 2 Diabetes'])).toBe(0);
    expect(conditionMatchScore([], ['Type 2 Diabetes'])).toBe(0);
  });

  it('reads possessives, accents, and Greek letters the same on both sides (#245)', () => {
    const scored = [
      ["Parkinson's disease", 'Parkinson Disease'],
      ["Parkinson's disease", "Huntington's Disease"],
      ["Parkinson's disease", 'Parkinsons Disease'],
      ["Parkinson's disease", 'Prodromal Parkinsons Disease'],
      ["Parkinson's disease", "Parkinson's Disease (PD)"],
      ["Crohn's disease", 'Crohn Disease'],
      ["Crohn's disease", 'Crohn&#39;s Disease'],
      ["Crohn's disease", 'Crohn\u2019s Disease'],
      ["Sjogren's syndrome", "Sjögren's Syndrome"],
      ["Sjogren's syndrome", 'Sjögren Syndrome'],
      ['Guillain-Barré', 'Epstein-Barr Virus'],
      ['β-thalassemia major', 'α-Thalassemia Major'],
      ['β-thalassemia major', 'Beta-Thalassemia Major'],
      ['Downs syndrome', 'Down Syndrome'],
      ['Metabolic Diseases', 'Metabolic Syndrome'],
      ['E. coli', 'E.coli'],
      ['糖尿病', '糖尿病'],
      ['糖尿病', '高血圧'],
    ].map(([requested, study]) => [requested, study, conditionMatchScore([study!], [requested!])]);
    expect(scored).toEqual([
      ["Parkinson's disease", 'Parkinson Disease', 3],
      ["Parkinson's disease", "Huntington's Disease", 0],
      ["Parkinson's disease", 'Parkinsons Disease', 3],
      ["Parkinson's disease", 'Prodromal Parkinsons Disease', 2],
      ["Parkinson's disease", "Parkinson's Disease (PD)", 2],
      ["Crohn's disease", 'Crohn Disease', 3],
      ["Crohn's disease", 'Crohn&#39;s Disease', 3],
      ["Crohn's disease", 'Crohn\u2019s Disease', 3],
      ["Sjogren's syndrome", "Sjögren's Syndrome", 3],
      ["Sjogren's syndrome", 'Sjögren Syndrome', 3],
      ['Guillain-Barré', 'Epstein-Barr Virus', 0],
      ['β-thalassemia major', 'α-Thalassemia Major', 1],
      ['β-thalassemia major', 'Beta-Thalassemia Major', 3],
      ['Downs syndrome', 'Down Syndrome', 3],
      ['Metabolic Diseases', 'Metabolic Syndrome', 2],
      ['E. coli', 'E.coli', 3],
      ['糖尿病', '糖尿病', 3],
      ['糖尿病', '高血圧', 0],
    ]);
  });

  // The words agree and the sign says the opposite, so the names are not the same.
  it.each([
    ['HER2+ breast cancer', 'HER2- Breast Cancer', 2],
    ['HER2+ breast cancer', 'HER2+ Breast Cancer', 3],
    ['HER2- breast cancer', 'HER2\u2212 Breast Cancer', 3],
    ['HR+/HER2- breast cancer', 'HR-/HER2+ Breast Cancer', 2],
    ['HER2(+) breast cancer', 'HER2 (+) Breast Cancer', 3],
    ['HER2(-) breast cancer', 'HER2(+) Breast Cancer', 2],
    ['HER2 breast cancer', 'HER2+ Breast Cancer', 2],
    ['HER2', 'HER2+', 2],
    // A hyphen that joins words or stands between spaces is punctuation.
    ['HER2-positive', 'HER2 Positive', 3],
    ['Asthma - severe', 'Asthma, Severe', 3],
  ])('scores %s against %s by its signs too (#245)', (requested, study, expected) => {
    expect(conditionMatchScore([study], [requested])).toBe(expected);
  });

  it.each([
    ["Alzheimer's", 'Alzheimer Disease', 2],
    ["Crohn's", "Crohn's Disease", 2],
    ['Hypertension', 'Hypertensive Disorder', 0],
    ['Hypertension', 'Hypertension Disorders', 2],
    ["Alzheimer's", "Alzheimer's Disease (AD)", 1],
    // Generic words alone say nothing about the disease.
    ['Disease', 'Rare Diseases', 0],
    ['Disease', 'Disease', 3],
  ])(
    'credits a one-word request %s against %s only when generic words are all it adds (#245)',
    (requested, study, expected) => {
      expect(conditionMatchScore([study], [requested])).toBe(expected);
    },
  );

  it.each([
    ['Burn', 'Burns'],
    ['Migraine', 'Migraines'],
    ['Kidney Stone', 'Kidney Stones'],
    ['Allergy', 'Allergies'],
    ['Rash', 'Rashes'],
    ['Abscess', 'Abscesses'],
    ['Mass', 'Masses'],
    ['Headache', 'Headaches'],
    ['Backache', 'Backaches'],
    ['Stomachache', 'Stomachaches'],
    ['Bone Metastasis', 'Bone Metastases'],
    ['Sneeze', 'Sneezes'],
  ])('matches regular singular/plural %j and %j at tier 3 in either direction (#255)', (a, b) => {
    expect(conditionMatchScore([b], [a])).toBe(3);
    expect(conditionMatchScore([a], [b])).toBe(3);
  });

  it.each([
    ['Allergy', 'Peanut Allergies', 1],
    ['Allergies', 'Peanut Allergy', 1],
    ['Burn', 'Thermal Burns', 1],
    ['Burns', 'Thermal Burn', 1],
    ['Kidney Stone', 'Calcium Phosphate Kidney Stones', 2],
    ['Kidney Stones', 'Calcium Phosphate Kidney Stone', 2],
    ['Burn', 'Burns Disease', 2],
    ['Burns', 'Burn Disease', 2],
    ['"Burns"', 'Burn', 3],
    ['HER2+ Breast Cancers', 'HER2+ Breast Cancer', 3],
    ['HER2+ Breast Cancers', 'HER2- Breast Cancer', 2],
    ['β-Thalassemias', 'Beta-Thalassemia', 3],
    ["Sjögren's Syndromes", 'Sjogren Syndrome', 3],
  ])('scores plural/singular %j against %j as %i (#255)', (requested, study, expected) => {
    expect(conditionMatchScore([study], [requested])).toBe(expected);
  });

  it.each([
    ['AIDS', 'Hearing Aid'],
    ['SARS', 'Sar'],
    ['POTS', 'Pot'],
    ['ARDS', 'Ard'],
    ['Diabetes', 'Diabete'],
    ['Herpes', 'Herpe'],
    ['Pancreas', 'Pancrea'],
    ['Meninges', 'Meninge'],
    ['Varices', 'Varice'],
    ['Sepsis', 'Sepsi'],
    ['Pancreatitis', 'Pancreatiti'],
    ['Thrombosis', 'Thrombosi'],
    ['Fibrosis', 'Fibrosi'],
    ['Metastasis', 'Metastasi'],
    ['Abscess', 'Absces'],
    ['Stress', 'Stres'],
    ['Loss', 'Los'],
    ['Mass', 'Mas'],
    ['Lupus', 'Lupu'],
    ['Virus', 'Viru'],
    ['Gas', 'Ga'],
    ['Ears', 'Ear'],
    ['Arms', 'Arm'],
    ['Lips', 'Lip'],
  ])('keeps non-plural or short -s word %j distinct from %j (#255)', (a, b) => {
    expect(conditionMatchScore([b], [a])).toBe(0);
    expect(conditionMatchScore([a], [b])).toBe(0);
  });

  describe('stays linear on caller-sized text (#245, #255)', { timeout: 0 }, () => {
    it.each<[name: string, shape: (n: number) => string]>([
      ...LINE_BREAK_SHAPES,
      ['one long word', (n) => 'x'.repeat(n)],
      ['a run of hyphens', (n) => `x${'-'.repeat(n)}`],
      ['a run of closing hyphens', (n) => 'x- '.repeat(n / 3)],
      ['a run of apostrophes', (n) => `x${"'".repeat(n)}`],
      ['possessives', (n) => "x's ".repeat(n / 4)],
      ['combining marks', (n) => `x${'\u0301\u0323'.repeat(n / 2)}`],
      ['regular plurals', (n) => 'allergies headaches abscesses '.repeat(n / 30)],
    ])('on %s', (_name, shape) => {
      expectLinearGrowth((text) => conditionMatchScore(["Crohn's Disease"], [text]), shape);
      expectLinearGrowth((text) => conditionMatchScore([text], ["Crohn's Disease"]), shape);
    });
  });
});
