# Profile JSON identity

`toAgentProfileJson` converts a profile's JSON document through `ledger-core/canonical`. Object properties whose value is `undefined` are omitted, including nested optional properties. Everything else must have a faithful canonical JSON representation. Functions, symbols, non-finite numbers, BigInt, class instances, Map, Set, sparse arrays, undefined array members, malformed Unicode and cycles are refused with `AgentProfileCellValidationError`. Custom `toJSON` is not a way to substitute different evidence.

Callers must supply portable data. An absent measurement is not a measured null or zero.

Cell dimensions preserve every own string key, including `__proto__`. A previously stored cell whose dimension was omitted from its digest no longer verifies against that dimension. Do not relabel or rewrite an old cell's digest; retain the original record as unverifiable and issue a fresh measurement when needed.

`sourceProfile.hash` commits to the profile alone. `sourceProfile.kind` also contributes to the cell ID, so a source identity join should compare both kind and hash. A loose product-specific fingerprint must not claim to be a validated canonical AgentProfile merely because it is JSON-serializable.

Regression coverage: [`tests/agent-profile-cell.test.ts`](../tests/agent-profile-cell.test.ts).
