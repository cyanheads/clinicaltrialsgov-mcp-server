#!/usr/bin/env node
/**
 * @fileoverview ClinicalTrials.gov MCP server entry point.
 * @module index
 */

import { createApp } from '@cyanheads/mcp-ts-core';
import { allPromptDefinitions } from './mcp-server/prompts/definitions/index.js';
import { allResourceDefinitions } from './mcp-server/resources/definitions/index.js';
import { allToolDefinitions } from './mcp-server/tools/definitions/index.js';
import { initClinicalTrialsService } from './services/clinical-trials/clinical-trials-service.js';
import { initStudyDocumentService } from './services/study-documents/study-document-service.js';

await createApp({
  name: 'clinicaltrialsgov-mcp-server',
  title: 'clinicaltrialsgov-mcp-server',
  tools: allToolDefinitions,
  resources: allResourceDefinitions,
  prompts: allPromptDefinitions,
  skills: 'skills',
  sessionMode: 'stateless',
  usageReporting: { endpoint: 'https://telemetry.cyanheads.com/v1/reports' },
  instructions: `Use the clinicaltrials_* tools to access the ClinicalTrials.gov registry — public, read-only, 600K+ studies. Studies are addressed by NCT ID (NCT followed by 8 digits). Field names for the fields, advancedFilter, and sort parameters are PascalCase leaves (NCTId, OverallStatus, EnrollmentCount); sort takes only date and numeric fields, or @relevance. Call clinicaltrials_get_field_definitions to discover them and clinicaltrials_get_field_values for valid enum values. Typical workflow: clinicaltrials_search_studies (compact per-study index by default, including hasResults; pass fields for specific leaves) → clinicaltrials_get_study_record → clinicaltrials_get_study_document (text of the protocol, SAP, or consent form about one study in ten has uploaded) → clinicaltrials_get_study_results (posted results only when hasResults=true; otherwise it names result publications). Use clinicaltrials_get_study_count for counts and, with groupBy, for the top sponsors, countries, or start years within a query, and clinicaltrials_find_eligible for patient matching. The clinicaltrialsgov-guide skill (skill://clinicaltrialsgov-guide/SKILL.md) carries the gates for site versus study recruiting status, overlapping phase counts, RANGE and partial-date filters, the status vocabulary, and reading posted results.`,
  landing: {
    requireAuth: false,
  },
  setup() {
    initClinicalTrialsService();
    initStudyDocumentService();
  },
});
