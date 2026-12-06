# Unreleased: evaluation definition identity

Static `jevJudge` and `jevAnalyst` versions now bind authored question order and
Choice alternative order in addition to their canonical content. The request is
not sorted or rewritten. Optional undefined SDK fields remain absent from the
JSON document, so JSON round-trips retain the same identity.

This intentionally changes static evaluator version hashes. A cached verdict from
the previous identity scheme must not be treated as evidence for a reordered

Static `jevJudge` and `jevAnalyst` versions now bind authored question order and
Choice alternative order in addition to their canonical content. The request is
not sorted or rewritten. Optional undefined SDK fields remain absent from the
JSON document, so JSON round-trips retain the same identity.

This intentionally changes static evaluator version hashes. A cached verdict from
the previous identity scheme must not be treated as evidence for a reordered
classifier definition. Existing caches remain stored under their previous versions;
this change does not delete or migrate them.

`asJudge` and `asAnalyst` capture callback references when constructed and detach
metadata arrays/objects from the supplied options. Replacing `options.evaluate`,
`options.map` or `options.record` later no longer changes an already-versioned
adapter. Construct another adapter with a new version for an intentional change.
