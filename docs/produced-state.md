# Produced state and artifact revisions

`extractProducedState(events)` reduces one emission-ordered event stream to the latest observed artifact and proposal state for completion checking. Keep the original stream for history.

Artifacts use the exact `name`, then `uri`, then `artifactId` as identity. A later event for that identity replaces its content and type. Distinct output paths stay distinct even when an emitter reuses an artifact ID. No path normalization, rename or deletion is inferred.

Proposals use `proposalId`. A later rejected or pending observation must not leave an older approval eligible for scoring. Missing content on the latest observation is unknown evidence; it is not filled from an older revision.

The helper does not verify a provider transaction. Tool-call names are invocations, not successful execution receipts. Validate payment or fulfillment through the owning integration and the existing completion and trace-verification APIs.

Input ordering is the caller's responsibility. Do not combine unordered collectors and claim a current snapshot.
