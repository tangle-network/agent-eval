# Agent-failure diagnosis

`@tangle-network/agent-eval/diagnosis` exports one engine: `diagnoseSpans(spans, context, options)`.
It reads flat spans and returns a findings document that validates against the diagnosis kit's schema, `https://tangle.tools/schemas/diagnosis-findings-v1.json`.

The engine is a plain function.
It keeps no storage, files no issues, and retains nothing.
In model mode its only network use is the caller's transport; in deterministic mode it makes no call.

`context` names the subject (`internal` or `customer`), a label in the owner's words, an optional `focus` question, and `contentIncluded`.
Content is excluded by default: prompt, response, and tool payload attributes are dropped before anything reads the spans.
Only an internal context may carry a `topology` (a run graph); a customer context with one is refused.

4. Every cited span id must exist in the input and belong to one run.
   A model row that cites an unknown or shared id is rejected with its reason in `result.rejected`.
