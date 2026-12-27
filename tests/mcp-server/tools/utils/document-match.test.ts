/**
 * @fileoverview Tests for choosing one of a study's uploaded documents: the
 * spellings of a file, a kind, and a label, and the requests that settle on no
 * one document. Every case names the files it may mean, since a wrong pick reads
 * as the right one.
 * @module tests/mcp-server/tools/utils/document-match
 */

import { describe, expect, it } from 'vitest';
import {
  foreignStudyId,
  kindsOf,
  matchingDocuments,
} from '@/mcp-server/tools/utils/document-match.js';
import type { StudyDocument } from '@/services/clinical-trials/types.js';
import { expectLinearGrowth, LINE_BREAK_SHAPES } from '../../../helpers/cpu-timing.js';

const STUDY = 'NCT04184622';
const urlOf = (filename: string, study = STUDY) =>
  `https://cdn.clinicaltrials.gov/large-docs/${study.slice(-2)}/${study}/${filename}`;

/** A registry entry: its flags follow from its name, as they do on every file the registry lists. */
const doc = (filename: string, label: string): StudyDocument => ({
  filename,
  label,
  hasProtocol: filename.startsWith('Prot'),
  hasSap: filename.includes('SAP'),
  hasIcf: filename.includes('ICF'),
  downloadUrl: urlOf(filename),
});

const PROTOCOL = doc('Prot_000.pdf', 'Study Protocol');
const SAP = doc('SAP_001.pdf', 'Statistical Analysis Plan');
const ICF = doc('ICF_002.pdf', 'Informed Consent Form');
const BOTH = doc('Prot_SAP_000.pdf', 'Study Protocol and Statistical Analysis Plan');
const ALL_THREE = doc(
  'Prot_SAP_ICF_000.pdf',
  'Study Protocol, Statistical Analysis Plan, and Informed Consent Form',
);

const filesFor = (documents: StudyDocument[], request?: string, ids = [STUDY]) =>
  matchingDocuments(documents, request, ids).map(({ filename }) => filename);

describe('by file', () => {
  it.each([
    'SAP_001.pdf',
    'SAP_001',
    'sap_001.PDF',
    ' SAP_001.pdf ',
    '"SAP_001.pdf"',
    'SAP 001',
    urlOf('SAP_001.pdf'),
    `${urlOf('SAP_001.pdf')}?download=1#page=3`,
    `https://clinicaltrials.gov/ProvidedDocs/22/${STUDY}/SAP_001.pdf`,
    // Read as a name in the study's list, whatever path stands before it.
    '../../etc/SAP_001.pdf',
    '..\\SAP_001.pdf',
  ])('reads %j as SAP_001.pdf', (request) => {
    expect(filesFor([PROTOCOL, SAP, ICF], request)).toEqual(['SAP_001.pdf']);
  });

  it.each([
    'SAP_000.pdf',
    'SAP_01',
    '001',
    'Prot_001.pdf',
    '../../etc/passwd',
    'Prot_000.pdf/..',
    '///',
    '.pdf',
    'https://example.com/',
  ])('finds no file for %j', (request) => {
    expect(filesFor([PROTOCOL, SAP, ICF], request)).toEqual([]);
  });

  it('takes a file named under another study’s ID for none of this one’s', () => {
    expect(filesFor([PROTOCOL, SAP], urlOf('Prot_000.pdf', 'NCT02032680'))).toEqual([]);
    expect(foreignStudyId(urlOf('Prot_000.pdf', 'NCT02032680'), [STUDY])).toBe('NCT02032680');
    expect(foreignStudyId(urlOf('Prot_000.pdf'), [STUDY])).toBeUndefined();
    expect(foreignStudyId('Prot_000.pdf', [STUDY])).toBeUndefined();
  });

  it('takes a URL under the previous ID the study was asked for by', () => {
    const request = urlOf('Prot_000.pdf', 'NCT00495534');

    expect(filesFor([PROTOCOL, SAP], request, ['NCT00495534', STUDY])).toEqual(['Prot_000.pdf']);
  });
});

describe('by kind', () => {
  const documents = [PROTOCOL, SAP, ICF];

  it.each([
    ['protocol', 'Prot_000.pdf'],
    ['Protocol', 'Prot_000.pdf'],
    ['Prot', 'Prot_000.pdf'],
    ['study protocol', 'Prot_000.pdf'],
    ['the clinical trial protocol', 'Prot_000.pdf'],
    ['protocol.pdf', 'Prot_000.pdf'],
    ['sap', 'SAP_001.pdf'],
    ['SAP', 'SAP_001.pdf'],
    ['statistical analysis plan', 'SAP_001.pdf'],
    ['Statistical Analysis Plan (SAP)', 'SAP_001.pdf'],
    ['icf', 'ICF_002.pdf'],
    ['consent', 'ICF_002.pdf'],
    ['consent form', 'ICF_002.pdf'],
    ['informed consent', 'ICF_002.pdf'],
    ['informed  consent\nform', 'ICF_002.pdf'],
    ['informed consent document', 'ICF_002.pdf'],
  ])('reads %j as %s', (request, filename) => {
    expect(filesFor(documents, request)).toEqual([filename]);
  });

  it.each(['document', 'protocol 2', 'protocol amendment', 'the plan', 'assent', 'NCT04184622'])(
    'guesses at none for %j',
    (request) => {
      expect(filesFor(documents, request)).toEqual([]);
    },
  );

  it('finds a kind inside a file holding several', () => {
    for (const request of ['protocol', 'SAP', 'consent'])
      expect(filesFor([ALL_THREE], request)).toEqual(['Prot_SAP_ICF_000.pdf']);
  });

  it('gives every document of the kind, never one of several', () => {
    const second = doc('ICF_003.pdf', 'Informed Consent Form: Assent');

    expect(filesFor([PROTOCOL, BOTH, ICF, second], 'consent')).toEqual([
      'ICF_002.pdf',
      'ICF_003.pdf',
    ]);
    expect(filesFor([PROTOCOL, BOTH, ICF, second], 'study protocol')).toEqual([
      'Prot_000.pdf',
      'Prot_SAP_000.pdf',
    ]);
  });

  it('gives only files holding every kind named', () => {
    for (const request of ['Prot_SAP', 'protocol and SAP', BOTH.label!])
      expect(filesFor([PROTOCOL, BOTH, SAP], request)).toEqual(['Prot_SAP_000.pdf']);
    expect(filesFor([PROTOCOL, SAP], 'protocol and SAP')).toEqual([]);
  });

  it('finds none of a kind the study has not uploaded', () => {
    expect(filesFor([PROTOCOL, SAP], 'icf')).toEqual([]);
  });
});

describe('by label', () => {
  const documents = [
    doc('Prot_000.pdf', 'Study Protocol: Original'),
    doc('Prot_001.pdf', 'Study Protocol: Amendment 1'),
    doc('SAP_002.pdf', 'Statistical Analysis Plan: Amendment 1'),
    doc('ICF_003.pdf', 'Informed Consent Form: Assent (ages 7-12)'),
  ];

  it.each([
    ['Study Protocol: Amendment 1', ['Prot_001.pdf']],
    ['study protocol - amendment 1', ['Prot_001.pdf']],
    ['original', ['Prot_000.pdf']],
    ['Assent (ages 7-12)', ['ICF_003.pdf']],
    // Two documents carry the title.
    ['Amendment 1', ['Prot_001.pdf', 'SAP_002.pdf']],
    ['Amendment', []],
  ])('reads %j', (request, filenames) => {
    expect(filesFor(documents, request)).toEqual(filenames);
  });

  it('settles on none of two when a title names a kind another file is of', () => {
    // As NCT07390110 files its protocol and its amendment.
    const titled = [doc('Prot_000.pdf', `Study Protocol: ${BOTH.label}`), BOTH];

    expect(filesFor(titled, BOTH.label)).toEqual(['Prot_000.pdf', 'Prot_SAP_000.pdf']);
    expect(filesFor(titled, `Study Protocol: ${BOTH.label}`)).toEqual(['Prot_000.pdf']);
  });

  it('reads a document the registry gave no label', () => {
    const { label: _label, ...unlabeled } = SAP;

    expect(filesFor([unlabeled, PROTOCOL], 'sap')).toEqual(['SAP_001.pdf']);
    expect(filesFor([unlabeled, PROTOCOL], 'amendment 1')).toEqual([]);
  });
});

describe('without a request', () => {
  it.each([
    ['the only document', [ICF], ['ICF_002.pdf']],
    ['the only protocol', [SAP, BOTH, ICF], ['Prot_SAP_000.pdf']],
    ['every protocol of several', [PROTOCOL, BOTH, SAP], ['Prot_000.pdf', 'Prot_SAP_000.pdf']],
    ['every document when none is a protocol', [SAP, ICF], ['SAP_001.pdf', 'ICF_002.pdf']],
    ['nothing for a study with nothing', [], []],
  ])('gives %s', (_name, documents, filenames) => {
    expect(filesFor(documents)).toEqual(filenames);
  });
});

it('names what a file holds, in one order', () => {
  expect(kindsOf(ALL_THREE)).toEqual(['protocol', 'sap', 'icf']);
  expect(kindsOf(SAP)).toEqual(['sap']);
});

describe('caller-sized text', () => {
  it.each<[string, (n: number) => string]>([
    ['the names of kinds', (n) => 'clinical study '.repeat(n / 15)],
    ['almost NCT IDs', (n) => 'NCT0000000'.repeat(n / 10)],
    ...LINE_BREAK_SHAPES,
  ])(
    'stays linear on a request of %s',
    (_name, shape) => {
      expectLinearGrowth(
        (request) => [
          matchingDocuments([PROTOCOL, SAP], request, [STUDY]),
          foreignStudyId(request, [STUDY]),
        ],
        shape,
      );
    },
    0,
  );
});
