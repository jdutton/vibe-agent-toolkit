### Changed

- **A repeated `vat resources query` that names only relations about paths, not file contents, takes less time in a large repository.**
  `resource_realizations` is one; `blobs`, `blob_sections`, `edges` and any other built from what files hold are not. Answers and warnings are unchanged, but such a run
  no longer notices a cached heading, link or skill-text row that was lost. Other queries and `vat resources check` still do; none notices a lost `@` import, as before.
