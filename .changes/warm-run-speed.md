### Changed

- **A repeated `vat resources query` that names only relations about paths, not file contents, takes less time in a large repository.**
  `resource_realizations` is one; `blobs`, `blob_sections`, `edges` and every other relation built from what files hold are not. Answers and warnings
  are unchanged, but such a run no longer notices a damaged cached row of a file's contents; any other query, and `vat resources check`, still does.
