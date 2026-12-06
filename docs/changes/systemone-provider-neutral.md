# System One is provider-neutral

The Jev surface is renamed to System One, because the same typed decision protocol is now served by
TypeSafe (Jev), Cloudflare Workers AI (Clef, Clef-flash) and Perplexity (pplx-decider). The wire
format does not change, so recorded requests and answers stay readable. There are no aliases: each
consumer renames in the pull request that bumps its pin.

| Before | After |
| --- | --- |
| `@tangle-network/agent-eval/jev`, `/jev/protocol` | `/systemone`, `/systemone/protocol` |

Historical records keep their old signal ids and versions; a reader that filters on `jev` must also
accept `systemone`.
