### Breaking

- **`OpenAIEmbeddingProvider` no longer uses the `openai` package.** Remove it if nothing else of yours needs it.
  `OPENAI_BASE_URL`, `OPENAI_ORG_ID`, `OPENAI_PROJECT_ID` and, when `apiKey` is `undefined`, `OPENAI_API_KEY`
  still work; `OPENAI_LOG` and `OPENAI_CUSTOM_HEADERS` do not.
- **A missing or unusable API key fails the first `embed` or `embedBatch`, not `new OpenAIEmbeddingProvider()`.**
  Move a `try` around `new` to cover it. `indexResources` does not reject, so check its `result.errors`.
- **A failed embedding request rejects with the code `EMBEDDING_REQUEST_FAILED`**: the status, the service's
  error code and the request's id, without the service's own text. The `openai` error classes are gone.
- **The server at `OPENAI_BASE_URL` must answer in `encoding_format: base64`.** One that ignores it is refused;
  its numbers were read as wrong vectors, so re-index what was built with one. A redirect is refused too, and
  so is a URL that holds a login.

### Added

- **`@vibe-agent-toolkit/utils/sqlite`** opens a `node:sqlite` database, counted and, on request, timed. Library only.

### Changed

- **Embedding requests to an `https://` server, and the embedding model's download, go through the proxy that
  `HTTPS_PROXY`, `ALL_PROXY` and `NO_PROXY` name.** An `http://` server is asked directly, never through a proxy.
- **An embedding request gives up after 2 minutes without an answer (was 10), and at once when the server asks
  for a wait of more than a minute (was: waited).**
- **`dimensions` is sent to the embedding service only when you configure it.**
- **The embedding model's download stops after a minute without data, or at 2 GiB.** It had no limit.

### Fixed

- **`OpenAIEmbeddingProvider` always said "OpenAI SDK not installed" under Node, installed or not.** It works now.
- **One failed download or load of the embedding model failed every later embed of the same provider.** The next
  one now tries again.
- **Any failure to load `onnxruntime-web` was reported as "not installed".** It now names its own cause.
