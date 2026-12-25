### Breaking

- **An option that takes one value is refused when it is given twice** (exit 2, naming the option), on
  every command. `vat resources validate --format json --format yaml` used to keep the last value and
  drop the first without a word. Pass it once. The options documented as repeatable (`vat audit
  --exclude`, `vat resources query --param`, and `--with`, `--with-optional`, `--env` and `--pass-env`
  of `vat skill test run`) still take several values, and a repeated switch is still accepted.
