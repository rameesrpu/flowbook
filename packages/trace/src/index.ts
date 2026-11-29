/** Capture format version produced by the fbtrace C library (clib/fbtrace/FORMAT.md). */
export const CAPTURE_FORMAT_VERSION = 1;

export { parseElf, type Elf, type ElfFunction } from './elf.js';
export { parseCapture, type CaptureRecord, type ParsedCapture } from './capture.js';
export { decode, type DecodeInput, type DecodeSummary, type TraceEvent } from './decode.js';
export { compiledFiles, functionAnchors, type AnchorResult, type FnAnchor } from './anchors.js';
export {
  listRunDirs,
  readManifest,
  readRun,
  readRunFiles,
  resolveStore,
  RunManifest,
  type StoredManifest,
  type StoredRun,
} from './store.js';
export { INDEX_SCHEMA_VERSION, TraceIndex, type RunRow } from './db.js';
export {
  countSteps,
  refSlug,
  renderText,
  signalLabel,
  summarizeRun,
  summarizeWithBudget,
  tasksToJson,
  toFlowRecords,
  type FnRef,
  type Item,
  type RefMeta,
  type TaskTree,
} from './summarize.js';
