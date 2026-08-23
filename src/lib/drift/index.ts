export {
  captureReferenceHashes,
  captureReferenceHashesStrict,
  type StrictCaptureResult,
} from "./capture";
export {
  checkPageDrift,
  checkAllPages,
  checkAllPagesDetailed,
  checkAllPagesDetailedCached,
  createSweepResolver,
  type FileCache,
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
export {
  langForPath,
  resolveSymbol,
  defaultSymbolResolver,
  locateSymbolLine,
  type ResolvedSymbol,
  type SymbolResolver,
} from "./treesitter";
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
  applyRepair,
  type PageRepairs,
  type RefRepair,
  type RepairCandidate,
  type RepairConfidence,
  type RepairProposalOptions,
  type ApplyRepairResult,
  MAX_PARSED_FILES,
  REPAIR_READ_CONCURRENCY,
} from "./repair";
