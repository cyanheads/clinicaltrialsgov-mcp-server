/**
 * @fileoverview Which of a study's uploaded documents a caller means: by file
 * name or URL, by kind, by the registry's label, or by naming none.
 * @module mcp-server/tools/utils/document-match
 */
import type { StudyDocument } from '@/services/clinical-trials/types.js';

/** What an uploaded file can hold. One file can hold all three. */
export const DOCUMENT_KINDS = ['protocol', 'sap', 'icf'] as const;
export type DocumentKind = (typeof DOCUMENT_KINDS)[number];

/**
 * One name of a kind, or a word that may stand beside one and says nothing of
 * which file is meant, at the start of what `nameKey` returns. Its groups are the
 * kinds.
 */
const KIND_WORDS =
  /(?:(?<protocol>(?:clinical )?(?:study |trial )?prot(?:ocol)?)|(?<sap>statistical analysis plan|sap)|(?<icf>(?:informed )?consent(?: form)?|icf)|a|and|document|file|pdf|the|with)(?: |$)/gy;

export function kindsOf(document: StudyDocument): DocumentKind[] {
  const holds = { protocol: document.hasProtocol, sap: document.hasSap, icf: document.hasIcf };
  return DOCUMENT_KINDS.filter((kind) => holds[kind]);
}

/** A name as two spellings of it compare: its letters and digits in lower case, every other run one space. */
const nameKey = (name: string) =>
  name
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .join(' ');

/** A file name, or the last part of a path or URL, without `.pdf`. */
const fileKey = (name: string) =>
  nameKey(name.split(/[?#]/)[0]?.split(/[/\\]/).at(-1) ?? '').replace(/ pdf$/, '');

/** The kinds `key` names, when it names kinds and nothing else: `prot sap` is a protocol and a SAP. */
function kindsNamed(key: string): DocumentKind[] {
  const words = [...key.matchAll(KIND_WORDS)];
  if (words.map(([word]) => word).join('') !== key) return [];
  return DOCUMENT_KINDS.filter((kind) => words.some(({ groups }) => groups?.[kind]));
}

/** The NCT ID in a request that names a file of another study than the one `studyIds` are the IDs of. */
export function foreignStudyId(request: string, studyIds: readonly string[]): string | undefined {
  const named = request.toUpperCase().match(/NCT\d{8}(?!\d)/g) ?? [];
  return named.some((id) => studyIds.includes(id)) ? undefined : named[0];
}

/**
 * The documents a caller's `request` may mean: more than one when it does not
 * settle on one, none when it fits none. Each reading is tried in turn and the
 * first that fits answers: the file it names, unless under another study's ID; a
 * label with the title the sponsor gave the file; every document holding all the
 * kinds it names or carrying it as that title, together, since a title can name a
 * kind the registry did not file it under. Without a request, the study's one
 * document, or its protocols when it has several documents, or all of them when
 * it has no protocol.
 *
 * @param studyIds - The IDs the study goes by in this call: the one asked for and the current one.
 */
export function matchingDocuments(
  documents: readonly StudyDocument[],
  request: string | undefined,
  studyIds: readonly string[],
): StudyDocument[] {
  if (request === undefined) {
    const protocols = documents.filter((document) => document.hasProtocol);
    return documents.length > 1 && protocols.length > 0 ? protocols : [...documents];
  }
  const key = nameKey(request);
  if (key === '') return [];
  const file = foreignStudyId(request, studyIds) === undefined ? fileKey(request) : undefined;
  const kinds = kindsNamed(key);
  // The registry writes "Study Protocol: Amendment 1", and "Study Protocol" when the sponsor gave no title.
  const titleOf = ({ label }: StudyDocument) => label?.split(/:(.*)/s)[1];
  const readings: Array<(document: StudyDocument) => boolean> = [
    ({ filename }) => fileKey(filename) === file,
    (document) => titleOf(document) !== undefined && nameKey(document.label ?? '') === key,
    (document) =>
      (kinds.length > 0 && kinds.every((kind) => kindsOf(document).includes(kind))) ||
      nameKey(titleOf(document) ?? '') === key,
  ];
  for (const reads of readings) {
    const fits = documents.filter(reads);
    if (fits.length > 0) return fits;
  }
  return [];
}
