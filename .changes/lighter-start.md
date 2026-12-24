### Changed

- **`vat resources query`, `check` and `scan` no longer load the skill and marketplace packages**, and
  `vat resources validate` no longer loads the marketplace one, so each starts sooner. Answers, messages
  and exit codes are unchanged. No action needed.

### Breaking

- **The error codes a command maps to a refusal are exported by `@vibe-agent-toolkit/schema`, not by the
  package that throws them.** From `resources`: `CONFIG_LOAD_CODE`, `LINK_AUTH_CONFIG_CODE`,
  `OKF_UNKNOWN_BUNDLE_CODE`, `PROJECTION_STATEMENT_REFUSED_CODE`, `PROJECTION_STORE_READ_FAILED_CODE`.
  From `claude-marketplace`: `API_REQUEST_CODE`, `API_TRANSPORT_CODE`, `CLAUDE_USER_STATE_UNREADABLE_CODE`,
  `ORG_API_KEY_MISSING_CODE`, `ORG_API_REQUEST_REFUSED_CODE`, `PLUGIN_KEY_INVALID_CODE`. From
  `agent-skills`: `GIT_SUBPATH_INVALID_CODE`, `SKILL_SOURCE_UNREADABLE_CODE`,
  `SKILL_TEST_REFUSAL_BY_ERROR_CODE`. Import them from `@vibe-agent-toolkit/schema`; the values are the same.
- **`FrictionReportSchema`, `InventorySerializedSchema` and the type `InventorySerialized` moved** from
  `@vibe-agent-toolkit/agent-skills` to its subpath `@vibe-agent-toolkit/agent-skills/report-shapes`.
