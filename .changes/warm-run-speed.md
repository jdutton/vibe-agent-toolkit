### Changed

- **A repeated `vat resources query` that names only path relations, such as `resource_realizations`, takes less time in a large repository.**
  Such a run no longer notices a damaged cached row of a relation it does not name. Answers and warnings are unchanged, and
  a query that names the relation, or `vat resources check`, still notices it.
