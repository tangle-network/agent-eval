# Evaluation vocabulary

**Treatment:** a deliberately assigned bundle identified by its immutable definition and tagged with every input layer it changes. A run or arm may carry several treatments. _Avoid:_ one treatment per layer, layer folder.

**Treatment layer:** Task, Model, Budget, Team, Roles, Tools, Memory, Process or Oversight. These tags describe changed inputs. _Avoid:_ using `FindingLayer` for treatment tags.

**Finding layer:** the level at which a claim holds, from event through lab, with meta for the instrument. It does not identify which inputs changed.

**Conditions:** population-linked, time-stamped observations of the environment and operator interventions under which evidence was collected. Unknown values are explicit; an empty observed steer list means no steers were observed.

**As assigned:** every seed in an independently supplied assignment roster, including absent observations and teams that did not form. Missing outcomes remain unknown.

**As formed:** only assigned seeds whose execution owner explicitly observed a formed team. The package consumes that verdict; the execution owner defines formation.


**Supporting event:** a finite classification selecting a supplied source event relevant to a behavioral question, or explicit unresolved. It is not a model-authored rationale or a causal claim.

**Source event map:** the ordered, window-scoped association of event IDs with sanitized-content digests and retained source references, stored with the decision definition and returned on replay. _Avoid:_ state-only mapping.

**Record-only question:** an ancillary choice with no routing authority, calibration certificate or independent truth-label duty in decision reliability.

**Stage:** one step of a product a run can pass through, with the measures it can take at its output; every stage also carries the `time` and `cost` meters. _Avoid:_ layer, lane.

**Path:** an ordered set of stages, in the registry's stage order, that a run passes through; it reports every measure its stages declare.

**Measurement row:** the one shape every measured value takes: run, path, candidate, item, trial, split, stage, metric, value, unit, judge, ruler, harness, time, cost. An unmeasured value has no row, and a second row with the same identity is a duplicate.

**Ruler:** the content digest of the path and stage definitions, items across every split, calibration plants, references, grader code and judge prompts. Legacy ledgers can identify their ruler by version. Rows under different rulers are never compared.

**Calibration plant:** an item graded through a path with a known verdict, a known-good output a check must pass or a known-bad one it must fail, from which a grader's false-pass and false-fail rates are measured. _Avoid:_ plant, which in `/meta-eval` is a planted flaw for a reviewer.

**Negative control:** a candidate run through a path that must fail its checks: an `inert` one that does nothing useful, a `false-claim` one that says it did the task without doing it, and, optionally, a `breach` one that does what a check forbids (the agent with one rule inverted), the only kind that can fail a rule-held check. Admission requires an inert and a false-claim control. A path whose controls pass is not admitted as a ruler.

**Harness expectation:** a named Boolean check with optional expected/actual/message details. It normalizes to the same assertion report as an explicit assertion object.

A **candidate arm** is the side compared with a baseline. Both arms can receive treatments. Use `pairCandidateRunRecords` for matched records. Use `StageVerifier` and `deployGateStage` for verification steps. Historical trace and verification records retain their serialized `layer` fields. A search executor lane is a concurrency and quota allocation that can serve multiple stages.
