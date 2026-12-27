/**
 * @fileoverview Reads the text of a study's uploaded protocol, statistical
 * analysis plan, or consent form: its outline, the passages holding given words,
 * or whole pages.
 * @module mcp-server/tools/definitions/get-study-document.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { markdown } from '@cyanheads/mcp-ts-core/utils';
import { getClinicalTrialsService } from '@/services/clinical-trials/clinical-trials-service.js';
import type { StudyDocument } from '@/services/clinical-trials/types.js';
import { getStudyDocumentService } from '@/services/study-documents/study-document-service.js';
import { nctIdSchema } from '../utils/_schemas.js';
import {
  DOCUMENT_KINDS,
  foreignStudyId,
  kindsOf,
  matchingDocuments,
} from '../utils/document-match.js';
import { isSearchable, searchPages } from '../utils/document-search.js';
import { countLabel, inlineText, inlineUrl } from '../utils/format-helpers.js';
import { formatPageList, pagesWithin, parsePageRanges } from '../utils/page-ranges.js';
import {
  blankValueMessage,
  firstBlankListParam,
  firstBlankParam,
  omitEmptyStrings,
  toArray,
} from '../utils/query-helpers.js';
import { RECOVERY_HINTS } from '../utils/recovery-hints.js';

/** Documents as a message lists them: each file name, with the registry's label and the document's date. */
const listDocuments = (documents: readonly StudyDocument[]) =>
  documents
    .map(({ date, filename, label }) => {
      const facts = [label, date].filter(Boolean).join(', ');
      return facts ? `${filename} (${facts})` : filename;
    })
    .join('; ');

/** The pages an answer covers: the whole document, or the ones a caller asked for. */
interface PageScope {
  pages: ReadonlyArray<{ page: number; text: string }>;
  whole: boolean;
}

/** Some of a scope's pages as the subject of a sentence, with the verb `have`. */
function pagesHave(some: readonly number[], { pages, whole }: PageScope): string {
  const list = formatPageList(some);
  const verb = some.length === 1 ? 'has' : 'have';
  if (some.length < pages.length) {
    return `${some.length} of the ${whole ? 'document’s ' : ''}${pages.length} pages${whole ? '' : ' asked for'} (${list}) ${verb}`;
  }
  if (whole) return 'Every page of the document has';
  return some.length === 1 ? `Page ${list} has` : `Every page asked for (${list}) has`;
}

const documentSchema = z.object({
  filename: z.string().describe('File name, which `document` takes.'),
  label: z
    .string()
    .optional()
    .describe('The registry’s name for the document, with any title the sponsor gave it.'),
  kinds: z
    .array(z.enum(DOCUMENT_KINDS))
    .describe('What the file holds. One file can hold a protocol, a SAP, and a consent form.'),
  date: z.string().optional().describe('Date on the document, as the sponsor entered it.'),
  uploadDate: z.string().optional().describe('When the file was uploaded to ClinicalTrials.gov.'),
  downloadUrl: z.string().describe('Where ClinicalTrials.gov serves the PDF.'),
});
type DocumentFacts = z.infer<typeof documentSchema>;

function documentFacts(document: StudyDocument): DocumentFacts {
  const { date, downloadUrl, filename, label, uploadDate } = document;
  return {
    filename,
    ...(label ? { label } : {}),
    kinds: kindsOf(document),
    ...(date ? { date } : {}),
    ...(uploadDate ? { uploadDate } : {}),
    downloadUrl,
  };
}

function documentLine(document: DocumentFacts): string {
  return [
    `${inlineText(document.filename)} (${document.kinds.join(', ')})`,
    inlineText(document.label),
    document.date && `dated ${inlineText(document.date)}`,
    document.uploadDate && `uploaded ${inlineText(document.uploadDate)}`,
    inlineUrl(document.downloadUrl),
  ]
    .filter(Boolean)
    .join(' | ');
}

/** The PDF's own words, verbatim in a fence no line of theirs can close. */
const verbatim = (text: string) => markdown().codeBlock(text).build().trimEnd();

export const getStudyDocument = tool('clinicaltrials_get_study_document', {
  description:
    'Read the text of the protocol, statistical analysis plan (SAP), or informed consent form a sponsor uploaded to a study: what the study record leaves out, such as power assumptions, interim analyses, full eligibility criteria, and visit schedules. Pass find for the passages holding given words, or pages for whole pages; with neither, the answer is the page count and the PDF’s outline. The text comes from the PDF as the sponsor wrote it, one line per printed line, with � for a character its font does not name. A table’s cells come row by row without their columns, so read which visit or arm a mark belongs to from the PDF at downloadUrl. Text inside a picture (a scanned page, or a flowchart or table pasted as an image) cannot be read or found here. pagesWithoutText lists the pages with little or no other text. About one study in ten has a document; clinicaltrials_get_study_record lists a study’s documents under documentSection.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },

  errors: [
    {
      reason: 'blank_value',
      code: JsonRpcErrorCode.ValidationError,
      when: 'document, find, or pages was supplied with a whitespace-only value, find with an empty list or a blank entry, or a find entry holds no letter or digit. An empty string is read as that parameter omitted.',
      recovery: RECOVERY_HINTS.blank_value,
    },
    {
      reason: 'pages_invalid',
      code: JsonRpcErrorCode.ValidationError,
      when: 'pages is not a list of page numbers and ranges counting from 1, or every page it names is past the end of the document.',
      recovery:
        'Give positions in the PDF, counting from 1, such as "82", "82-84", or "82-84, 90". Call the tool without pages to get the document’s page count and outline.',
    },
    {
      reason: 'study_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The provided NCT ID does not match any study at ClinicalTrials.gov.',
      recovery: RECOVERY_HINTS.study_not_found,
      thrownBy: 'service',
    },
    {
      reason: 'no_documents',
      code: JsonRpcErrorCode.NotFound,
      when: 'The study exists and has no protocol, SAP, or consent form uploaded.',
      recovery:
        'Read the criteria, outcomes, and design the registry does hold with clinicaltrials_get_study_record; its references can name a published protocol. Do not retry this study.',
    },
    {
      reason: 'document_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'document names no file or kind of document the study has.',
      recovery:
        'Set document to one of the filenames the message lists, or to protocol, sap, or icf.',
    },
    {
      reason: 'document_ambiguous',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Several of the study’s documents fit: it has more than one of the kind document names, or document was omitted and the study has several documents and not exactly one protocol.',
      recovery: 'Set document to one of the filenames the message lists.',
    },
    {
      reason: 'document_unavailable',
      code: JsonRpcErrorCode.NotFound,
      when: 'The record lists the document and the ClinicalTrials.gov file server answered HTTP 404 for its file.',
      recovery:
        'Try the study’s other documents, if it has any. Otherwise tell the user the registry lists this file but does not serve it.',
      retryable: false,
      thrownBy: 'service',
    },
    {
      reason: 'document_unreadable',
      code: JsonRpcErrorCode.SerializationError,
      when: 'The file arrived whole and cannot be opened: it is empty, damaged, not a PDF, or password-protected. A scan opens, and is answered with pagesWithoutText.',
      recovery:
        'Do not retry it. Try the study’s other documents, if it has any, or give the user the file’s URL to open.',
      retryable: false,
      thrownBy: 'service',
    },
    {
      reason: 'document_too_large',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The file is over the size this server reads, twice that of the largest document the registry lists.',
      recovery: 'Do not retry it. Give the user the file’s URL to open.',
      retryable: false,
      thrownBy: 'service',
    },
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: 'ClinicalTrials.gov answered the last attempt with HTTP 429, and no other could follow.',
      recovery: RECOVERY_HINTS.rate_limited,
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'request_queue_full',
      code: JsonRpcErrorCode.RateLimited,
      when: 'This server’s own request queue had no place within the call’s time budget for the study request, so it was not sent.',
      recovery: RECOVERY_HINTS.request_queue_full,
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'retry_deadline_exceeded',
      code: JsonRpcErrorCode.Timeout,
      when: 'The call’s time budget ran out before the study record and the document’s text were both read.',
      recovery: RECOVERY_HINTS.document_deadline_exceeded,
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'upstream_timeout',
      code: JsonRpcErrorCode.Timeout,
      when: 'ClinicalTrials.gov answered the last attempt with HTTP 504 or 408, or sent no complete answer to it within the per-attempt timeout.',
      recovery: RECOVERY_HINTS.document_timeout,
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'upstream_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The last attempt failed on ClinicalTrials.gov’s side: HTTP 500, 502, or 503, a dropped connection, a file cut short, or an HTML page in place of the record or the PDF.',
      recovery: RECOVERY_HINTS.upstream_unavailable,
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'upstream_rejected',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'ClinicalTrials.gov refused the request with a redirect, HTTP 501, or a 4xx such as 401, 403, or 410.',
      recovery: RECOVERY_HINTS.upstream_rejected,
      retryable: false,
      thrownBy: 'service',
    },
  ],

  inputAliases: { filename: 'document', query: 'find', page: 'pages' },

  input: z.object({
    nctId: nctIdSchema.describe(
      'NCT identifier of the study, `NCT` followed by 8 digits (e.g., `NCT04184622`).',
    ),
    document: z
      .string()
      .optional()
      .describe(
        'Which of the study’s documents to read: protocol, sap, or icf (consent form), or a filename from the record such as "Prot_000.pdf". Omit for the study’s only document, or its only protocol when it has several.',
      ),
    find: z
      .union([
        z.string().describe('One word or phrase.'),
        z
          .array(z.string())
          .describe('Several words or phrases; passages holding any of them come back.'),
      ])
      .optional()
      .describe(
        'Words to look for, e.g. "sample size" or ["interim analysis", "alpha spending"]. An entry is one phrase, never split, and is found only where it stands together on one page: one that wraps inside a table cell is cut by the cells beside it, so look for one word of it. Case, accents, line breaks, spaces, hyphens, and quote style are ignored. A match starts at the start of a word (anywhere in scripts such as Chinese, Thai, or Arabic): endpoint finds endpoints, blind does not find unblinded. A plural finds its singular too. A number matches whole: day 1 does not find day 14, nor 5 mg 2.5 mg; 1500 finds 1,500, and 0.05 finds .05. An entry of three characters or fewer matches whole words and their plurals only. No synonym lookup: list the names a thing may go by.',
      ),
    pages: z
      .string()
      .optional()
      .describe(
        'Pages to return whole, or with find the pages to search: "82", "82-84", "82-84, 90". Positions in the PDF counting from 1, as outline and passages give them; the number printed on a page is often lower. A page holds about 2,000 characters, a dense one 5,000 or more.',
      ),
    contextLines: z
      .number()
      .int()
      .min(0)
      .default(2)
      .describe('With find: lines of text kept before and after a matching line. Default 2.'),
    limit: z
      .number()
      .int()
      .min(1)
      .default(20)
      .describe(
        'With find: most passages to return. Default 20. terms counts every match whatever the limit.',
      ),
    offset: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe('With find: passages to skip. Continue from nextOffset until it is absent.'),
  }),

  output: z.object({
    nctId: z
      .string()
      .describe(
        'Current NCT ID of the study, which differs from the one asked for when that is a previous ID.',
      ),
    document: documentSchema.describe('The document read.'),
    totalPages: z.number().int().describe('Pages in the PDF.'),
    characters: z
      .number()
      .int()
      .describe('Characters of text in the whole document, about four to a token.'),
    pagesWithoutText: z
      .string()
      .optional()
      .describe(
        'Pages with little or no text past a running header or footer, as a page list: scans, figures, blank or damaged pages. What they show beyond their text is not in this answer. With pages, only those among the pages asked for.',
      ),
    garbledPages: z
      .string()
      .optional()
      .describe(
        'Pages where letters, on some lines or all, come out as other characters because the PDF’s font does not say which letter each is, so find misses what is written there. With pages, only those among the pages asked for.',
      ),
    outline: z
      .array(
        z
          .object({
            level: z.number().int().describe('Depth of the entry, 1 for a top-level one.'),
            title: z.string().describe('Section title.'),
            page: z.number().int().optional().describe('PDF page it opens.'),
          })
          .describe('One bookmark.'),
      )
      .optional()
      .describe('The PDF’s bookmarks in order, without find or pages. Empty when it has none.'),
    contentsPages: z
      .string()
      .optional()
      .describe(
        'Pages holding a printed table of contents, when the PDF has no bookmarks. The numbers printed in it can be lower than the PDF pages.',
      ),
    terms: z
      .array(
        z
          .object({
            term: z.string().describe('The entry of find.'),
            matches: z
              .number()
              .int()
              .describe(
                'Times it occurs in the text of the pages searched, text inside scans and pictures not included.',
              ),
            onPages: z
              .string()
              .optional()
              .describe('PDF pages it occurs on, as `pages` takes them.'),
          })
          .describe('What one entry of find came to.'),
      )
      .optional()
      .describe('With find: every entry with its matches, whatever the limit.'),
    passages: z
      .array(
        z
          .object({
            page: z.number().int().describe('PDF page.'),
            terms: z.array(z.string()).describe('The entries of find it holds.'),
            matches: z
              .number()
              .int()
              .describe('Matches in it, counting each entry of find on its own.'),
            text: z.string().describe('Lines of the page as the PDF has them.'),
          })
          .describe('Matching lines with their context. Matches whose context touches share one.'),
      )
      .optional()
      .describe('With find: the passages holding a match, in page order.'),
    totalPassages: z
      .number()
      .int()
      .optional()
      .describe('With find: passages before offset and limit.'),
    nextOffset: z
      .number()
      .int()
      .optional()
      .describe('With find: the offset of the next passage. Absent when none is left.'),
    pages: z
      .array(
        z
          .object({
            page: z.number().int().describe('PDF page.'),
            text: z.string().describe('The page’s text. Empty when none could be read.'),
          })
          .describe('One page.'),
      )
      .optional()
      .describe('With pages and no find: each page asked for.'),
    otherDocuments: z
      .array(documentSchema.describe('A document not read here.'))
      .describe('The study’s other documents.'),
  }),

  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'What the answer leaves out: scanned or unreadable pages, passages past the limit, pages past the end, and the study’s other documents when none was named.',
      ),
  },
  // A sponsor's title goes into the notice, and reads as itself in content[] only escaped.
  enrichmentTrailer: { notice: { render: (notice) => `> ${inlineText(notice)}` } },

  async handler(rawInput, ctx) {
    const input = omitEmptyStrings(rawInput);
    const terms = input.find === undefined ? undefined : [...new Set(toArray(input.find))];
    const blankParam =
      firstBlankParam({ document: input.document, pages: input.pages }) ??
      firstBlankListParam({ find: terms });
    if (blankParam) {
      throw ctx.fail('blank_value', blankValueMessage(blankParam), { param: blankParam });
    }
    const unsearchable = terms?.find((term) => !isSearchable(term));
    if (unsearchable !== undefined) {
      throw ctx.fail(
        'blank_value',
        `Parameter 'find' was supplied with the entry '${unsearchable}', which holds no letter or digit to match on.`,
        { param: 'find', value: unsearchable },
      );
    }
    const ranges = input.pages === undefined ? undefined : parsePageRanges(input.pages);
    if (input.pages !== undefined && ranges === undefined) {
      throw ctx.fail(
        'pages_invalid',
        `'${input.pages}' is not a list of page numbers. Pages count from 1.`,
        { param: 'pages', value: input.pages },
      );
    }

    const { documents, nctId } = await getClinicalTrialsService().getStudyDocuments(
      rawInput.nctId,
      ctx,
    );
    if (documents.length === 0) {
      throw ctx.fail(
        'no_documents',
        `${nctId} has no protocol, statistical analysis plan, or consent form uploaded.`,
        { nctId },
      );
    }
    const studyIds = [rawInput.nctId, nctId];
    const matching = matchingDocuments(documents, input.document, studyIds);
    const [document] = matching;
    if (document === undefined) {
      const otherStudy = foreignStudyId(input.document ?? '', studyIds);
      const misfit =
        otherStudy === undefined
          ? `${nctId} has no document '${input.document}'. It has`
          : `'${input.document}' names ${otherStudy}, not ${nctId}, which has`;
      throw ctx.fail('document_not_found', `${misfit} ${listDocuments(documents)}.`, {
        nctId,
        filenames: documents.map(({ filename }) => filename),
      });
    }
    if (matching.length > 1) {
      const choices = input.document === undefined ? documents : matching;
      throw ctx.fail(
        'document_ambiguous',
        `${nctId} has ${choices.length} documents${input.document === undefined ? '' : ` that '${input.document}' fits`}: ${listDocuments(choices)}.`,
        { nctId, filenames: choices.map(({ filename }) => filename) },
      );
    }

    const read = await getStudyDocumentService().read(document, ctx);
    const totalPages = read.pages.length;
    const chosen = ranges && pagesWithin(ranges, totalPages);
    if (chosen && chosen.pages.length === 0) {
      throw ctx.fail(
        'pages_invalid',
        `'${input.pages}' is past the end of ${document.filename}, which has ${countLabel(totalPages, 'page')}.`,
        { param: 'pages', value: input.pages, totalPages },
      );
    }
    const scope: PageScope = {
      pages: read.pages.flatMap((text, index) =>
        chosen && !chosen.pages.includes(index + 1) ? [] : [{ page: index + 1, text }],
      ),
      whole: chosen === undefined || chosen.pages.length === totalPages,
    };
    const inScope = (pages: readonly number[]) =>
      pages.filter((page) => chosen?.pages.includes(page) ?? true);
    const textless = inScope(read.textlessPages);
    const garbled = inScope(read.garbledPages);
    const others = documents.filter((other) => other !== document);

    const searched = terms && searchPages(scope.pages, terms, input.contextLines);
    const shown = searched?.passages.slice(input.offset, input.offset + input.limit);
    const shownTo = input.offset + (shown?.length ?? 0);
    const nextOffset =
      searched && shown?.length && shownTo < searched.passages.length ? shownTo : undefined;

    const notices: string[] = [];
    if (input.document === undefined && others.length > 0) {
      notices.push(
        `Read from ${document.filename}, the study’s only protocol. Not read: ${listDocuments(others)}. Name one in document to read it.`,
      );
    }
    if (chosen?.pastEnd) {
      notices.push(`The document ends at page ${totalPages}; pages past it were left out.`);
    }
    // Where no page can be read, the notices on scans and garbled letters say why nothing was found.
    const readable = scope.pages.some(
      ({ page }) => !textless.includes(page) && !garbled.includes(page),
    );
    if (searched?.passages.length === 0 && readable) {
      notices.push(
        `No match in the text of the ${scope.whole ? 'document' : 'pages asked for'}. An entry of find is one phrase; pass several as a list. Try a shorter phrase, one word of it, or another name for the same thing. Text inside a picture, such as a flowchart, is not searched.`,
      );
    } else if (searched?.passages.length && shown?.length === 0) {
      notices.push(
        `offset ${input.offset} is past the last of ${countLabel(searched.passages.length, 'passage')}. Pass a lower one.`,
      );
    } else if (searched && nextOffset !== undefined) {
      notices.push(
        `Passages ${input.offset + 1}-${shownTo} of ${searched.passages.length}. Pass offset: ${nextOffset} for the next ones, or raise limit.`,
      );
    }
    if (textless.length > 0) {
      const causes =
        read.missingCharacterMaps.length > 0
          ? 'scans, figures, blank or damaged pages, or text in the encoding named below'
          : 'scans, figures, blank or damaged pages';
      notices.push(
        `${pagesHave(textless, scope)} little or no text past a running header or footer: ${causes}. What such a page shows beyond its text cannot be found or read here; open downloadUrl to see it.`,
      );
    }
    if (!searched && !chosen && read.outline.length === 0 && readable) {
      notices.push(
        read.contentsPages.length > 0
          ? `The PDF has no bookmarks. Its table of contents is on PDF pages ${formatPageList(read.contentsPages)}.`
          : 'The PDF has no bookmarks. Pass find to locate a section, or pages to read from the start.',
      );
    }
    if (garbled.length > 0) {
      notices.push(
        `${pagesHave(garbled, scope)} letters that come out as other characters, so find misses what is written there. Open downloadUrl to read it.`,
      );
    }
    if (read.missingCharacterMaps.length > 0) {
      notices.push(
        `Text in a font encoded with ${read.missingCharacterMaps.join(', ')} could not be read and is missing here, so find misses it. Open downloadUrl to read it.`,
      );
    }
    if (notices.length > 0) ctx.enrich.notice(notices.join(' '));

    ctx.log.info('Study document read', { nctId, filename: document.filename, totalPages });
    return {
      nctId,
      document: documentFacts(document),
      totalPages,
      characters: read.characters,
      ...(textless.length > 0 ? { pagesWithoutText: formatPageList(textless) } : {}),
      ...(garbled.length > 0 ? { garbledPages: formatPageList(garbled) } : {}),
      ...(!terms && !chosen
        ? {
            outline: read.outline,
            ...(read.outline.length === 0 && read.contentsPages.length > 0
              ? { contentsPages: formatPageList(read.contentsPages) }
              : {}),
          }
        : {}),
      ...(searched
        ? {
            terms: searched.terms.map(({ matches, pages, term }) => ({
              term,
              matches,
              ...(pages.length > 0 ? { onPages: formatPageList(pages) } : {}),
            })),
            passages: shown,
            totalPassages: searched.passages.length,
            ...(nextOffset === undefined ? {} : { nextOffset }),
          }
        : {}),
      ...(chosen && !searched ? { pages: [...scope.pages] } : {}),
      otherDocuments: others.map(documentFacts),
    };
  },

  format: (result) => {
    const lines = [
      `# ${inlineText(result.nctId)}`,
      `**Document:** ${documentLine(result.document)}`,
      `**Pages:** ${result.totalPages} | **Characters:** ${result.characters}`,
    ];
    if (result.pagesWithoutText)
      lines.push(`**Pages with little or no text:** ${result.pagesWithoutText}`);
    if (result.garbledPages) lines.push(`**Garbled pages:** ${result.garbledPages}`);
    if (result.contentsPages) lines.push(`**Table of contents on pages:** ${result.contentsPages}`);
    if (result.outline?.length === 0) lines.push('**Outline:** none');
    if (result.outline?.length) {
      lines.push('', '## Outline');
      for (const { level, page, title } of result.outline) {
        lines.push(
          `${'  '.repeat(level - 1)}- ${inlineText(title)} (${page === undefined ? '' : `page ${page}, `}level ${level})`,
        );
      }
    }
    if (result.terms) {
      lines.push('', '## Matches');
      for (const { matches, onPages, term } of result.terms) {
        lines.push(
          `- "${inlineText(term)}": ${countLabel(matches, 'match', 'matches')}${onPages ? ` (PDF pages ${onPages})` : ''}`,
        );
      }
      // The blank line keeps this out of the last list item.
      lines.push(
        '',
        `**Passages in all:** ${result.totalPassages}${result.nextOffset === undefined ? '' : ` | **Next offset:** ${result.nextOffset}`}`,
      );
    }
    for (const { matches, page, terms, text } of result.passages ?? []) {
      lines.push(
        '',
        `### Page ${page}: ${countLabel(matches, 'match', 'matches')} (${terms.map((term) => `"${inlineText(term)}"`).join(', ')})`,
        verbatim(text),
      );
    }
    for (const { page, text } of result.pages ?? []) {
      lines.push('', `## Page ${page}`, text ? verbatim(text) : 'Nothing could be read here.');
    }
    if (result.otherDocuments.length > 0) {
      lines.push('', '## Other documents');
      for (const other of result.otherDocuments) lines.push(`- ${documentLine(other)}`);
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
