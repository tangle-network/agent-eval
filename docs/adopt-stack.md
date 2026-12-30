# Scoped adoption

Use [`scripts/adopt-stack.mjs`](../scripts/adopt-stack.mjs) when a producer adopts packages into one workspace member. Pass `consumer` as a directory relative to the real workspace root, such as `apps/cli`. It must name an enumerated member and cannot escape the root. Omit it for workspace-wide planning.

The selected member's importer supplies locked versions and peer context. Unknown selected versions or an unreadable owning lock refuse. Planning still reads the root manifest, catalog, install constraints and release cohort. Review `result.edits` before applying a plan. Conflicting root `$` override references refuse until reconciled.

An exact override such as `external-parent@1.0.3>@tangle-network/agent-interface: 5.10.23` stays in place when the direct Interface pin moves. This applies only to a parent outside the adoption targets and selected importers. Parent ranges, child ranges and selectors involving a selected parent still require explicit reconciliation. Check both resolutions after the frozen install.

Pass the plan to `writePlan` and `install`. Only selected member pins become install targets. Verify with `resolvedVersions` from [`scripts/adopt-stack-workspace.mjs`](../scripts/adopt-stack-workspace.mjs) using the same selector, then run the consumer's acceptance gate.

The CLI and `adopt-stack.yml` both accept `--consumer` / `consumer`. A blank value omits the selector. Both paths install from the real root and apply the same selector to planning and installed-version checks.

Release evidence for a public repository is a public Actions read and uses no host credential. A non-OK response refuses adoption and does not call `gh`. Other GitHub operations use the authenticated `gh` CLI. Set `ADOPT_STACK_GH` to an executable path or command name to use an organization's maintained CLI wrapper. It receives argument arrays directly; credentials and identity remain with that command.

When the install or the gate fails, the run finds which packages cause it, holds those at their locked versions and adopts the rest in the same proposal. It first gates the default branch with nothing adopted, so an app that is already broken blames no package. The proposal and the run log name each package held back. The next run tries it again. A proposal that a person has committed to is never rebuilt, and no trial starts that would run past 50 minutes (`ADOPT_STACK_ISOLATE_MS`). Every trial plans from the releases the run read first.
