/**
 * @fileoverview Types for the ClinicalTrials.gov API responses and service parameters.
 * @module services/clinical-trials/types
 */

/** Parameters for the ClinicalTrials.gov study search. */
export interface SearchParams {
  countTotal?: boolean | undefined;
  fields?: string[] | undefined;
  filterAdvanced?: string | undefined;
  filterGeo?: string | undefined;
  filterIds?: string[] | undefined;
  filterOverallStatus?: string[] | undefined;
  /**
   * Include studies whose `EnrollmentCount` is the upstream "unknown" sentinel
   * (`99999999`). Default behavior excludes them — the sentinel pollutes
   * `RANGE[N, MAX]` queries and `EnrollmentCount:desc` sorts. Set true to opt
   * out of the filter (e.g. when matching by eligibility, not enrollment).
   */
  includeUnknownEnrollment?: boolean | undefined;
  pageSize?: number | undefined;
  pageToken?: string | undefined;
  queryCond?: string | undefined;
  queryIntr?: string | undefined;
  queryLocn?: string | undefined;
  queryOutc?: string | undefined;
  querySpons?: string | undefined;
  queryTerm?: string | undefined;
  queryTitles?: string | undefined;
  sort?: string | undefined;
}

/** Parameters for a count-only request: the query and filters, with no paging, sort, or projection. */
export type CountParams = Omit<
  SearchParams,
  'countTotal' | 'fields' | 'pageSize' | 'pageToken' | 'sort'
>;

/** A study record from the API. Shape depends on fields selection. */
export type Study = Record<string, unknown>;

/** A `{ date, type }` pair, where `type` is the ACTUAL/ESTIMATED qualifier. */
export interface DateStruct {
  date?: string;
  type?: string;
}

/** An identifier with its issuing-registry provenance — `orgStudyIdInfo`, `secondaryIdInfos[]`. */
export interface StudyIdInfo {
  domain?: string;
  id?: string;
  link?: string;
  type?: string;
}

/** A study contact — central, per-site, or results point of contact. */
export interface StudyContact {
  email?: string;
  name?: string;
  phone?: string;
  phoneExt?: string;
  role?: string;
}

/** Location from a study's contactsLocationsModule. */
export interface StudyLocation {
  city?: string;
  contacts?: StudyContact[];
  country?: string;
  facility?: string;
  geoPoint?: { lat: number; lon: number };
  state?: string;
  status?: string;
  zip?: string;
}

/** MeSH-normalized browse module from derivedSection. */
export interface BrowseModule {
  ancestors?: Array<{ id?: string; term?: string }>;
  browseBranches?: Array<{ abbrev?: string; name?: string }>;
  browseLeaves?: Array<{ asFound?: string; id?: string; name?: string; relevance?: string }>;
  meshes?: Array<{ id?: string; term?: string }>;
}

/** A study outcome measure declared in the protocol (not the posted results). */
export interface ProtocolOutcome {
  description?: string;
  measure?: string;
  timeFrame?: string;
}

/** Typed subset of the raw study response for accessing common nested fields. */
export interface RawStudyShape {
  annotationSection?: {
    annotationModule?: {
      unpostedAnnotation?: {
        unpostedEvents?: Array<{ date?: string; dateUnknown?: boolean; type?: string }>;
        unpostedResponsibleParty?: string;
      };
      violationAnnotation?: {
        violationEvents?: Array<{
          creationDate?: string;
          dateUnknown?: boolean;
          description?: string;
          issuedDate?: string;
          postedDate?: string;
          releaseDate?: string;
          resetDate?: string;
          type?: string;
        }>;
      };
    };
  };
  derivedSection?: {
    conditionBrowseModule?: BrowseModule;
    interventionBrowseModule?: BrowseModule;
    miscInfoModule?: {
      removedCountries?: string[];
      submissionTracking?: {
        estimatedResultsFirstSubmitDate?: string;
        firstMcpInfo?: { postDateStruct?: DateStruct };
        submissionInfos?: Array<{
          mcpReleaseN?: number;
          releaseDate?: string;
          resetDate?: string;
          unreleaseDate?: string;
          unreleaseDateUnknown?: boolean;
        }>;
      };
      versionHolder?: string;
    };
  };
  documentSection?: {
    largeDocumentModule?: {
      largeDocs?: LargeDoc[];
      noSap?: boolean;
    };
  };
  hasResults?: boolean;
  protocolSection?: {
    armsInterventionsModule?: {
      armGroups?: Array<{
        description?: string;
        interventionNames?: string[];
        label?: string;
        type?: string;
      }>;
      interventions?: Array<{
        armGroupLabels?: string[];
        description?: string;
        name?: string;
        otherNames?: string[];
        type?: string;
      }>;
    };
    conditionsModule?: { conditions?: string[]; keywords?: string[] };
    contactsLocationsModule?: {
      centralContacts?: StudyContact[];
      locations?: StudyLocation[];
      overallOfficials?: Array<{ affiliation?: string; name?: string; role?: string }>;
    };
    descriptionModule?: { briefSummary?: string; detailedDescription?: string };
    designModule?: {
      bioSpec?: { description?: string; retention?: string };
      designInfo?: {
        allocation?: string;
        interventionModel?: string;
        interventionModelDescription?: string;
        maskingInfo?: { maskingDescription?: string; masking?: string; whoMasked?: string[] };
        observationalModel?: string;
        primaryPurpose?: string;
        timePerspective?: string;
      };
      enrollmentInfo?: { count?: number; type?: string };
      expandedAccessTypes?: { individual?: boolean; intermediate?: boolean; treatment?: boolean };
      nPtrsToThisExpAccNctId?: number;
      patientRegistry?: boolean;
      phases?: string[];
      studyType?: string;
      targetDuration?: string;
    };
    eligibilityModule?: {
      eligibilityCriteria?: string;
      genderBased?: boolean;
      genderDescription?: string;
      healthyVolunteers?: boolean;
      maximumAge?: string;
      minimumAge?: string;
      samplingMethod?: string;
      sex?: string;
      stdAges?: string[];
      studyPopulation?: string;
    };
    identificationModule?: {
      acronym?: string;
      briefTitle?: string;
      nctId?: string;
      nctIdAliases?: string[];
      officialTitle?: string;
      orgStudyIdInfo?: StudyIdInfo;
      organization?: { class?: string; fullName?: string };
      secondaryIdInfos?: StudyIdInfo[];
    };
    ipdSharingStatementModule?: {
      accessCriteria?: string;
      description?: string;
      infoTypes?: string[];
      ipdSharing?: string;
      timeFrame?: string;
      url?: string;
    };
    outcomesModule?: {
      otherOutcomes?: ProtocolOutcome[];
      primaryOutcomes?: ProtocolOutcome[];
      secondaryOutcomes?: ProtocolOutcome[];
    };
    oversightModule?: {
      fdaaa801Violation?: boolean;
      isFdaRegulatedDevice?: boolean;
      isFdaRegulatedDrug?: boolean;
      isPpsd?: boolean;
      isUnapprovedDevice?: boolean;
      isUsExport?: boolean;
      oversightHasDmc?: boolean;
    };
    referencesModule?: {
      availIpds?: Array<{ comment?: string; id?: string; type?: string; url?: string }>;
      references?: Array<{
        citation?: string;
        pmid?: string;
        retractions?: Array<{ pmid?: string; source?: string }>;
        type?: string;
      }>;
      seeAlsoLinks?: Array<{ label?: string; url?: string }>;
    };
    sponsorCollaboratorsModule?: {
      collaborators?: Array<{ class?: string; name?: string }>;
      leadSponsor?: { class?: string; name?: string };
      responsibleParty?: {
        investigatorAffiliation?: string;
        investigatorFullName?: string;
        investigatorTitle?: string;
        oldNameTitle?: string;
        oldOrganization?: string;
        type?: string;
      };
    };
    statusModule?: {
      completionDateStruct?: DateStruct;
      delayedPosting?: boolean;
      dispFirstPostDateStruct?: DateStruct;
      dispFirstSubmitDate?: string;
      dispFirstSubmitQcDate?: string;
      expandedAccessInfo?: {
        hasExpandedAccess?: boolean;
        nctId?: string;
        statusForNctId?: string;
      };
      lastKnownStatus?: string;
      lastUpdatePostDateStruct?: DateStruct;
      lastUpdateSubmitDate?: string;
      overallStatus?: string;
      primaryCompletionDateStruct?: DateStruct;
      resultsFirstPostDateStruct?: DateStruct;
      resultsFirstSubmitDate?: string;
      resultsFirstSubmitQcDate?: string;
      resultsWaived?: boolean;
      startDateStruct?: DateStruct;
      statusVerifiedDate?: string;
      studyFirstPostDateStruct?: DateStruct;
      studyFirstSubmitDate?: string;
      studyFirstSubmitQcDate?: string;
      whyStopped?: string;
    };
  };
  resultsSection?: Record<string, Record<string, unknown>>;
}

/** A registry total must count whole studies, including a reported zero. */
export function isStudyCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** Paginated studies response from GET /studies. */
export interface PagedStudiesResponse {
  nextPageToken?: string;
  studies: Study[];
  totalCount?: number;
}

/**
 * Field value statistics from GET /stats/field/values.
 *
 * Upstream keys the statistics shape on `type`, omitting the keys a variant
 * does not carry rather than nulling them:
 *
 * | `type`              | Variant fields                              |
 * | :------------------ | :------------------------------------------ |
 * | `ENUM`, `STRING`    | `uniqueValuesCount`, `topValues`, `longest` |
 * | `BOOLEAN`           | `trueCount`, `falseCount`                   |
 * | `INTEGER`, `NUMBER` | `min`, `max`, `avg` (numeric)               |
 * | `DATE`              | `min`, `max` (strings), `formats`           |
 *
 * `longest` is STRING-only. `min`/`max`/`avg` are each individually optional,
 * so a DATE field can legally report `formats` alone.
 */
export interface FieldValueStats {
  /** Mean value. INTEGER/NUMBER only. */
  avg?: number;
  falseCount?: number;
  field: string;
  /**
   * Date patterns observed in this field, e.g. `["yyyy-MM", "yyyy-MM-dd"]`.
   * DATE only, and the only required member of the DATE variant.
   */
  formats?: string[];
  /** Longest recorded value, its character length, and the study carrying it. STRING only. */
  longest?: { value: string; length: number; nctId: string };
  /**
   * Largest value — a number for INTEGER/NUMBER, a date string for DATE. Date
   * strings keep the upstream precision verbatim, including partial forms like
   * `"2099-01"`; never coerce them through `Date`.
   */
  max?: number | string;
  /** Smallest value — a number for INTEGER/NUMBER, a date string for DATE. See `max`. */
  min?: number | string;
  missingStudiesCount: number;
  /**
   * Whether the field is multi-valued — repeated in the data model, so a single
   * study can carry several values and the per-value `studiesCount` buckets sum
   * above the study total. Covers both an array-typed leaf (`Phase`) and a
   * scalar leaf under a repeated ancestor object (`LocationCountry`, one per
   * site), record and index-only pieces alike. Derived from a metadata node
   * `type` ending in `[]` on the leaf or anywhere above it. Absent for a
   * single-valued field, and for a piece the call could not settle (metadata
   * unavailable, or listed by neither the record nor the index-only tier),
   * which the response's notice names.
   */
  multiValued?: boolean;
  piece: string;
  topValues?: Array<{ value: string; studiesCount: number }>;
  trueCount?: number;
  type: string;
  uniqueValuesCount?: number;
}

/** Field node from GET /studies/metadata. */
export interface FieldNode {
  /** Legacy names upstream also resolves inside `AREA[…]` (`OVERALL-STATUS`, `SPONSOR`). */
  altPieceNames?: string[];
  children?: FieldNode[];
  description?: string;
  /**
   * Set on the pieces of an earlier data model only `includeHistoricOnly=true`
   * lists. No record holds one and every parameter refuses it, so the service
   * drops these nodes as it reads the tree (withoutHistoric).
   */
  historicOnly?: boolean;
  /**
   * Set on the search-index pieces only `includeIndexedOnly=true` lists
   * (`NumLocations`, `StudyFirstPostYear`): AREA[] and `sort` take them, but they
   * hold no record value, so `fields` does not. Absent on every record field.
   */
  indexedOnly?: boolean;
  isEnum?: boolean;
  name: string;
  piece?: string;
  sourceType?: string;
  /** The field's label in the registry's own data-element definitions (`Enrollment` for EnrollmentCount). Absent on some 70 fields. */
  title?: string;
  type?: string;
}

/**
 * One document type's search areas from GET /studies/search-areas — the
 * registry lists one, `Study`. Each area (`ConditionSearch`, `LocationSearch`)
 * is a name AREA[] searches as a group of fields; `sort` refuses it.
 */
export interface SearchAreaGroup {
  areas: Array<{ name: string }>;
  name: string;
}

/** A document as the record lists it: every field ClinicalTrials.gov gives. */
export interface LargeDoc {
  date?: string;
  /**
   * Where the document can be retrieved. Constructed by this server from
   * the CDN's observed layout — upstream returns no URL — and absent when
   * the entry carries no `filename` to build one from.
   */
  downloadUrl?: string;
  filename?: string;
  hasIcf?: boolean;
  hasProtocol?: boolean;
  hasSap?: boolean;
  label?: string;
  size?: number;
  typeAbbrev?: string;
  uploadDate?: string;
}

/** A document that has a file to read. */
export type StudyDocument = LargeDoc & { downloadUrl: string; filename: string };

/** A study's uploaded documents, under its current NCT ID. */
export interface StudyDocuments {
  documents: StudyDocument[];
  nctId: string;
}
