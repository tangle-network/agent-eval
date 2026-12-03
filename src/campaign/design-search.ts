/**
 * The design-search surface: what a caller needs to run designs another
 * package executes through the kernel's full path, and to check the result
 * from the ledger.
 */
export {
  planDesignSearch,
  type RunDesignNoiseFloorOptions,
  type RunDesignSearchOptions,
  type RunDesignSearchResult,
  runDesignNoiseFloor,
  runDesignSearch,
} from './presets/run-design-search'
export type { RunOptimizationSearchOptions } from './presets/run-optimization'
export {
  SEARCH_DESIGN_ROLE,
  type SearchDesign,
  type SearchDesignFactor,
  type SearchDesignFactors,
  searchDesignCodec,
} from './search-design'
export {
  type SearchIntakeBlob,
  type SearchIntakeRequest,
  searchIntakeIndex,
} from './search-kernel'
export {
  kernelSearchOpening,
  type OpenKernelSearchOptions,
  openKernelSearch,
  readSearchHeaderRecord,
  type SearchKernelPreflight,
} from './search-kernel-opening'
export {
  type SearchLaneBlockReport,
  type SearchLaneBlocks,
  searchLaneBlockReport,
  searchLaneBlocks,
} from './search-lane-blocks'
export {
  type SearchPoolCandidate,
  type SearchPoolProposerOptions,
  searchPoolProposer,
} from './search-pool-proposer'
export {
  drawSearchTasks,
  SEARCH_TASK_DRAW_ROLE,
  type SearchTaskDraw,
  type SearchTaskDrawOptions,
  type SearchTaskDrawResult,
  type SearchTaskDrawVerification,
  verifySearchTaskDraw,
} from './search-task-draw'
