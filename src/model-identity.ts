/**
 * What a model id says about itself: whether it pins a snapshot, and the sentinel for "the
 * harness's own default model". A run executor needs these at startup and nothing else here.
 */

export { HARNESS_NATIVE_MODEL } from './agent-profile'
export { modelHasSnapshot, modelSnapshot } from './run-record'
