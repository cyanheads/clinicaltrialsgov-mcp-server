/**
 * @fileoverview The study fields ClinicalTrials.gov serves as Markdown.
 * @module mcp-server/tools/utils/markup-fields
 */

/**
 * Dotted paths, from the root of a study record, of the fields whose `type` in
 * `GET /studies/metadata` is `markup`. Their values arrive as Markdown with its
 * special characters already escaped, so they render as they are; every other
 * text field is plain and is escaped where it renders. A leaf name does not
 * settle it: `description`, `label`, and `timeFrame` are markup in some modules
 * and plain in others.
 */
export const MARKUP_FIELDS: ReadonlySet<string> = new Set([
  'protocolSection.statusModule.whyStopped',
  'protocolSection.descriptionModule.briefSummary',
  'protocolSection.descriptionModule.detailedDescription',
  'protocolSection.designModule.designInfo.interventionModelDescription',
  'protocolSection.designModule.designInfo.maskingInfo.maskingDescription',
  'protocolSection.designModule.bioSpec.description',
  'protocolSection.armsInterventionsModule.armGroups.description',
  'protocolSection.armsInterventionsModule.interventions.description',
  'protocolSection.outcomesModule.primaryOutcomes.description',
  'protocolSection.outcomesModule.secondaryOutcomes.description',
  'protocolSection.outcomesModule.otherOutcomes.description',
  'protocolSection.eligibilityModule.eligibilityCriteria',
  'protocolSection.eligibilityModule.genderDescription',
  'protocolSection.eligibilityModule.studyPopulation',
  'protocolSection.referencesModule.seeAlsoLinks.label',
  'protocolSection.referencesModule.availIpds.comment',
  'protocolSection.ipdSharingStatementModule.description',
  'protocolSection.ipdSharingStatementModule.timeFrame',
  'protocolSection.ipdSharingStatementModule.accessCriteria',
  'resultsSection.participantFlowModule.preAssignmentDetails',
  'resultsSection.participantFlowModule.recruitmentDetails',
  'resultsSection.participantFlowModule.groups.description',
  'resultsSection.participantFlowModule.periods.milestones.comment',
  'resultsSection.participantFlowModule.periods.milestones.achievements.comment',
  'resultsSection.participantFlowModule.periods.dropWithdraws.comment',
  'resultsSection.participantFlowModule.periods.dropWithdraws.reasons.comment',
  'resultsSection.baselineCharacteristicsModule.populationDescription',
  'resultsSection.baselineCharacteristicsModule.groups.description',
  'resultsSection.baselineCharacteristicsModule.measures.description',
  'resultsSection.baselineCharacteristicsModule.measures.populationDescription',
  'resultsSection.baselineCharacteristicsModule.measures.classes.categories.measurements.comment',
  'resultsSection.outcomeMeasuresModule.outcomeMeasures.description',
  'resultsSection.outcomeMeasuresModule.outcomeMeasures.populationDescription',
  'resultsSection.outcomeMeasuresModule.outcomeMeasures.groups.description',
  'resultsSection.outcomeMeasuresModule.outcomeMeasures.classes.categories.measurements.comment',
  'resultsSection.outcomeMeasuresModule.outcomeMeasures.analyses.statisticalComment',
  'resultsSection.outcomeMeasuresModule.outcomeMeasures.analyses.pValueComment',
  'resultsSection.outcomeMeasuresModule.outcomeMeasures.analyses.ciLowerLimitComment',
  'resultsSection.outcomeMeasuresModule.outcomeMeasures.analyses.ciUpperLimitComment',
  'resultsSection.outcomeMeasuresModule.outcomeMeasures.analyses.estimateComment',
  'resultsSection.outcomeMeasuresModule.outcomeMeasures.analyses.nonInferiorityComment',
  'resultsSection.outcomeMeasuresModule.outcomeMeasures.analyses.otherAnalysisDescription',
  'resultsSection.outcomeMeasuresModule.outcomeMeasures.analyses.groupDescription',
  'resultsSection.adverseEventsModule.description',
  'resultsSection.adverseEventsModule.allCauseMortalityComment',
  'resultsSection.adverseEventsModule.eventGroups.description',
  'resultsSection.adverseEventsModule.seriousEvents.notes',
  'resultsSection.adverseEventsModule.otherEvents.notes',
  'resultsSection.moreInfoModule.limitationsAndCaveats.description',
  'resultsSection.moreInfoModule.certainAgreement.otherDetails',
]);
