# Content routing: where a new statement belongs

When you're about to add a sentence to a `CLAUDE.md`, this is the decision procedure. Without it,
placement is improvisation — and improvisation is how root `CLAUDE.md` ends up carrying content that
belongs in a package doc, paying its cost on every session in the repo regardless of what that session
touches.

⚠️ **Not the same "routing" as [`docs/guides/skill-files-and-routing.md`](../guides/skill-files-and-routing.md).**
That doc routes file *types* into packaged-skill subdirectories at build time. This doc routes *prose
statements* to their home in the source tree. Don't let the shared word cause a session to open the
wrong one.

## The routing table

| Content kind | Home | Loads | Ships outside the repo |
| --- | --- | --- | --- |
| Universal engineering rule | root [`CLAUDE.md`](../../CLAUDE.md) | always | no |
| Subtree-scoped rule | `.claude/rules/<name>.md` with `paths:` | on glob match | no |
| Local code seam / footgun for one directory | that directory's `CLAUDE.md` | lazily, on subtree read | no |
| Cross-cutting or component concept — "what is X" | `docs/concepts/` | on demand | no |
| Engineering practice — "how we do X" | `docs/guides/` | on demand | no |
| Architectural shape and evolution plan | `docs/architecture/` | on demand | no |
| Design rationale — why a shape was chosen, what was rejected, the measurement that decided it | [`docs/architecture/`](../architecture/README.md) beside the shape it explains, or the docstring of the module that enforces it | on demand | no |
| The history of a rule — the issue/PR that raised it, the date it was decided, who decided | commit message and CHANGELOG (and `docs/contributing/` for the mechanism); the code comment keeps only the rule (enforced by: `local/no-decaying-referent`) | n/a | no |
| Working-on-VAT-itself material (debugging, install internals) | `docs/contributing/` | on demand | no |
| A trap — a failure that looks like something else, with the tell and the remedy | [`docs/contributing/traps.md`](traps.md), one `###` per trap, the mechanism only (no session logistics, no adopter names, a number only when it is the tell) | on demand | no |
| An open defect, reproduced or traced, that the change which found it does not fix | [`docs/contributing/known-defects.md`](known-defects.md), one `###` per defect: mechanism, reproduction (or "traced"), where, fix, severity, effort, user-visible. A deliberate exception to "status content is deleted, not committed": the entry is deleted in the commit that fixes it, never marked done | on demand | no |
| A second way to do one thing, noticed and not removed by the change that found it | [`docs/contributing/debt.md`](debt.md), one `###` per duplicate: every place that does it, which survives, what removes the rest, effort. Deleted in the commit that removes the duplicate | on demand | no |
| Deep mechanics, worked examples, long code samples for one package | `packages/<pkg>/docs/<topic>.md` | on demand | no |
| Author-facing capability | the skill — `SKILL.md` + `resources/` | on demand | **yes** |
| One-run metric, personal attribution, PR reference, commit SHA, status date, implementation plan, phase state | **delete** — git history holds it (in source comments, enforced by: `local/no-decaying-referent`) | n/a | n/a |

VAT has no ADR directory today — an architectural *decision* (as opposed to the current shape) has no
dedicated home yet and currently lands as prose in `docs/architecture/*.md`, next to the shape it
decided. That's a known gap, not a resolved routing choice; don't invent an ADR mechanism to fill it
as a side effect of a routing pass.

⚠️ **There is no committed design-spec directory, so "put it in the spec" is not an available
answer.** Rationale and rejected alternatives go into the committed document that owns the shape —
[`docs/architecture/`](../architecture/README.md) — or into the docstring of the module that enforces
it. `packages/resources/src/content-key.ts` ("Why there is no git rung here") and
`packages/resources/src/cache-namespace.ts` (the rejected build fingerprint, with the measurement that
rejected it) are the worked examples of the docstring form.

## The extraction procedure

**A block is not the unit of routing; a statement is.** Split any block that mixes kinds — a rule
wrapped in status narrative, a footgun warning next to a worked example — into its statements first,
then route each one independently.

For any statement in a `CLAUDE.md`, apply in order. First match wins **per statement**, so a block
whose opening line is contraband never carries a rule out with it.

1. **Contraband** — planning reference, personal attribution, PR/issue reference, commit SHA, bare
   status date, one-run metric? → **delete it.** Git holds it.
2. **A rule applying beyond this directory?** → root `CLAUDE.md`, or `.claude/rules/<name>.md` if it's
   scoped to files matching a glob. Leave a one-line pointer behind only when the local reader needs
   the reminder to find it.
3. **"What is X" / cross-cutting concept orientation?** → `docs/concepts/`.
4. **"How we do X" engineering practice?** → `docs/guides/`.
5. **Deep mechanics, worked examples, long code for one package?** → that package's `docs/<topic>.md`.
6. **An author-facing capability that ships?** → the skill, never hand-authored into a second place.
7. **A guard governing *creation* of a new file?** → stays inline in the CLAUDE.md nearest the
   creation point. A `paths:` rule fires on a *read* of an existing matching file — it can never fire
   at the moment a new file is being written, so this class can never move to `.claude/rules/`.
8. **None of the above?** → it stays **only** if it prevents a specific mistake someone editing this
   directory makes. Otherwise delete it — after confirming the statement still has a home a real
   session would reach.

The order is load-bearing: contraband is removed first because removing it frequently brings an
over-budget file back under budget without touching a single rule.

## Two standing rulings

- **Decision history is not a category of its own.** Design exploration folds into the committed
  document that owns the shape it explains — a `docs/architecture/*.md` page, or the docstring of the
  module that enforces the shape. A decision with no such home is a signal that document is
  incomplete, not that `CLAUDE.md` should hold it.
- **A contract number is not a one-run metric.** A durable invariant — a count code enforces — belongs
  in code as a named constant, and docs cite the constant, never the number. A measurement that must
  persist belongs, dated and with its corpus, in the committed document that owns the shape it
  measures.

## Reachability is the gate this depends on

Relocating a statement out of an always-loaded file only helps if something still reaches it. Two
failure modes to check before relocating:

- **The destination is itself unreachable.** A page linked from nowhere is functionally deleted, not
  relocated — verify the destination has an inbound link from a page a real session opens.
- **The trigger doesn't actually fire.** A `.claude/rules/<name>.md` file with a typo'd or missing
  `paths:` glob validates as a normal markdown file and silently never activates — see
  [`docs/guides/collection-validation.md`](../guides/collection-validation.md) for the `claude-rules`
  collection that now catches this at `vat resources validate` time.
