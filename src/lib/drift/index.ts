export {
  captureReferenceHashes,
  captureReferenceHashesStrict,
  type StrictCaptureResult,
} from "./capture";
export {
  checkPageDrift,
  checkAllPagesDetailed,
  checkAllPagesDetailedCached,
  createSweepResolver,
  type FileCache,
  type SweepOptions,
  type DriftReport,
  type PageDriftSummary,
  type PageDriftDetail,
  type RefDrift,
  type RefStatus,
} from "./check";
export {
  sweepDrift,
  type DriftSelection,
  type DriftSweepInput,
  type DriftSweepResult,
} from "./sweep";
export { langForPath } from "./treesitter";
export {
  resolveSymbol,
  defaultSymbolResolver,
  type SymbolResolver,
} from "./symbol-index";
export { locateSymbolLine } from "./fallback-locate";
export type { ResolvedSymbol } from "./symbol";
export {
  classifyReference,
  REF_STATUS_SEVERITY,
  type Probe,
  type Detail,
  type SymbolResolution,
} from "./classify";
export { contentHash } from "./hash";
export {
  proposeRepairsForPage,
  type PageRepairs,
  type RefRepair,
  type RepairCandidate,
  type RepairConfidence,
  type RepairProposalOptions,
  MAX_PARSED_FILES,
  REPAIR_READ_CONCURRENCY,
} from "./repair";
