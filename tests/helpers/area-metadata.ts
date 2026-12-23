/**
 * @fileoverview A slice of the live `/studies/metadata` tree (captured
 * 2026-11-02) for AREA[] field-name tests: STRUCT groups beside their leaf
 * pieces, and the legacy `altPieceNames` upstream also resolves — including the
 * two lowered forms (`collaborator`, `intervention`) that name a STRUCT piece and
 * a leaf's alt name at once.
 * @module tests/helpers/area-metadata
 */

import {
  buildAreaIndex,
  type FieldIndexEntry,
  flattenMetadata,
} from '@/services/clinical-trials/field-search.js';
import type { FieldNode, SearchAreaGroup } from '@/services/clinical-trials/types.js';

/** Node fields kept verbatim from upstream: name, piece, sourceType, type, altPieceNames. */
export const AREA_METADATA: FieldNode[] = [
  {
    name: 'protocolSection',
    piece: 'ProtocolSection',
    sourceType: 'STRUCT',
    type: 'ProtocolSection',
    children: [
      {
        name: 'identificationModule',
        piece: 'IdentificationModule',
        sourceType: 'STRUCT',
        type: 'IdentificationModule',
        children: [{ name: 'nctId', piece: 'NCTId', sourceType: 'TEXT', type: 'nct' }],
      },
      {
        name: 'statusModule',
        piece: 'StatusModule',
        sourceType: 'STRUCT',
        type: 'StatusModule',
        children: [
          {
            name: 'overallStatus',
            piece: 'OverallStatus',
            sourceType: 'TEXT',
            type: 'Status',
            altPieceNames: ['OVERALL-STATUS'],
          },
          {
            name: 'studyFirstSubmitQcDate',
            piece: 'StudyFirstSubmitQCDate',
            sourceType: 'DATE',
            type: 'NormalizedDate',
            altPieceNames: ['STUDY-FIRST-SUBMITTED-QC'],
          },
        ],
      },
      {
        name: 'sponsorCollaboratorsModule',
        piece: 'SponsorCollaboratorsModule',
        sourceType: 'STRUCT',
        type: 'SponsorCollaboratorsModule',
        children: [
          {
            name: 'leadSponsor',
            piece: 'LeadSponsor',
            sourceType: 'STRUCT',
            type: 'Sponsor',
            children: [
              {
                name: 'name',
                piece: 'LeadSponsorName',
                sourceType: 'TEXT',
                type: 'text',
                altPieceNames: ['SPONSOR', 'LEAD-SPONSOR'],
              },
              {
                name: 'class',
                piece: 'LeadSponsorClass',
                sourceType: 'TEXT',
                type: 'AgencyClass',
                altPieceNames: ['LEAD-SPONSOR-CLASS'],
              },
            ],
          },
          {
            name: 'collaborators',
            piece: 'Collaborator',
            sourceType: 'STRUCT',
            type: 'Sponsor[]',
            children: [
              {
                name: 'name',
                piece: 'CollaboratorName',
                sourceType: 'TEXT',
                type: 'text',
                altPieceNames: ['COLLABORATOR'],
              },
              {
                name: 'class',
                piece: 'CollaboratorClass',
                sourceType: 'TEXT',
                type: 'AgencyClass',
                altPieceNames: ['COLLABORATOR-CLASS'],
              },
            ],
          },
        ],
      },
      {
        name: 'armsInterventionsModule',
        piece: 'ArmsInterventionsModule',
        sourceType: 'STRUCT',
        type: 'ArmsInterventionsModule',
        children: [
          {
            name: 'interventions',
            piece: 'Intervention',
            sourceType: 'STRUCT',
            type: 'Intervention[]',
            children: [
              {
                name: 'type',
                piece: 'InterventionType',
                sourceType: 'TEXT',
                type: 'InterventionType',
                altPieceNames: ['INTERVENTION-TYPE', 'INTERVENTION-TYPES'],
              },
              {
                name: 'name',
                piece: 'InterventionName',
                sourceType: 'TEXT',
                type: 'text',
                altPieceNames: ['INTERVENTION', 'INTERVENTIONS', 'INTERVENTION-NAME'],
              },
            ],
          },
        ],
      },
      {
        name: 'contactsLocationsModule',
        piece: 'ContactsLocationsModule',
        sourceType: 'STRUCT',
        type: 'ContactsLocationsModule',
        children: [
          {
            name: 'locations',
            piece: 'Location',
            sourceType: 'STRUCT',
            type: 'Location[]',
            children: [
              {
                name: 'status',
                piece: 'LocationStatus',
                sourceType: 'TEXT',
                type: 'RecruitmentStatus',
                altPieceNames: ['LOCATION-STATUS'],
              },
              {
                name: 'city',
                piece: 'LocationCity',
                sourceType: 'TEXT',
                type: 'GeoName',
                altPieceNames: ['LOCATION-CITY', 'CITY'],
              },
            ],
          },
        ],
      },
    ],
  },
  {
    name: 'resultsSection',
    piece: 'ResultsSection',
    sourceType: 'STRUCT',
    type: 'ResultsSection',
    children: [
      {
        name: 'moreInfoModule',
        piece: 'MoreInfoModule',
        sourceType: 'STRUCT',
        type: 'MoreInfoModule',
        children: [
          {
            name: 'certainAgreement',
            piece: 'CertainAgreement',
            sourceType: 'STRUCT',
            type: 'CertainAgreement',
            children: [
              {
                name: 'piSponsorEmployee',
                piece: 'AgreementPISponsorEmployee',
                sourceType: 'BOOLEAN',
                type: 'boolean',
              },
            ],
          },
        ],
      },
    ],
  },
];

/** The `STRUCT` pieces of AREA_METADATA: names AREA[] refuses, so no rewrite or suggestion may land on one. */
export const STRUCT_PIECES = new Set(
  flattenMetadata(AREA_METADATA)
    .filter((e) => e.sourceType === 'STRUCT')
    .map((e) => e.piece),
);

/** The AREA index the service builds from AREA_METADATA. */
export const areaIndex = () => buildAreaIndex(flattenMetadata(AREA_METADATA));

/**
 * Insert each `additions[path]` among the children of the node at that dot path
 * (node names from the root), leaving `tree` untouched.
 */
function graft(
  tree: FieldNode[],
  additions: Record<string, FieldNode[]>,
  parent = '',
): FieldNode[] {
  return tree.map((node) => {
    const path = parent ? `${parent}.${node.name}` : node.name;
    const children = [...graft(node.children ?? [], additions, path), ...(additions[path] ?? [])];
    return children.length > 0 ? { ...node, children } : node;
  });
}

/**
 * The default `/studies/metadata` read for the index-only and search-area tests:
 * AREA_METADATA plus the record pieces those tests name — BriefTitle,
 * LastUpdatePostDate, Condition — with node fields verbatim from the live tree
 * (captured 2026-11-03).
 */
export const RECORD_METADATA = graft(AREA_METADATA, {
  protocolSection: [
    {
      name: 'conditionsModule',
      piece: 'ConditionsModule',
      sourceType: 'STRUCT',
      type: 'ConditionsModule',
      children: [
        {
          name: 'conditions',
          piece: 'Condition',
          sourceType: 'TEXT',
          type: 'text[]',
          altPieceNames: ['CONDITIONS'],
        },
      ],
    },
  ],
  'protocolSection.identificationModule': [
    {
      name: 'briefTitle',
      piece: 'BriefTitle',
      sourceType: 'TEXT',
      type: 'text',
      altPieceNames: ['BRIEF-TITLE'],
    },
  ],
  'protocolSection.statusModule': [
    {
      name: 'lastUpdatePostDateStruct',
      piece: 'LastUpdatePostDateStruct',
      sourceType: 'STRUCT',
      type: 'DateStruct',
      children: [
        {
          name: 'date',
          piece: 'LastUpdatePostDate',
          sourceType: 'DATE',
          type: 'NormalizedDate',
          altPieceNames: ['LAST-UPDATE-POSTED'],
        },
      ],
    },
  ],
});

/**
 * The `includeIndexedOnly=true` read of the same tree: RECORD_METADATA plus
 * index-only nodes (`indexedOnly: true`) nested two and three levels below a
 * section, beside the record fields they count — where upstream puts them.
 */
export const INDEXED_METADATA = graft(RECORD_METADATA, {
  'protocolSection.conditionsModule': [
    {
      name: 'numConditions',
      piece: 'NumConditions',
      indexedOnly: true,
      sourceType: 'FUNC NOccrs(Condition)',
      type: 'short',
      altPieceNames: ['NUMBER-OF-CONDITIONS'],
    },
  ],
  'protocolSection.statusModule.lastUpdatePostDateStruct': [
    {
      name: 'lastUpdatePostYear',
      piece: 'LastUpdatePostYear',
      indexedOnly: true,
      sourceType: 'FUNC MinYear(LastUpdatePostDate)',
      type: 'short',
    },
  ],
  'protocolSection.contactsLocationsModule': [
    {
      name: 'numLocations',
      piece: 'NumLocations',
      indexedOnly: true,
      sourceType: 'FUNC NOccrs(Location)',
      type: 'short',
      altPieceNames: ['NUMBER-OF-LOCATIONS'],
    },
  ],
  'protocolSection.contactsLocationsModule.locations': [
    {
      name: 'countryCode',
      piece: 'LocationCountryCode',
      indexedOnly: true,
      sourceType: 'FUNC CountryCode(LocationCountry)',
      type: 'keyword',
    },
  ],
});

/** A trimmed `/studies/search-areas` response: three of the 19 areas, each cut to its name. */
export const SEARCH_AREAS: SearchAreaGroup[] = [
  {
    name: 'Study',
    areas: [{ name: 'BasicSearch' }, { name: 'ConditionSearch' }, { name: 'LocationSearch' }],
  },
];

/**
 * Live pools (captured 2026-11-03) for the suggestion regression table. The
 * record pieces are the AREA index entries that score for any input that table
 * names; as entries whose path is the piece itself, nearestPieces ranks each of
 * those inputs exactly as it does over all 342 live AREA entries.
 */
export const LIVE_RECORD_PIECES =
  'OrgFullName StartDate CompletionDate StudyFirstSubmitDate StudyFirstSubmitQCDate StudyFirstPostDate StudyFirstPostDateType ResultsFirstSubmitDate ResultsFirstSubmitQCDate ResultsFirstPostDate ResultsFirstPostDateType DispFirstSubmitDate DispFirstSubmitQCDate DispFirstPostDate DispFirstPostDateType LastUpdatePostDate LastUpdatePostDateType ResponsiblePartyInvestigatorFullName ResponsiblePartyOldNameTitle LeadSponsorName LeadSponsorClass CollaboratorName Condition Phase DesignInterventionModel DesignInterventionModelDescription ArmGroupInterventionName InterventionType InterventionName InterventionDescription InterventionArmGroupLabel InterventionOtherName CentralContactName OverallOfficialName LocationFacility LocationStatus LocationCity LocationState LocationZip LocationCountry LocationContactName LocationContactRole LocationContactPhone LocationContactPhoneExt LocationContactEMail LocationGeoPoint FlowAchievementNumSubjects FlowAchievementNumUnits FlowReasonNumSubjects OutcomeMeasureAnticipatedPostingDate OutcomeAnalysisCINumSides EventGroupDeathsNumAffected EventGroupDeathsNumAtRisk EventGroupSeriousNumAffected EventGroupSeriousNumAtRisk EventGroupOtherNumAffected EventGroupOtherNumAtRisk SeriousEventStatsNumEvents SeriousEventStatsNumAffected SeriousEventStatsNumAtRisk OtherEventStatsNumEvents OtherEventStatsNumAffected OtherEventStatsNumAtRisk AgreementPISponsorEmployee UnpostedEventDate UnpostedEventDateUnknown ViolationEventPostedDate EstimatedResultsFirstSubmitDate FirstMCPPostDate FirstMCPPostDateType ConditionMeshId ConditionMeshTerm ConditionAncestorId ConditionAncestorTerm ConditionBrowseLeafId ConditionBrowseLeafName ConditionBrowseLeafAsFound ConditionBrowseLeafRelevance ConditionBrowseBranchAbbrev ConditionBrowseBranchName InterventionMeshId InterventionMeshTerm InterventionAncestorId InterventionAncestorTerm InterventionBrowseLeafId InterventionBrowseLeafName InterventionBrowseLeafAsFound InterventionBrowseLeafRelevance InterventionBrowseBranchAbbrev InterventionBrowseBranchName'.split(
    ' ',
  );

/**
 * All 77 index-only pieces `/studies/metadata?includeIndexedOnly=true` flags,
 * each as its piece and then its altPieceNames.
 */
export const LIVE_INDEX_ONLY =
  'NumNCTAliases NumSecondaryIds|NUMBER-OF-SECONDARY_IDS StudyFirstSubmitYear StudyFirstPostYear ResultsFirstSubmitYear ResultsFirstPostYear DispFirstSubmitYear DispFirstPostYear LastUpdateSubmitYear LastUpdatePostYear NumCollaborators NumCollaboratorsPlusLead NumConditions|NUMBER-OF-CONDITIONS NumKeywords|NUMBER-OF-KEYWORDS NumPhases NumDesignWhoMaskeds NumArmGroupInterventionNames NumArmGroups|NUMBER-OF-ARM-GROUPS NumInterventionArmGroupLabels NumInterventionOtherNames NumInterventions|NUMBER-OF-INTERVENTIONS NumPrimaryOutcomes|NUMBER-OF-PRIMARY-OMS NumSecondaryOutcomes|NUMBER-OF-SECONDARY-OMS NumOtherOutcomes NumOutcomes NumStdAges NumCentralContacts NumOverallOfficials NumLocationContacts LocationCountryCode NumLocations|NUMBER-OF-LOCATIONS NumUniqueLocationCountries|NUMBER-OF-COUNTRIES NumRetractionsForRef NumReferences|NUMBER-OF-CITATIONS NumRetractionsAllRefs NumSeeAlsoLinks NumAvailIPDs NumIPDSharingInfoTypes NumFlowGroups NumFlowAchievements NumFlowMilestones NumFlowReasons NumFlowDropWithdraws NumFlowPeriods NumBaselineGroups NumBaselineDenoms NumBaselineMeasureDenoms NumBaselineMeasurements NumBaselineCategories NumBaselineClasses NumBaselineMeasures NumOutcomeGroups NumOutcomeDenoms NumOutcomeMeasurements NumOutcomeCategories NumOutcomeClasses NumOutcomeAnalysisGroupIds NumOutcomeAnalyses NumOutcomeMeasures NumEventGroups NumSeriousEventStatss NumSeriousEvents NumOtherEventStatss NumOtherEvents NumEvents NumUnpostedEvents NumViolationEvents NumLargeDocs NumRemovedCountries NumConditionMeshes NumConditionAncestors NumConditionBrowseLeafs NumConditionBrowseBranches NumInterventionMeshes NumInterventionAncestors NumInterventionBrowseLeafs NumInterventionBrowseBranches'
    .split(' ')
    .map((entry) => entry.split('|'));

/** All 19 areas `/studies/search-areas` lists. */
export const LIVE_SEARCH_AREAS =
  'BasicSearch ConditionSearch InterventionSearch InterventionNameSearch ObsoleteConditionSearch ExternalIdsSearch ExternalIdTypesSearch EligibilitySearch OutcomeSearch OutcomeNameSearch TitleSearch LocationSearch ContactSearch NCTIdSearch IdSearch SponsorSearch FunderTypeSearch ResponsiblePartySearch PatientSearch'.split(
    ' ',
  );

/**
 * Twenty record fields with the titles and descriptions
 * `/studies/metadata?includeHistoricOnly=true` gives them (captured 2026-12-22):
 * the answers to the concept searches the ranking tests make, beside the fields
 * that share the most words with those searches.
 */
export const LIVE_DEFINITIONS: FieldIndexEntry[] = [
  {
    name: 'delayedPosting',
    piece: 'DelayedPosting',
    path: 'protocolSection.statusModule.delayedPosting',
    title: 'Delayed Posting',
    description:
      'At least one studied FDA-regulated device product has not been previously approved or cleared by FDA. Recruitment status is set to "Withheld"',
  },
  {
    name: 'whyStopped',
    piece: 'WhyStopped',
    path: 'protocolSection.statusModule.whyStopped',
    title: 'Reason why a study stopped',
    description: 'Reason given for "Suspended", "Terminated" and "Withdrawn" studies',
  },
  {
    name: 'resultsFirstSubmitDate',
    piece: 'ResultsFirstSubmitDate',
    path: 'protocolSection.statusModule.resultsFirstSubmitDate',
    title: 'Results First Submitted Date',
    description:
      'The date on which the study sponsor or investigator first submits a study record with summary results information. There is typically a delay between the results first submitted date and when summary results information becomes available on ClinicalTrials.gov (the results first posted date).',
  },
  {
    name: 'dispFirstSubmitDate',
    piece: 'DispFirstSubmitDate',
    path: 'protocolSection.statusModule.dispFirstSubmitDate',
    title: 'Certification/Extension (aka Delayed Results) First Submitted Date',
    description:
      'The date on which the study sponsor or investigator first submitted a certification or an extension request to delay submission of results. A sponsor or investigator who submits a certification can delay results submission up to 2 years after this date, unless certain events occur sooner. There is typically a delay between the date the certification or extension request was submitted and the date the information is first available on ClinicalTrials.gov (certification/extension first posted).',
  },
  {
    name: 'date',
    piece: 'DispFirstPostDate',
    path: 'protocolSection.statusModule.dispFirstPostDateStruct.date',
    title: 'Certification/Extension First Posted Date',
    description:
      'The date on which information about a certification to delay submission of results or an extension request was first available on ClinicalTrials.gov. ClinicalTrials.gov does not indicate whether the submission was a certification or extension request. There is typically a delay between the date the study sponsor or investigator submitted the certification or extension request and the first posted date.',
  },
  {
    name: 'name',
    piece: 'LeadSponsorName',
    path: 'protocolSection.sponsorCollaboratorsModule.leadSponsor.name',
    title: 'Lead Sponsor Name',
    description: 'Lead Sponsor Name',
  },
  {
    name: 'count',
    piece: 'EnrollmentCount',
    path: 'protocolSection.designModule.enrollmentInfo.count',
    title: 'Enrollment',
    description:
      'The estimated total number of participants to be enrolled (target number) or the actual total number of participants that are enrolled in the clinical study.',
  },
  {
    name: 'interventions',
    piece: 'Intervention',
    path: 'protocolSection.armsInterventionsModule.interventions',
    title: 'Intervention/Treatment',
    description:
      'Intervention associated with an arm/group or the investigational product available for expanded access',
  },
  {
    name: 'name',
    piece: 'InterventionName',
    path: 'protocolSection.armsInterventionsModule.interventions.name',
    title: 'Intervention Name',
    description:
      'A brief descriptive name used to refer to the investigational product. A non-proprietary name of the intervention must be used, if available. If a non-proprietary name is not available, a brief descriptive name or identifier must be used.',
  },
  {
    name: 'otherNames',
    piece: 'InterventionOtherName',
    path: 'protocolSection.armsInterventionsModule.interventions.otherNames',
    title: 'Other Intervention Name',
    description:
      'Other current and former name(s) or alias(es), if any, different from the Intervention Name(s), that the sponsor has used publicly to identify the intervention, including, but not limited to, past or present names such as brand name(s), or serial numbers.',
  },
  {
    name: 'locations',
    piece: 'Location',
    path: 'protocolSection.contactsLocationsModule.locations',
    title: 'Location',
    description: 'A participating facility in a clinical study',
  },
  {
    name: 'status',
    piece: 'LocationStatus',
    path: 'protocolSection.contactsLocationsModule.locations.status',
    title: 'Individual site recruitment status',
    description: 'The recruitment status of each participating facility in a clinical study.',
  },
  {
    name: 'references',
    piece: 'Reference',
    path: 'protocolSection.referencesModule.references',
    title: 'Citations to publications related to the protocol',
    description:
      'Background and/or results. Providers either enter the PubMed Unique Identifier (PMID) of an article or enter the full bibliographic citation.',
  },
  {
    name: 'type',
    piece: 'ReferenceType',
    path: 'protocolSection.referencesModule.references.type',
    title: 'Reference Type',
    description:
      'Indicate whether is a Result reference, background or derived. "Result" and "background" are assigned in response to the Yes/No for Results Reference, respectively; "derived" means references were automatically indexed by ClinicalTrials.gov',
  },
  {
    name: 'citation',
    piece: 'ReferenceCitation',
    path: 'protocolSection.referencesModule.references.citation',
    title: 'Reference Citation',
    description: "A bibliographic reference in NLM's MEDLINE format",
  },
  {
    name: 'participantFlowModule',
    piece: 'ParticipantFlowModule',
    path: 'resultsSection.participantFlowModule',
    title: 'Participant Flow Module',
    description:
      'Information to document the progress of research participants through each stage of a study in a tabular format, including the number of participants who started and completed the clinical study. (Identical in purpose to a CONSORT flow diagram, but represented as tables).',
  },
  {
    name: 'reasons',
    piece: 'FlowReason',
    path: 'resultsSection.participantFlowModule.periods.dropWithdraws.reasons',
    description: 'Reason for Not Completed per arm/group',
  },
  {
    name: 'numSubjects',
    piece: 'FlowReasonNumSubjects',
    path: 'resultsSection.participantFlowModule.periods.dropWithdraws.reasons.numSubjects',
    title: 'Reason Group Number of Subjects',
    description:
      'Number of participants in each arm or group that did not complete the study or period, for each Reason Not Completed',
  },
  {
    name: 'phone',
    piece: 'PointOfContactPhone',
    path: 'resultsSection.moreInfoModule.pointOfContact.phone',
    title: 'Point of Contact Phone',
    description:
      'Office phone number of the designated individual. Use the format 123-456-7890 within the United States and Canada. If outside the United States and Canada, provide the full phone number, including the country code.',
  },
  {
    name: 'hasResults',
    piece: 'HasResults',
    path: 'hasResults',
    title: 'Has Results',
    description: 'Flag that indicates if a study has posted results on public site',
  },
];
