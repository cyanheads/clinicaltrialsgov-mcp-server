/**
 * @fileoverview Tests for study format helpers.
 * @module tests/mcp-server/tools/utils/format-helpers
 */

import { describe, expect, it } from 'vitest';
import {
  contactLine,
  contactPhone,
  countLabel,
  formatEchoValue,
  formatRemainingStudyFields,
  formatSearchCriteria,
  inlineText,
  inlineUrl,
  proseText,
  UNCAPPED_FIELDS,
} from '@/mcp-server/tools/utils/format-helpers.js';
import { MARKUP_FIELDS } from '@/mcp-server/tools/utils/markup-fields.js';
import { commonmark, type InlineToken, readMarkdown } from '../../../helpers/commonmark.js';
import { cpuMicros, expectLinearGrowth, LINE_BREAK_SHAPES } from '../../../helpers/cpu-timing.js';
import { STUDY_FIELD_TYPES } from '../../../helpers/plain-text.js';

describe('inlineText (#248)', () => {
  it.each([
    'HLA-A*24 or A*02-positive',
    'CYP2C19*2, CYP2C19*17',
    '>=65 years',
    '# x',
    '1. To assess tolerability',
    'ng*h/mL [log10] <b>x</b> &amp; `y` ~z~ \\',
    ' edge spaces ',
  ])('reads back as written: %j', (value) => {
    expect(readMarkdown(inlineText(value))).toBe(value);
    expect(readMarkdown(`- **Label:** ${inlineText(value)}`)).toBe(`Label: ${value}`);
    expect(readMarkdown(`# ${inlineText(value)}`)).toBe(value);
  });

  it('folds a line break before it escapes, leaving no stray backslash', () => {
    expect(readMarkdown(inlineText('Arm A\r\n# x'))).toBe('Arm A # x');
    expect(inlineText('Arm A\n\n  B')).toBe('Arm A B');
  });

  it('leaves text with nothing to escape as it is', () => {
    expect(inlineText('Pembrolizumab 200 mg/m2 (Q3W)')).toBe('Pembrolizumab 200 mg/m2 (Q3W)');
    expect(inlineText('ae_summary')).toBe('ae_summary');
  });
});

describe('inlineUrl (#248)', () => {
  it('leaves a URL the escape would not change bare', () => {
    const url = 'https://clinicaltrials.gov/study/NCT01949688?tab=results_1';
    expect(inlineUrl(url)).toBe(url);
  });

  it('renders any other as a code span, intact in the raw text and the parsed text', () => {
    const url = 'https://example.org/a*b?x=1&amp;y=[2]';
    expect(inlineUrl(url)).toBe(`\`${url}\``);
    expect(readMarkdown(inlineUrl(url))).toBe(url);
  });
});

describe('formatRemainingStudyFields', () => {
  it('returns empty array when all fields are already rendered', () => {
    const study = {
      protocolSection: {
        identificationModule: { nctId: 'NCT12345678', briefTitle: 'Title' },
      },
    };
    const rendered = new Set([
      'protocolSection.identificationModule.nctId',
      'protocolSection.identificationModule.briefTitle',
    ]);
    expect(formatRemainingStudyFields(study, rendered)).toEqual([]);
  });

  it('flattens primitive arrays to a single comma-joined leaf', () => {
    const study = {
      protocolSection: { conditionsModule: { keywords: ['a', 'b', 'c', 'd', 'e'] } },
    };
    const lines = formatRemainingStudyFields(study, new Set());
    expect(lines.some((l) => l.includes('a, b, c, d, e'))).toBe(true);
  });

  it('does not emit a "+N more" truncation sentinel for object arrays (regression for #19)', () => {
    // Old behavior: hard-capped object arrays at 3 items and emitted a
    // `[…]: +N more` sentinel. The outer `maxLines` budget already bounds
    // total output, so the per-array cap added noise (and misleadingly
    // suggested truncation occurred even when `maxLines` wouldn't have cut).
    const study = {
      protocolSection: {
        referencesModule: {
          references: [
            { pmid: '1', citation: 'Ref 1' },
            { pmid: '2', citation: 'Ref 2' },
            { pmid: '3', citation: 'Ref 3' },
            { pmid: '4', citation: 'Ref 4' },
            { pmid: '5', citation: 'Ref 5' },
            { pmid: '6', citation: 'Ref 6' },
          ],
        },
      },
    };
    const output = formatRemainingStudyFields(study, new Set(), { maxLines: 20 }).join('\n');
    expect(output).not.toMatch(/\+\d+ more$/m);
    expect(output).not.toContain('[…]');
  });

  it('respects the outer maxLines budget for distinct labels', () => {
    // 6 distinct field labels with maxLines: 3 — the cap should drop 3 and
    // emit a truthful "and 3 more fields" footer.
    const study = {
      protocolSection: {
        identificationModule: { nctId: 'NCT1', briefTitle: 'T', acronym: 'A' },
        statusModule: { overallStatus: 'RECRUITING', studyFirstSubmitDate: '2026-01-01' },
        descriptionModule: { briefSummary: 'S' },
      },
    };
    const lines = formatRemainingStudyFields(study, new Set(), { maxLines: 3 });
    expect(lines.length).toBe(4); // 3 content + 1 summary
    expect(lines.some((l) => /and 3 more fields/.test(l))).toBe(true);
  });

  it('counts every cap-dropped entry of a repeated array exactly once (regression for #38, #86)', () => {
    // 20 interventions carry 40 distinct fields once each entry is attributed to
    // its own index, so a maxLines of 4 genuinely truncates 36 of them. The
    // footer must report that count exactly — neither inflated by re-counting a
    // repeating field nor claiming a drop the cap didn't make.
    const study = {
      protocolSection: {
        armsInterventionsModule: {
          interventions: Array.from({ length: 20 }, (_, i) => ({
            name: `Drug${i}`,
            type: 'DRUG',
          })),
        },
      },
    };
    const lines = formatRemainingStudyFields(study, new Set(), { maxLines: 4 });
    expect(lines).toHaveLength(5); // 4 content + 1 footer
    expect(lines.at(-1)).toBe('  … and 36 more fields');
  });

  it('renders all fields when maxLines is Infinity (regression for #38)', () => {
    // Explicit-fields path passes Infinity so every requested leaf renders.
    const study = {
      protocolSection: {
        identificationModule: { nctId: 'NCT1', briefTitle: 'T' },
        statusModule: {
          startDateStruct: { date: '2024-01-01' },
          primaryCompletionDateStruct: { date: '2025-01-01' },
        },
        armsInterventionsModule: { interventions: [{ name: 'Drug', type: 'DRUG' }] },
      },
    };
    const lines = formatRemainingStudyFields(study, new Set(), {
      maxLines: Number.POSITIVE_INFINITY,
    });
    expect(lines.some((l) => /more fields/.test(l))).toBe(false);
    expect(lines.some((l) => l.includes('NCT1'))).toBe(true);
    expect(lines.some((l) => l.includes('Drug'))).toBe(true);
    expect(lines.some((l) => l.includes('2024-01-01'))).toBe(true);
  });

  it('truncates long string values at maxValueLen', () => {
    const longString = 'x'.repeat(500);
    const study = {
      protocolSection: { descriptionModule: { detailedDescription: longString } },
    };
    const lines = formatRemainingStudyFields(study, new Set(), { maxValueLen: 50 });
    const descLine = lines.find((l) => l.includes('x'));
    expect(descLine).toBeDefined();
    expect(descLine!.endsWith('…')).toBe(true);
  });

  it('keeps repeated array entries distinct instead of splicing them together (regression for #86)', () => {
    // NCT03722472's two secondary IDs: entry [0] carries no `link`, entry [1] no
    // `domain`. Label-only dedup dropped entry [1]'s `id`/`type` as duplicates
    // while its `link` — a label entry [0] never populated — survived, so four
    // lines read as one coherent secondary ID built from two different entries.
    const study = {
      protocolSection: {
        identificationModule: {
          secondaryIdInfos: [
            { id: 'DMID 17-0104', type: 'OTHER', domain: 'NIH/NIAID/DMID' },
            {
              id: '272201400041C-0-0-1',
              type: 'NIH',
              link: 'https://reporter.nih.gov/quickSearch/272201400041C-0-0-1',
            },
          ],
        },
      },
    };
    const lines = formatRemainingStudyFields(study, new Set(), {
      maxLines: Number.POSITIVE_INFINITY,
      maxValueLen: Number.POSITIVE_INFINITY,
    });
    expect(lines).toEqual([
      '  Secondary Id Infos[0] > Id: DMID 17-0104',
      '  Secondary Id Infos[0] > Type: OTHER',
      '  Secondary Id Infos[0] > Domain: NIH/NIAID/DMID',
      '  Secondary Id Infos[1] > Id: 272201400041C-0-0-1',
      '  Secondary Id Infos[1] > Type: NIH',
      '  Secondary Id Infos[1] > Link: https://reporter.nih.gov/quickSearch/272201400041C-0-0-1',
    ]);
  });

  it('leaves a single-entry array label unindexed (#86)', () => {
    const study = {
      protocolSection: {
        armsInterventionsModule: { interventions: [{ name: 'Placebo', type: 'DRUG' }] },
      },
    };
    const lines = formatRemainingStudyFields(study, new Set(), {
      maxLines: Number.POSITIVE_INFINITY,
    });
    expect(lines).toEqual(['  Interventions > Name: Placebo', '  Interventions > Type: DRUG']);
  });

  it('does not merge same-labelled entries across two different repeated arrays (regression for #86)', () => {
    // Both arrays humanize to the same `Meshes > Term` label, so a dedup key
    // built from a bare entry index would merge conditionBrowse[i] with
    // interventionBrowse[i]. The key carries the originating array's own path.
    const study = {
      derivedSection: {
        conditionBrowseModule: { meshes: [{ term: 'Influenza' }, { term: 'Pneumonia' }] },
        interventionBrowseModule: { meshes: [{ term: 'Oseltamivir' }, { term: 'Zanamivir' }] },
      },
    };
    const text = formatRemainingStudyFields(study, new Set(), {
      maxLines: Number.POSITIVE_INFINITY,
    }).join('\n');
    for (const term of ['Influenza', 'Pneumonia', 'Oseltamivir', 'Zanamivir']) {
      expect(text).toContain(term);
    }
  });

  it('widens the label window when two sibling arrays humanize alike (regression for #104)', () => {
    // NCT02271776's two browse modules. Both arrays are named `meshes` and both
    // leaves are `term`, so a fixed two-segment window renders `Meshes[0] > Term`
    // for each — the distinguishing segment (`conditionBrowseModule` /
    // `interventionBrowseModule`) sits one step further back than the window
    // reaches. Values stay distinct and separated; only the labels collide.
    const study = {
      derivedSection: {
        conditionBrowseModule: {
          meshes: [
            { term: 'Obesity' },
            { term: 'Diabetes Mellitus, Type 2' },
            { term: 'Insulin Resistance' },
          ],
        },
        interventionBrowseModule: {
          meshes: [{ term: "4'-galactooligosaccharide" }, { term: 'maltodextrin' }],
        },
      },
    };
    const lines = formatRemainingStudyFields(study, new Set(), {
      maxLines: Number.POSITIVE_INFINITY,
    });
    expect(lines).toEqual([
      '  Condition Browse > Meshes[0] > Term: Obesity',
      '  Condition Browse > Meshes[1] > Term: Diabetes Mellitus, Type 2',
      '  Condition Browse > Meshes[2] > Term: Insulin Resistance',
      "  Intervention Browse > Meshes[0] > Term: 4'-galactooligosaccharide",
      '  Intervention Browse > Meshes[1] > Term: maltodextrin',
    ]);
  });

  it('widens only the colliding labels, leaving unambiguous ones at the two-segment window (#104)', () => {
    // The identification leaves are unambiguous and must keep their established
    // labels; only the two mesh arrays widen.
    const study = {
      protocolSection: {
        identificationModule: { nctId: 'NCT02271776', briefTitle: 'A trial' },
      },
      derivedSection: {
        conditionBrowseModule: { meshes: [{ term: 'Obesity' }] },
        interventionBrowseModule: { meshes: [{ term: 'maltodextrin' }] },
      },
    };
    const lines = formatRemainingStudyFields(study, new Set(), {
      maxLines: Number.POSITIVE_INFINITY,
    });
    expect(lines).toEqual([
      '  Identification > Nct Id: NCT02271776',
      '  Identification > Brief Title: A trial',
      '  Condition Browse > Meshes > Term: Obesity',
      '  Intervention Browse > Meshes > Term: maltodextrin',
    ]);
  });

  it('keeps widening until the colliding labels are distinct (#104)', () => {
    // The distinguishing segment sits three levels back, so one widening step
    // still collides and a second is required.
    const study = {
      protocolSection: {
        alphaModule: { browse: { meshes: [{ term: 'Alpha' }] } },
        betaModule: { browse: { meshes: [{ term: 'Beta' }] } },
      },
    };
    const lines = formatRemainingStudyFields(study, new Set(), {
      maxLines: Number.POSITIVE_INFINITY,
    });
    expect(lines).toEqual([
      '  Alpha > Browse > Meshes > Term: Alpha',
      '  Beta > Browse > Meshes > Term: Beta',
    ]);
  });

  it('counts only cap-dropped leaves in the footer when labels widen (regression for #38, #104)', () => {
    // Five leaves across two colliding arrays, capped at 2. Widening changes how
    // lines read, never what the footer counts: 3 cap-dropped, 0 consolidated.
    const study = {
      derivedSection: {
        conditionBrowseModule: { meshes: [{ term: 'A' }, { term: 'B' }, { term: 'C' }] },
        interventionBrowseModule: { meshes: [{ term: 'D' }, { term: 'E' }] },
      },
    };
    const lines = formatRemainingStudyFields(study, new Set(), { maxLines: 2 });
    expect(lines).toHaveLength(3);
    expect(lines.at(-1)).toBe('  … and 3 more fields');
  });

  it('distinguishes entries of an array nested inside another array entry (#86)', () => {
    const study = {
      resultsSection: {
        outcomeMeasuresModule: {
          outcomeMeasures: [
            { title: 'Change in HbA1c', classes: [{ title: 'Cohort A' }, { title: 'Cohort B' }] },
            { title: 'Adverse events', classes: [{ title: 'Cohort C' }] },
          ],
        },
      },
    };
    const text = formatRemainingStudyFields(study, new Set(), {
      maxLines: Number.POSITIVE_INFINITY,
    }).join('\n');
    for (const value of ['Change in HbA1c', 'Adverse events', 'Cohort A', 'Cohort B', 'Cohort C']) {
      expect(text).toContain(value);
    }
    // The inner array of the second outcome holds one entry — no index suffix.
    expect(text).toContain('Classes > Title: Cohort C');
  });

  it('counts a repeated cap-dropped field once in the footer (regression for #86)', () => {
    // `centralContactModule.contact.email` and `overallOfficialModule.contact.email`
    // collapse to the same `Contact > Email` label. maxLines is filled before
    // either is reached, so both take the cap branch — which counted every
    // occurrence instead of recording the field as already dropped.
    const study = {
      protocolSection: {
        identificationModule: { nctId: 'NCT1', briefTitle: 'T' },
        centralContactModule: { contact: { email: 'a@example.org' } },
        overallOfficialModule: { contact: { email: 'b@example.org' } },
      },
    };
    const lines = formatRemainingStudyFields(study, new Set(), { maxLines: 2 });
    expect(lines).toHaveLength(3);
    expect(lines.at(-1)).toContain('and 1 more fields');
  });

  it('does not count dedup-consolidated leaves toward the footer (regression for #38)', () => {
    // Same colliding-label pair, this time inside the cap: the second leaf is
    // consolidated, not truncated, so no footer may claim a drop.
    const study = {
      protocolSection: {
        identificationModule: { nctId: 'NCT1', briefTitle: 'T' },
        centralContactModule: { contact: { email: 'a@example.org' } },
        overallOfficialModule: { contact: { email: 'b@example.org' } },
      },
    };
    const lines = formatRemainingStudyFields(study, new Set(), { maxLines: 3 });
    expect(lines).toHaveLength(3);
    expect(lines.some((l) => /more fields/.test(l))).toBe(false);
  });

  it('emits nothing for empty arrays and null leaves', () => {
    const study = {
      protocolSection: {
        identificationModule: { secondaryIdInfos: [], acronym: null, briefTitle: '' },
      },
    };
    expect(formatRemainingStudyFields(study, new Set())).toEqual([]);
  });

  it('skips structural path segments in labels', () => {
    const study = {
      protocolSection: { statusModule: { overallStatus: 'RECRUITING' } },
    };
    const lines = formatRemainingStudyFields(study, new Set());
    const line = lines.find((l) => l.includes('RECRUITING'));
    expect(line).toBeDefined();
    expect(line).not.toContain('protocolSection');
  });

  // Each field is one `Label: value` row, so a line break in a registry value
  // would end the row and start a forged row or heading of its own. Long-form
  // prose — summaries, descriptions, criteria, populations, details, notes —
  // keeps its breaks, as a prose field under its own label does (#180).
  describe.each(['\r\n', '\n', '\r'])('with a %j in a value (#180)', (lineBreak) => {
    const dump = (study: Record<string, unknown>) =>
      formatRemainingStudyFields(study, new Set(), {
        maxLines: Number.POSITIVE_INFINITY,
        maxValueLen: Number.POSITIVE_INFINITY,
      });

    it('keeps a value, a list, and each array entry on its own row', () => {
      const study = {
        protocolSection: {
          identificationModule: { officialTitle: `Title start${lineBreak}## Forged title` },
          conditionsModule: { keywords: [`a${lineBreak}- forged`, 'b'] },
          referencesModule: {
            references: [
              { citation: `Ref one${lineBreak}  Forged > Row: x` },
              { citation: 'Ref two' },
            ],
          },
          statusModule: { whyStopped: `${lineBreak}${lineBreak}Funding` },
        },
      };
      expect(dump(study)).toEqual([
        '  Identification > Official Title: Title start ## Forged title',
        '  Conditions > Keywords: a - forged, b',
        '  References[0] > Citation: Ref one Forged > Row: x',
        '  References[1] > Citation: Ref two',
        '  Status > Why Stopped: Funding',
      ]);
    });

    it('keeps the line breaks of long-form prose', () => {
      const prose = (name: string) => `${name} start${lineBreak}${lineBreak}## Kept ${name}`;
      const study = {
        protocolSection: {
          descriptionModule: {
            briefSummary: prose('summary'),
            detailedDescription: prose('detail'),
          },
          eligibilityModule: {
            eligibilityCriteria: prose('criteria'),
            studyPopulation: prose('population'),
          },
          armsInterventionsModule: { armGroups: [{ description: prose('arm') }] },
        },
        resultsSection: {
          participantFlowModule: { recruitmentDetails: prose('recruitment') },
          adverseEventsModule: { otherEvents: [{ notes: prose('notes') }] },
        },
      };
      expect(dump(study)).toEqual([
        `  Description > Brief Summary: ${prose('summary')}`,
        `  Description > Detailed Description: ${prose('detail')}`,
        `  Eligibility > Eligibility Criteria: ${prose('criteria')}`,
        `  Eligibility > Study Population: ${prose('population')}`,
        `  Arm Groups > Description: ${prose('arm')}`,
        `  Participant Flow > Recruitment Details: ${prose('recruitment')}`,
        `  Other Events > Notes: ${prose('notes')}`,
      ]);
    });
  });
});

describe('MARKUP_FIELDS (#248)', () => {
  it('holds the fields /studies/metadata types as markup, and no other', () => {
    const typed = [...STUDY_FIELD_TYPES].filter(([, type]) => type === 'markup');
    expect(typed).toHaveLength(50);
    expect([...MARKUP_FIELDS]).toEqual(typed.map(([path]) => path));
  });
});

describe('formatRemainingStudyFields encodes plain text and leaves markup alone (#248)', () => {
  const dump = (study: Record<string, unknown>) =>
    formatRemainingStudyFields(study, new Set(), UNCAPPED_FIELDS);

  // One leaf name is markup in one module and plain text in another.
  it('tells markup from plain text by full path, not by leaf name', () => {
    expect(
      dump({
        protocolSection: {
          statusModule: { whyStopped: 'Sponsor \\*decision\\*' },
          armsInterventionsModule: { armGroups: [{ label: 'HLA-A*24', description: '5 \\> 3' }] },
          outcomesModule: { primaryOutcomes: [{ measure: 'ng*h/mL', timeFrame: '[Day 1]' }] },
          referencesModule: { seeAlsoLinks: [{ label: 'Site \\[1\\]' }] },
          ipdSharingStatementModule: { timeFrame: '6 \\* 2 months' },
        },
        documentSection: { largeDocumentModule: { largeDocs: [{ label: 'SAP [v2]' }] } },
      }),
    ).toEqual([
      '  Status > Why Stopped: Sponsor \\*decision\\*',
      '  Arm Groups > Label: HLA-A\\*24',
      '  Arm Groups > Description: 5 \\> 3',
      '  Primary Outcomes > Measure: ng\\*h/mL',
      '  Primary Outcomes > Time Frame: \\[Day 1\\]',
      '  See Also Links > Label: Site \\[1\\]',
      '  Ipd Sharing Statement > Time Frame: 6 \\* 2 months',
      '  Large Docs > Label: SAP \\[v2\\]',
    ]);
  });

  it('reads a markup name rooted anywhere but at a study as plain text', () => {
    expect(dump({ description: 'a *b*', whyStopped: 'c *d*' })).toEqual([
      '  Description: a \\*b\\*',
      '  Why Stopped: c \\*d\\*',
    ]);
  });

  it('escapes each line of plain prose and keeps its breaks', () => {
    const description = 'Failure:\r\n# 1 *late*\n\n> y';
    const [row] = dump({
      annotationSection: {
        annotationModule: { violationAnnotation: { violationEvents: [{ description }] } },
      },
    });
    expect(row).toBe('  Violation Events > Description: Failure:\r\n\\# 1 \\*late\\*\n\n\\> y');
  });

  it('escapes a list as one value', () => {
    expect(
      dump({ protocolSection: { conditionsModule: { keywords: ['CYP2D6*4', 'x &amp'] } } }),
    ).toEqual(['  Conditions > Keywords: CYP2D6\\*4, x &amp']);
  });

  it('keeps a URL bare, or as a code span where the escape would change it', () => {
    expect(
      dump({
        protocolSection: {
          referencesModule: {
            seeAlsoLinks: [
              { url: 'https://example.org/a?b=results_1' },
              { url: 'https://example.org/a*b?x=1&amp;y' },
            ],
          },
        },
      }),
    ).toEqual([
      '  See Also Links[0] > Url: https://example.org/a?b=results_1',
      '  See Also Links[1] > Url: `https://example.org/a*b?x=1&amp;y`',
    ]);
  });

  it('cuts a value before it escapes it, so no escape is cut in half', () => {
    const [row] = formatRemainingStudyFields({ note: `${'x'.repeat(9)}*tail` }, new Set(), {
      maxValueLen: 10,
    });
    expect(row).toBe(`  Note: ${'x'.repeat(9)}\\*…`);
  });

  it('leaves numbers, booleans, dates, and enum values as they are', () => {
    expect(dump({ lat: -33.86, flag: false, date: '2026-12-22', type: 'PHASE2_3' })).toEqual([
      '  Lat: -33.86',
      '  Flag: false',
      '  Date: 2026-12-22',
      '  Type: PHASE2_3',
    ]);
  });
});

describe('proseText (#248)', () => {
  it('escapes line by line and keeps every break as written', () => {
    expect(proseText('a *b*\r\n# c\n\n1. d')).toBe('a \\*b\\*\r\n\\# c\n\n1\\. d');
    expect(readMarkdown(proseText('a *b*\r\n# c\n- d'))).toBe('a *b*\n# c\n- d');
    expect(proseText('')).toBe('');
  });

  describe('stays linear on long upstream text', { timeout: 0 }, () => {
    it.each([
      ...LINE_BREAK_SHAPES,
      ['asterisks', (n: number) => '*'.repeat(n)],
      ['a hash run', (n: number) => ` ${'#'.repeat(n)}`],
      ['a line per character', (n: number) => '#\n'.repeat(n / 2)],
      ['ampersands', (n: number) => '&a'.repeat(n / 2)],
      ['angle brackets', (n: number) => '<a@'.repeat(n / 3)],
    ] as const)('%s', (_name, shape) => {
      expectLinearGrowth(proseText, shape);
      expectLinearGrowth(inlineText, shape);
    });
  });
});

describe('formatRemainingStudyFields label widening and its cost', () => {
  const dumpAll = (study: Record<string, unknown>) =>
    formatRemainingStudyFields(study, new Set(), {
      maxLines: Number.POSITIVE_INFINITY,
      maxValueLen: Number.POSITIVE_INFINITY,
    });

  /** A `{ level11: { … { level0: { term } } } }` chain, 12 segments above its leaf. */
  const nested = (term: string) => {
    let node: Record<string, unknown> = { term };
    for (let level = 0; level < 12; level++) node = { [`level${level}`]: node };
    return node;
  };
  const LEVELS = Array.from({ length: 12 }, (_, i) => `Level${11 - i}`).join(' > ');

  /** `leaves` outcome titles, one label each, plus three leaves 12 segments deep when `deep`. */
  const record = (leaves: number, deep: boolean): Record<string, unknown> => ({
    resultsSection: {
      outcomeMeasuresModule: {
        outcomeMeasures: Array.from({ length: leaves }, (_, i) => ({ title: `Measure ${i}` })),
      },
    },
    ...(deep ? { derivedSection: { alpha: [nested('a'), nested('b')], beta: [nested('c')] } } : {}),
  });

  it('renders every row of a record whose labels widen at different rates', () => {
    // Every mesh array renders `Meshes[i] > Term` at the default window. One
    // widening step separates the browse modules and Beta, but the two Browse
    // arrays still match, so Alpha's widens once more while the derived one,
    // already at its full depth, keeps its three segments. The deep arrays
    // widen until the array name enters the window. The two contact emails
    // share a label outside any array and consolidate to the first.
    const study = {
      protocolSection: {
        identificationModule: { nctId: 'NCT00000001' },
        alphaModule: { browse: { meshes: [{ term: 'A0' }, { term: 'A1' }] } },
        betaModule: { meshes: [{ term: 'B0' }, { term: 'B1' }] },
        centralContactModule: { contact: { email: 'central@example.org' } },
        overallOfficialModule: { contact: { email: 'official@example.org' } },
      },
      derivedSection: {
        browse: { meshes: [{ term: 'C0' }, { term: 'C1' }] },
        conditionBrowseModule: {
          meshes: [{ term: 'Obesity' }, { term: 'Asthma' }, { term: 'Gout' }],
        },
        interventionBrowseModule: { meshes: [{ term: 'Placebo' }, { term: 'Metformin' }] },
        deepAlpha: [nested('a'), nested('b')],
        deepBeta: [nested('c')],
      },
    };
    expect(dumpAll(study)).toEqual([
      '  Identification > Nct Id: NCT00000001',
      '  Alpha > Browse > Meshes[0] > Term: A0',
      '  Alpha > Browse > Meshes[1] > Term: A1',
      '  Beta > Meshes[0] > Term: B0',
      '  Beta > Meshes[1] > Term: B1',
      '  Contact > Email: central@example.org',
      '  Browse > Meshes[0] > Term: C0',
      '  Browse > Meshes[1] > Term: C1',
      '  Condition Browse > Meshes[0] > Term: Obesity',
      '  Condition Browse > Meshes[1] > Term: Asthma',
      '  Condition Browse > Meshes[2] > Term: Gout',
      '  Intervention Browse > Meshes[0] > Term: Placebo',
      '  Intervention Browse > Meshes[1] > Term: Metformin',
      `  Deep Alpha[0] > ${LEVELS} > Term: a`,
      `  Deep Alpha[1] > ${LEVELS} > Term: b`,
      `  Deep Beta > ${LEVELS} > Term: c`,
    ]);
  });

  it('labels the timing records as the guards below assume', () => {
    expect(dumpAll(record(2, true))).toEqual([
      '  Outcome Measures[0] > Title: Measure 0',
      '  Outcome Measures[1] > Title: Measure 1',
      `  Alpha[0] > ${LEVELS} > Term: a`,
      `  Alpha[1] > ${LEVELS} > Term: b`,
      `  Beta > ${LEVELS} > Term: c`,
    ]);
  });

  /** The least CPU time of `trials` dumps of `study`, in microseconds. */
  const leastDumpMicros = (study: Record<string, unknown>, trials = 3) =>
    Math.min(...Array.from({ length: trials }, () => cpuMicros(1, () => dumpAll(study))));

  it('keeps a 50,000-leaf dump within 1.5× of the plain record’s CPU cost', () => {
    const plain = record(50_000, false);
    const deep = record(50_000, true);
    dumpAll(plain);
    dumpAll(deep);
    const plainMicros = leastDumpMicros(plain);
    const deepMicros = leastDumpMicros(deep);
    expect(plainMicros, 'CPU µs for one 50,000-leaf dump').toBeLessThan(5_000_000);
    expect(
      deepMicros / plainMicros,
      `CPU µs with / without the deep leaves: ${deepMicros} / ${plainMicros}`,
    ).toBeLessThan(1.5);
  }, 0);

  it('costs within 2× per row at 100,000 leaves of a 10,000-leaf record', () => {
    const small = record(10_000, true);
    const large = record(100_000, true);
    dumpAll(small);
    dumpAll(large);
    // Ten small dumps render as many rows as one large one; the baseline is
    // re-timed beside each large run and the least growth counts.
    let leastGrowth = Number.POSITIVE_INFINITY;
    for (let trial = 0; trial < 3; trial++) {
      const smallMicros = cpuMicros(10, () => dumpAll(small));
      const largeMicros = cpuMicros(1, () => dumpAll(large));
      expect(largeMicros, 'CPU µs for one 100,000-leaf dump').toBeLessThan(10_000_000);
      leastGrowth = Math.min(leastGrowth, largeMicros / smallMicros);
    }
    expect(leastGrowth, 'per-row CPU at 100,000 leaves over 10,000').toBeLessThan(2);
  }, 0);
});

/**
 * What a CommonMark parse makes of `markdown`: its code literals in order (a
 * fence's content keeps its closing line break), its block types, and any
 * inline markup other than a code span and the bold labels.
 */
function parse(markdown: string) {
  const tokens = commonmark.parse(markdown, {}) as InlineToken[];
  const literals: string[] = [];
  const markup: string[] = [];
  for (const token of tokens) {
    if (token.type === 'fence') literals.push(token.content);
    for (const child of token.children ?? []) {
      if (child.type === 'code_inline') literals.push(child.content);
      else if (!['text', 'softbreak', 'strong_open', 'strong_close'].includes(child.type)) {
        markup.push(child.type);
      }
    }
  }
  const blocks = new Set(
    tokens.filter((t) => t.type !== 'inline').map((t) => t.type.replace(/_(open|close)$/, '')),
  );
  return { blocks: [...blocks].sort(), literals, markup };
}

// Every searchCriteria trailer writes its values through formatEchoValue (#177),
// so a content[]-only caller reads back, and can replay, the exact string
// structuredContent carries.
describe('formatEchoValue', () => {
  /** A value between authored text, as the trailers place it. */
  const echoed = (value: unknown) => `**Label:** ${formatEchoValue(value)} | next`;

  it.each([
    ['a link-shaped location query', 'SEARCH[Location](AREA[LocationCountry]"Mexico")'],
    ['a link-shaped condition', 'AREA[Condition](cancer)'],
    ['an underscore emphasis run', '_x_'],
    ['asterisk emphasis runs', '*x* and **y**'],
    ['raw HTML', '<b>bold</b>'],
    ['a URI autolink', '<https://example.org>'],
    ['an email autolink', '<a@b.co>'],
    ['entities', 'AT&amp;T &#123;'],
    ['a doubled trailing backslash', 'AREA[LocationState]"Ile\\\\"'],
    ['a backslash before punctuation', 'a\\*b'],
    ['a backtick', 'a`b'],
    ['backtick runs of several lengths', 'a``b```c'],
    ['a leading backtick', '`a'],
    ['a trailing backtick', 'a`'],
    ['only backticks', '``'],
    ['a space at each end', ' a '],
    ['only spaces', '   '],
    ['a pipe', 'a | b'],
    ['a heading marker', '# no heading'],
    ['a list marker', '- no list'],
  ])('reads %s back as one code span', (_name, value) => {
    const { blocks, literals, markup } = parse(echoed(value));
    expect(literals).toEqual([value]);
    expect(markup).toEqual([]);
    expect(blocks).toEqual(['paragraph']);
  });

  // A line break inside a code span still ends the line for the block parse,
  // so the next line would open a heading, list, or quote of its own.
  it.each([
    ['a heading on its second line', 'diabetes\n# heading'],
    ['list items', '- a\n- b'],
    ['a setext underline', 'title\n==='],
    ['a block quote', 'a\n> b'],
    ['a fence of its own', 'a\n```\nb'],
    ['a blank line', 'a\n\nb'],
    ['indented lines', 'a\n    b'],
    ['a trailing line break', 'a\n'],
  ])('reads a value with %s back as one fenced block', (_name, value) => {
    const { blocks, literals, markup } = parse(echoed(value));
    expect(literals).toEqual([`${value}\n`]);
    expect(markup).toEqual([]);
    expect(blocks).toEqual(['fence', 'paragraph']);
  });

  it.each([
    ['CRLF', 'a\r\nb'],
    ['CR', 'a\rb'],
  ])(
    'reads %s line breaks back as LF, the line endings CommonMark normalizes to',
    (_name, value) => {
      expect(parse(echoed(value)).literals).toEqual(['a\nb\n']);
    },
  );

  it('frames each entry of a list on its own, inside brackets', () => {
    const list = ['RECRUITING', '_x_', 'a`b', 'x\n# y', 'AREA[Condition](cancer)'];
    const text = echoed(list);
    const { literals, markup } = parse(text);

    expect(literals).toEqual(['RECRUITING', '_x_', 'a`b', 'x\n# y\n', 'AREA[Condition](cancer)']);
    expect(markup).toEqual([]);
    expect(readMarkdown(text)).toBe(
      'Label: [RECRUITING, _x_, a`b,\nx\n# y\n\n, AREA[Condition](cancer)] | next',
    );
  });

  it.each([
    [55, '55'],
    [true, 'true'],
  ])('renders %j as itself', (value, text) => {
    expect(formatEchoValue(value)).toBe(text);
  });

  describe('stays linear on caller-sized text', { timeout: 0 }, () => {
    it.each([
      ...LINE_BREAK_SHAPES,
      ['one long backtick run', (n: number) => '`'.repeat(n)],
      ['short backtick runs throughout', (n: number) => '`a'.repeat(n / 2)],
      ['spaces throughout', (n: number) => ' '.repeat(n)],
      ['a long digit run', (n: number) => '1'.repeat(n)],
    ] as const)('%s', (_name, shape) => {
      expectLinearGrowth(formatEchoValue, shape);
    });

    it('a list of conditions', () => {
      expectLinearGrowth(
        (input) => formatEchoValue(input.split(',')),
        (n) => 'condition0000,'.repeat(n / 14),
      );
    });
  });
});

describe('formatSearchCriteria', () => {
  it('lists each criterion under its label, its value read back as written', () => {
    const criteria = {
      locationQuery: 'SEARCH[Location](AREA[LocationCountry]"Mexico")',
      query: 'diabetes\n# heading',
      statusFilter: ['RECRUITING', 'COMPLETED'],
      advancedFilter: 'SEARCH[Location](AREA[LocationCity]Seattle)',
      sentinelFilterActive: true,
    };
    const text = formatSearchCriteria(criteria);
    const { literals, markup } = parse(text);

    expect(literals).toEqual([
      criteria.locationQuery,
      `${criteria.query}\n`,
      'RECRUITING',
      'COMPLETED',
      criteria.advancedFilter,
    ]);
    expect(markup).toEqual([]);
    // The criterion after a multi-line value still reads as its own labelled line.
    expect(readMarkdown(text).split('\n')).toEqual([
      'Search Criteria:',
      `locationQuery: ${criteria.locationQuery}`,
      'query:',
      'diabetes',
      '# heading',
      '',
      'statusFilter: [RECRUITING, COMPLETED]',
      `advancedFilter: ${criteria.advancedFilter}`,
      'sentinelFilterActive: true',
    ]);
  });
});

describe('contactLine', () => {
  it.each([
    [
      'every key, in name, role, phone, email order',
      {
        email: 'PCRC-NCORP@Swedish.org',
        phone: '206-215-2343',
        role: 'CONTACT',
        name: 'Site Public Contact',
      },
      'Site Public Contact | CONTACT | 206-215-2343 | PCRC-NCORP@Swedish.org',
    ],
    [
      'an extension after its phone',
      { name: 'Dana Lee', phone: '555-0100', phoneExt: '42' },
      'Dana Lee | 555-0100 ext. 42',
    ],
    // The registry carries extensions with no phone (NCT03653156's central contact).
    [
      'an extension with no phone',
      { name: 'Jianping Jia, Doctor', phoneExt: '010-83108650', email: 'jiajp@vip.126.com' },
      'Jianping Jia, Doctor | ext. 010-83108650 | jiajp@vip.126.com',
    ],
    [
      'only the keys a sparse contact has',
      { name: 'Charles W. Drescher', role: 'PRINCIPAL_INVESTIGATOR' },
      'Charles W. Drescher | PRINCIPAL_INVESTIGATOR',
    ],
    ['nothing for a contact with no keys', {}, ''],
  ])('renders %s', (_name, contact, expected) => {
    expect(contactLine(contact)).toBe(expected);
  });

  it('escapes each value, never the separator (#248)', () => {
    const contact = {
      name: 'J. *Smith* [PI]',
      role: 'CONTACT',
      phone: '+ 1 555',
      phoneExt: '#4*',
      email: 'a_@test.com',
    };
    expect(contactLine(contact)).toBe(
      'J. \\*Smith\\* \\[PI\\] | CONTACT | \\+ 1 555 ext. #4\\* | a\\_@test.com',
    );
    expect(readMarkdown(`- ${contactLine(contact)}`)).toBe(
      'J. *Smith* [PI] | CONTACT | + 1 555 ext. #4* | a_@test.com',
    );
    expect(contactPhone({ phoneExt: '83171\n# x' })).toBe('ext. 83171 # x');
  });

  it('joins with a given separator', () => {
    const contact = { name: 'Dr. Smith', phone: '555-1234', phoneExt: '9', email: 's@test.com' };
    expect(contactLine(contact, ', ')).toBe('Dr. Smith, 555-1234 ext. 9, s@test.com');
  });
});

describe('contactPhone', () => {
  it.each([
    ['a phone with its extension', { phone: '555-0100', phoneExt: '42' }, '555-0100 ext. 42'],
    ['an extension with no phone', { phoneExt: '83171' }, 'ext. 83171'],
    ['an extension beside an empty phone', { phone: '', phoneExt: '83171' }, 'ext. 83171'],
    ['a phone alone', { phone: '555-0100' }, '555-0100'],
    ['a phone beside an empty extension', { phone: '555-0100', phoneExt: '' }, '555-0100'],
    ['neither', {}, undefined],
  ])('renders %s', (_name, contact, expected) => {
    expect(contactPhone(contact)).toBe(expected);
  });
});

describe('countLabel', () => {
  it.each([
    [1, 'period', undefined, '1 period'],
    [0, 'period', undefined, '0 periods'],
    [2, 'participant flow period', undefined, '2 participant flow periods'],
    [1, 'class', 'classes', '1 class'],
    [3, 'class', 'classes', '3 classes'],
    [1, 'analysis', 'analyses', '1 analysis'],
    [0, 'analysis', 'analyses', '0 analyses'],
  ] as Array<[number, string, string | undefined, string]>)(
    'renders %j %s (plural %s) as %j',
    (count, singular, plural, expected) => {
      expect(countLabel(count, singular, plural)).toBe(expected);
    },
  );
});
