### Breaking

- **`OpenAIEmbeddingProvider` no longer uses the `openai` package.** Remove it if nothing else of yours needs it.
  `OPENAI_BASE_URL`, `OPENAI_ORG_ID`, `OPENAI_PROJECT_ID` and, when `apiKey` is `undefined`, `OPENAI_API_KEY`
  still work; `OPENAI_LOG` and `OPENAI_CUSTOM_HEADERS` do not.
- **A missing or unusable API key fails the first `embed` or `embedBatch`, not `new OpenAIEmbeddingProvider()`.**
  Move a `try` around `new` to cover it. `indexResources` does not reject, so check its `result.errors`.
- **A failed embedding request rejects with the code `EMBEDDING_REQUEST_FAILED`**: the status, the service's
  error code and the request's id, without the service's own text. The `openai` error classes are gone.
- **The server at `OPENAI_BASE_URL` must answer in `encoding_format: base64`.** One that ignores it is refused.
  So are an answer the server compressed though asked not to, a redirect, and a URL that holds a login.

### Added

- **`@vibe-agent-toolkit/utils/sqlite`** opens a `node:sqlite` database, counted and, on request, timed. Library only.

### Changed

- **Embedding requests to an `https://` server, and the embedding model's download, go through the proxy that
  `HTTPS_PROXY`, `ALL_PROXY` and `NO_PROXY` name.** An `http://` server is asked directly, never through a proxy.
- **An embedding request is made at most three times, and each attempt has its own limits**: 2 minutes to a first
  answer, 5 minutes for the whole body, and 64 MiB. A server that asks for a wait of more than a minute is not
  asked again.
- **`dimensions` is sent to the embedding service only when you configure it.**
- **The embedding model's download stops after a minute without data (was 5), or at 2 GiB (was no limit).** It
  also stops when no answer has begun after 30 seconds, or at a sixth redirect.

### Fixed

- **`OpenAIEmbeddingProvider` always said "OpenAI SDK not installed" under Node, installed or not.** It works now.
- **One failed download or load of the embedding model failed every later embed of the same provider.** The next
  one now tries again.
- **Closing a RAG provider, or calling `dispose()` on `OnnxEmbeddingProvider`, while a text was being embedded
  freed the model under it.** It now waits for the embeds under way.
- **Any failure to load `onnxruntime-web` was reported as "not installed".** It now names its own cause.
