### Breaking

- **`@vibe-agent-toolkit/utils/io`: `openForReading` returns a `CountedReader`, not a `FileHandle`**
  (library only): `{ read(buffer, position), size, mode, chunks(), readAll(), close() }`. Read
  through it; a handle's other methods are gone.
- **`@vibe-agent-toolkit/utils/io`: `createSymlink` and `createSymlinkAsync` require the link type**
  (`'file'`, `'dir'` or `'junction'`; library only). Pass the type the target is.
- **`@vibe-agent-toolkit/utils`: `countWork` refuses every `io.*` counter** (library only), by type
  and with a `RangeError`; only the io module counts them.

### Added

- **Every file, process and module-resolution operation VAT's io module makes is counted** in new
  work counters: per operation (`io.fs.stat`, `io.fs.lstat`, `io.fs.readdir`, `io.fs.realpath`,
  `io.fs.readlink`, `io.fs.access`, `io.fs.open`, `io.fs.reads` (one per chunk read),
  `io.fs.readBytes`, `io.fs.writes`, `io.fs.writtenBytes`, `io.fs.mkdir`, `io.fs.remove`,
  `io.fs.rename`, `io.fs.symlink`, `io.fs.chmod`, `io.process.spawns`, `io.resolve.calls`,
  `io.import.dynamic`; `io.net.requests` and `io.net.bytes` stay zero for now) and per place
  (`io.place.git`, `io.place.root`, `io.place.package`, `io.place.vatInstall`,
  `io.place.vatState`, `io.place.host`, `io.place.network`, `io.place.unclassified`), plus
  `io.place.unintended` and `io.place.purposeMismatch`. Existing counters keep their meaning, and
  nothing is refused for its place.
- **The `VAT_WORK_COUNTERS` dump gains `ioIntent`:** per io entry point, the unintended and
  purpose-mismatch counts and the first 20 paths of each.
- **`@vibe-agent-toolkit/utils/worker-io`: `ioIsTimed`, `deferWorkerIo`, `takeWorkerIo`, `giveBackWorkerIo`
  and `settleWorkerIo`**, with the type `WorkerIo`, for a thread whose io its parent counts, and on
  `@vibe-agent-toolkit/utils`, `IO_COUNTER_NAMES` with the types `IoCounter`, `IoIntent`, `IoIntentEntry` and `IoIntentList`.
  `WORK_COUNTER_NAMES` holds the io family.
- **`@vibe-agent-toolkit/utils/io`: the counted fs operations and `outside`**, the same operations
  each taking a required purpose (`IoPurpose`) for a call that leaves the project root on purpose:
  `chmod`, `existsSync`, `lstat`, `lstatSync`, `mkdir`, `mkdirSync`, `mkdtemp`, `openFile`,
  `openForReadingSync`, `opendirNamesSync`, `readdir`, `readdirSync`, `readFileSync`, `readlink`,
  `readlinkSync`, `realpath`, `realpathSync`, `rename`, `rm`, `rmdir`, `rmSync`, `stat`,
  `statSync`, `symlink`, `symlinkSync`, `unlink`, `writeFile`, `writeFileSync`, `homeDirectory`,
  `tempDirectoryName`, and the types `CountedFile`, `CountedReader`, `CountedReaderSync`,
  `ListOptions`, `PlainList`, `PlainStat`, `StatOptions`, `SymlinkType` and `WriteOptions`. The
  `@vibe-agent-toolkit/utils/eslint` rules judge a call to one of these, or to a member of
  `outside`, as they judge the `node:fs` call it wraps.
  Their autofix removes an import of `@vibe-agent-toolkit/utils/io` it leaves unused, as it
  already removed a dead `node:fs` import.
- **`@vibe-agent-toolkit/utils/io`: the environment API**: `ENV_NAMES` (every variable VAT reads),
  `readEnv`, `setEnv`, `readOperatorEnv` (a variable VAT does not own, read for a stated purpose),
  `envSnapshot`, and the types `EnvName` and `OperatorEnvPurpose`.

### Changed

- **`vat skills build`, `vat skills package`, `vat skills validate` and `vat skill test run`: a
  filesystem fault reading the project config during skill packaging is a refusal, not a finding
  against the skill.** It goes through the filesystem-fault table as a config fault
  (`CONFIG_INVALID` for a path that names nothing, `INPUT_UNREADABLE` or `RUN_INCOMPLETE`
  otherwise), so these commands exit 2 where they exited 1 with a `SKILL_PACKAGING_FAILED` finding.
- **Skill packaging's link walk classifies a raw filesystem error on the side it was reading**
  (source, destination or environment, as every other read there is) rather than letting it
  escape as an internal error.
- **On Windows, VAT finds the environment variables it reads in any casing** (`SYSTEMROOT` as
  well as `SystemRoot`), as Windows itself does; elsewhere only the exact name.
- **`@vibe-agent-toolkit/utils/crawl` now reaches the `which` package** (through the process
  primitives' hardened spawn, the one module that imports it): a consumer of `./crawl` installs it.
