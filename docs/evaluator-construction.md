<a id="evaluator-construction-plan-execute-audit"></a>

# Evaluator construction

## Plan before spending

Choose the false-acceptance and false-rejection limits that would make the checker useful. Ask `planEvaluatorAudit` how many fresh independent controls each class needs even if the checker makes no errors. Group variants by source. A source used in development cannot supply fresh audit evidence. Keep the audit allowance available to the independent evaluator. [Planning checks](../tests/meta-eval/evaluator-audit-planning.test.ts) · [Evaluator admission](./evaluation-integrity.md#audit-an-evaluators-errors)

## Retain external check calls

Wrap the external Runtime call in [retained dispatch](./retained-dispatch.md). The product job owns one durable episode directory through retries. Store its identity before the first call. Charge an uncertain call to its original allowance until its outcome can be reconciled. Reopening an empty directory would spend that allowance again.

Freeze the request before dispatch and bind every behavior-changing dependency, including the result decoder, into its scope. Validate the complete returned value. A retained execution failure is still a successfully recorded response. Keep generated code outside the journal’s write permissions. If supplying a storage adapter, verify its conditional append under competing writers and after a restart. Content hashes alone cannot establish who was allowed to write.

## Prove the persistence path

The [external-effects proof](../scripts/prove-retained-dispatch.ts) exercises filesystem contention, process death after the effect and recovery with the same directory. The [integrity proof](../scripts/prove-retained-dispatch-integrity.ts) exercises journal loss and decoder changes. A product integration must separately demonstrate its actual retry identity, storage permissions, cost reconciliation and independently audited checker on fresh controls.

## Prove retained dispatch

```sh
pnpm exec tsx scripts/prove-retained-dispatch.ts
```
