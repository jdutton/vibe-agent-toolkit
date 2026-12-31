### Breaking

- **`@vibe-agent-toolkit/resources` no longer exports `PackageExtentContributor`,
  `PackageExtentParametersSchema`, `PackageExtentParameters` or the `PACKAGE_*` absence codes.**
  No command ever used that contributor; remove any import of them.
- **`@vibe-agent-toolkit/utils/testing`: `AbsenceSignature` and `AbsenceObservation` no longer
  carry `resourceIdPresent`, and `AbsenceRows.realizationConditions` no longer needs `resourceId`.**
  Drop the field from any signature you pass to `expectAbsenceCause`.
