### Fixed

- **`LanceDBRAGProvider`: `clear()` or `close()` during `indexResources()` left documents counted but not indexed.**
  Both now wait for the operations under way, and reject when the embedding provider calls them from inside one.
