/**
 * @fileoverview Prompt guiding systematic clinical trial landscape analysis.
 * @module mcp-server/prompts/definitions/analyze-trial-landscape.prompt
 */

import { prompt, z } from '@cyanheads/mcp-ts-core';
import { validationError } from '@cyanheads/mcp-ts-core/errors';

export const analyzeTrialLandscape = prompt('analyze_trial_landscape', {
  description:
    'Guides analysis of a clinical trial landscape using the ClinicalTrials.gov MCP tools. Adaptable workflow for breakdowns by status, phase, sponsor, geography, etc.',

  args: z.object({
    // `.min(1)` serializes to an advertised minLength: 1 in prompts/list.
    // Requiredness follows the emitted schema, so a `.default()`ed arg would
    // advertise as optional — topic carries none because it is required on
    // its own merits.
    topic: z.string().min(1).describe('Disease, condition, or research area to analyze.'),
    focusAreas: z
      .string()
      .optional()
      .describe(
        'Comma-separated aspects to focus on, e.g.: "status, phases, sponsors, geography, timeline, interventions".',
      ),
  }),

  generate: (args) => {
    // `.min(1)` passes for a whitespace-only topic, which renders as an empty
    // heading and asks the model to analyze nothing. Prompts have no error
    // contract, so the reason rides in `data` the way the tools' blank_value
    // contract carries it.
    if (args.topic.trim().length === 0) {
      throw validationError(
        "Prompt argument 'topic' was supplied with a blank value. Provide a disease, condition, or research area containing non-whitespace.",
        { reason: 'blank_value', param: 'topic' },
      );
    }

    const areas =
      args.focusAreas
        ?.split(',')
        .map((s) => s.trim())
        .filter(Boolean) ?? [];
    const focus = areas.length
      ? `Focus the analysis on: **${areas.join(', ')}**.`
      : 'Cover whatever dimensions seem most informative — status distribution, phase breakdown, top sponsors, recent activity, geographic spread, or intervention types.';

    return [
      {
        role: 'user',
        content: {
          type: 'text',
          text: `Analyze the clinical trial landscape for: **${args.topic}**

Use the ClinicalTrials.gov MCP tools to build a data-driven analysis. Most useful for landscape work:

- **clinicaltrials_get_study_count** — counts for a query with optional filters and, with groupBy, breakdowns over every matching study: OverallStatus, Phase, LeadSponsorName, LocationCountry, and StartDate (by year) in one call. For a topic past its study limit, narrow the query or count one filter value per call.
- **clinicaltrials_search_studies** — full study search with field selection, sorting, and pagination. Use to sample key studies or examine recent activity. Never rank sponsors or countries from a sample: group the count instead.
- **clinicaltrials_get_field_values** — discover valid filter values and how often each occurs in the whole registry, whatever the topic. Useful when you need to know what values exist for a field.
- **clinicaltrials_get_field_definitions** — discover available field names by keyword or path. Use when you need a field name for filtering or sorting that you don't already know.
- **clinicaltrials_get_study_results** — fetch outcomes, adverse events, participant flow, and baseline for completed studies. Use when the analysis benefits from outcome trends across completed trials.

${focus}

Present findings as tables where the data supports it. Cite specific NCT IDs for notable studies. Note trends, gaps, or patterns worth highlighting.`,
        },
      },
    ];
  },
});
