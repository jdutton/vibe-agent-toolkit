### Changed

- **The projection store on disk is smaller: rows of `data__*` and `ts__*` files no longer each repeat their file's key.**
  Every answer is the same. The first run after upgrading builds a new store, so it is a cold run once;
  `vat cache prune` removes the old one.
