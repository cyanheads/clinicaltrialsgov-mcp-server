# clinicaltrialsgov-mcp-server - Directory Structure

Generated on: 2026-12-29 00:24:31

```text
clinicaltrialsgov-mcp-server/
├── .claude-plugin/
│   └── plugin.json
├── .codex-plugin/
│   ├── mcp.json
│   └── plugin.json
├── .github/
│   ├── ISSUE_TEMPLATE/
│   │   ├── bug_report.yml
│   │   ├── config.yml
│   │   └── feature_request.yml
│   ├── workflows/
│   │   └── codeql.yml
│   ├── CODE_OF_CONDUCT.md
│   ├── CONTRIBUTING.md
│   ├── FUNDING.yml
│   └── SECURITY.md
├── .husky/
├── .vscode/
│   ├── extensions.json
│   └── settings.json
├── changelog/
│   ├── 2.0.x/
│   ├── 2.1.x/
│   ├── 2.10.x/
│   ├── 2.11.x/
│   ├── 2.12.x/
│   ├── 2.13.x/
│   ├── 2.2.x/
│   ├── 2.3.x/
│   ├── 2.4.x/
│   ├── 2.5.x/
│   ├── 2.6.x/
│   ├── 2.7.x/
│   ├── 2.8.x/
│   ├── 2.9.x/
│   └── template.md
├── changelogs/
│   └── archive1.md
├── docs/
│   ├── api-reference.md
│   └── design.md
├── framework-skills/
│   ├── add-app-tool/
│   │   └── SKILL.md
│   ├── add-prompt/
│   │   └── SKILL.md
│   ├── add-resource/
│   │   └── SKILL.md
│   ├── add-service/
│   │   └── SKILL.md
│   ├── add-skill/
│   │   └── SKILL.md
│   ├── add-test/
│   │   └── SKILL.md
│   ├── add-tool/
│   │   └── SKILL.md
│   ├── api-auth/
│   │   └── SKILL.md
│   ├── api-canvas/
│   │   └── SKILL.md
│   ├── api-config/
│   │   └── SKILL.md
│   ├── api-context/
│   │   └── SKILL.md
│   ├── api-errors/
│   │   └── SKILL.md
│   ├── api-linter/
│   │   └── SKILL.md
│   ├── api-mirror/
│   │   └── SKILL.md
│   ├── api-services/
│   │   ├── references/
│   │   │   ├── graph.md
│   │   │   ├── llm.md
│   │   │   └── speech.md
│   │   └── SKILL.md
│   ├── api-telemetry/
│   │   └── SKILL.md
│   ├── api-testing/
│   │   └── SKILL.md
│   ├── api-utils/
│   │   ├── references/
│   │   │   ├── formatting.md
│   │   │   ├── parsing.md
│   │   │   └── security.md
│   │   └── SKILL.md
│   ├── api-workers/
│   │   └── SKILL.md
│   ├── code-simplifier/
│   │   └── SKILL.md
│   ├── design-mcp-server/
│   │   └── SKILL.md
│   ├── field-test/
│   │   └── SKILL.md
│   ├── git-wrapup/
│   │   └── SKILL.md
│   ├── maintenance/
│   │   └── SKILL.md
│   ├── orchestrations/
│   │   ├── workflows/
│   │   │   ├── field-test-fix.md
│   │   │   ├── fix-wrapup-release.md
│   │   │   ├── greenfield-build.md
│   │   │   └── maintenance-release.md
│   │   └── SKILL.md
│   ├── polish-docs-meta/
│   │   ├── references/
│   │   │   ├── agent-protocol.md
│   │   │   ├── package-meta.md
│   │   │   ├── readme.md
│   │   │   └── server-json.md
│   │   └── SKILL.md
│   ├── release-and-publish/
│   │   └── SKILL.md
│   ├── release-pr-review/
│   │   └── SKILL.md
│   ├── report-issue-framework/
│   │   └── SKILL.md
│   ├── report-issue-local/
│   │   └── SKILL.md
│   ├── security-pass/
│   │   └── SKILL.md
│   ├── setup/
│   │   └── SKILL.md
│   ├── techniques/
│   │   ├── references/
│   │   │   └── outline-on-overflow.md
│   │   └── SKILL.md
│   └── tool-defs-analysis/
│       └── SKILL.md
├── scripts/
│   ├── build-changelog.ts
│   ├── build.ts
│   ├── check-dependency-specifiers.ts
│   ├── check-docs-sync.ts
│   ├── check-framework-antipatterns.ts
│   ├── check-skill-versions.ts
│   ├── check-skills-sync.ts
│   ├── clean-mcpb.ts
│   ├── clean.ts
│   ├── devcheck.ts
│   ├── install-otel.ts
│   ├── lint-mcp.ts
│   ├── lint-packaging.ts
│   ├── list-skills.ts
│   ├── release-github.ts
│   └── tree.ts
├── skills/
│   └── clinicaltrialsgov-guide/
│       └── SKILL.md
├── src/
│   ├── config/
│   │   └── server-config.ts
│   ├── mcp-server/
│   │   ├── prompts/
│   │   │   └── definitions/
│   │   │       ├── analyze-trial-landscape.prompt.ts
│   │   │       └── index.ts
│   │   ├── resources/
│   │   │   └── definitions/
│   │   │       ├── index.ts
│   │   │       └── study.resource.ts
│   │   └── tools/
│   │       ├── definitions/
│   │       │   ├── find-eligible.tool.ts
│   │       │   ├── get-field-definitions.tool.ts
│   │       │   ├── get-field-values.tool.ts
│   │       │   ├── get-study-count.tool.ts
│   │       │   ├── get-study-document.tool.ts
│   │       │   ├── get-study-results.tool.ts
│   │       │   ├── get-study.tool.ts
│   │       │   ├── index.ts
│   │       │   └── search-studies.tool.ts
│   │       └── utils/
│   │           ├── _schemas.ts
│   │           ├── adverse-event-terms.ts
│   │           ├── city-names.ts
│   │           ├── condition-match.ts
│   │           ├── document-match.ts
│   │           ├── document-search.ts
│   │           ├── expression-syntax.ts
│   │           ├── format-helpers.ts
│   │           ├── geo-helpers.ts
│   │           ├── known-cities.ts
│   │           ├── location-and.ts
│   │           ├── location-entries.ts
│   │           ├── location-list.ts
│   │           ├── location-or.ts
│   │           ├── location-query.ts
│   │           ├── location-region.ts
│   │           ├── location-spaces.ts
│   │           ├── location-tokens.ts
│   │           ├── markup-fields.ts
│   │           ├── page-ranges.ts
│   │           ├── place-names.ts
│   │           ├── query-helpers.ts
│   │           ├── query-text.ts
│   │           ├── recovery-hints.ts
│   │           ├── study-filters.ts
│   │           └── text-fold.ts
│   ├── services/
│   │   ├── clinical-trials/
│   │   │   ├── call-budget.ts
│   │   │   ├── clinical-trials-service.ts
│   │   │   ├── document-url.ts
│   │   │   ├── field-search.ts
│   │   │   ├── geo-filter-message.ts
│   │   │   ├── query-bytes.ts
│   │   │   ├── study-groups.ts
│   │   │   ├── types.ts
│   │   │   └── upstream-failures.ts
│   │   └── study-documents/
│   │       ├── page-text.ts
│   │       ├── pdf-text.ts
│   │       ├── pdf-worker.ts
│   │       ├── study-document-service.ts
│   │       └── symbol-font.ts
│   └── index.ts
├── tests/
│   ├── config/
│   │   ├── server-config.test.ts
│   │   └── unit-age-bounds.boot.test.ts
│   ├── fixtures/
│   │   ├── NCT02032680_Prot_SAP_000.pdf
│   │   ├── nct03722472.json
│   │   ├── nct06323538.json
│   │   ├── nct07062965.json
│   │   └── study-field-types.json
│   ├── helpers/
│   │   ├── area-metadata.ts
│   │   ├── commonmark.ts
│   │   ├── cpu-timing.ts
│   │   ├── format-parity.ts
│   │   ├── nct-ids.ts
│   │   ├── pdf.ts
│   │   ├── plain-text.ts
│   │   └── threads.ts
│   ├── mcp-server/
│   │   ├── prompts/
│   │   │   └── definitions/
│   │   │       └── analyze-trial-landscape.prompt.test.ts
│   │   ├── resources/
│   │   │   └── definitions/
│   │   │       └── study.resource.test.ts
│   │   └── tools/
│   │       ├── definitions/
│   │       │   ├── find-eligible.fuzz.test.ts
│   │       │   ├── find-eligible.tool.test.ts
│   │       │   ├── get-field-definitions.fuzz.test.ts
│   │       │   ├── get-field-definitions.tool.test.ts
│   │       │   ├── get-field-values.tool.test.ts
│   │       │   ├── get-study-count.tool.test.ts
│   │       │   ├── get-study-document.tool.test.ts
│   │       │   ├── get-study-results.tool.test.ts
│   │       │   ├── get-study.tool.test.ts
│   │       │   ├── search-studies.fuzz.test.ts
│   │       │   └── search-studies.tool.test.ts
│   │       ├── utils/
│   │       │   ├── adverse-event-terms.test.ts
│   │       │   ├── condition-match.test.ts
│   │       │   ├── document-match.test.ts
│   │       │   ├── document-search.test.ts
│   │       │   ├── expression-syntax.test.ts
│   │       │   ├── format-helpers.test.ts
│   │       │   ├── geo-helpers.test.ts
│   │       │   ├── known-cities.test.ts
│   │       │   ├── location-query.test.ts
│   │       │   ├── page-ranges.test.ts
│   │       │   ├── place-names.test.ts
│   │       │   ├── query-helpers.test.ts
│   │       │   ├── query-text.test.ts
│   │       │   ├── text-fold.test.ts
│   │       │   └── utils-shared.test.ts
│   │       ├── input-normalization.test.ts
│   │       ├── security.test.ts
│   │       └── tool-contract.test.ts
│   ├── scripts/
│   │   └── packaging-selectors.test.ts
│   └── services/
│       ├── clinical-trials/
│       │   ├── clinical-trials-service.test.ts
│       │   ├── document-url.test.ts
│       │   ├── field-search.test.ts
│       │   └── study-groups.test.ts
│       └── study-documents/
│           ├── page-text.test.ts
│           ├── pdf-text.test.ts
│           ├── study-document-service.test.ts
│           └── symbol-font.test.ts
├── .dockerignore
├── .env.example
├── .gitattributes
├── .gitignore
├── .mcpbignore
├── AGENTS.md
├── biome.json
├── bun.lock
├── bunfig.toml
├── CHANGELOG.md
├── CITATION.cff
├── CLAUDE.md
├── devcheck.config.json
├── Dockerfile
├── LICENSE
├── manifest.json
├── mcp.json
├── package.json
├── plugin.json
├── README.md
├── server.json
├── tsconfig.build.json
├── tsconfig.json
├── tsconfig.scripts.json
└── vitest.config.ts
```

_Note: This tree excludes files and directories matched by .gitignore and default patterns._
