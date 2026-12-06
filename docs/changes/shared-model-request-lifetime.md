# Model request lifetime and cost interpretation

The existing physical-attempt loop now keeps `timeoutMs` active until the full
response body has been read, for both successful and failed HTTP responses.
`deadlineMs` also bounds each remaining request and retry wait; an already-expired
operation does not dispatch. Cancelling during `Retry-After` or exponential backoff
stops that wait immediately. A late transport response after the deadline fails

The existing physical-attempt loop now keeps `timeoutMs` active until the full
response body has been read, for both successful and failed HTTP responses.
`deadlineMs` also bounds each remaining request and retry wait; an already-expired
operation does not dispatch. Cancelling during `Retry-After` or exponential backoff
stops that wait immediately. A late transport response after the deadline fails
with the cancellation error rather than becoming a result or a new retry.

Results and receipts use the same reported-cost parser. Invalid negative or
non-finite provider prices are not exposed as observed cost; an explicitly reported
zero remains zero. Token-price estimates, when available, remain estimates. This
is provider-level parsing, not evidence of a Router customer charge: product
consumers must keep their customer receipt and payer attribution.
