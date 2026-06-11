export { captureReferenceHashes } from "./capture";
export {
  checkPageDrift,
  checkAllPages,
  checkAllPagesDetailed,
  type DriftReport,
  type PageDriftSummary,
  type PageDriftDetail,
  type RefDrift,
  type RefStatus,
} from "./check";
export { langForPath, resolveSymbol, type ResolvedSymbol } from "./treesitter";
export { contentHash } from "./hash";
export {
  proposeRepairsForPage,
  applyRepair,
  type PageRepairs,
  type RefRepair,
  type RepairCandidate,
  type RepairConfidence,
  type ApplyRepairResult,
} from "./repair";
