# 0.184.0: installed product adoption

The new version publishes the merged typed evaluator and System One APIs, named Jev in that
version, that were not in the previously published 0.183.0 artifact. JS and Python distribution versions remain in lockstep.

`@tangle-network/agent-eval/systemone/protocol` (`/jev/protocol` in 0.184.0) is a leaf export of the
existing protocol implementation.
Products can validate native requests/responses without importing analyst/campaign execution.
Native extension metadata is preserved, not projected away; lossy non-JSON metadata is rejected
before consumers persist an apparently valid but changed observation.

Release this version through the existing verify-and-publish workflow before merging consumers
pinned to 0.184.0. A source manifest version is not evidence that the npm artifact is available.
