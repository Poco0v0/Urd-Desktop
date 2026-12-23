// 阶段 5：/rewind 文件恢复（基于项目外独立 bare Git 快照仓库）。
// 快照仓库：<数据目录 C2Refresh>/snapshots/<project-id>.git
// GIT_DIR、GIT_INDEX_FILE 指向快照仓库，GIT_WORK_TREE 指向项目文件夹：读写的是项目里的文件，但不碰项目自己的 .git/index 和暂存区。

export {
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_SNAPSHOTS,
  DEFAULT_MAX_REPO_BYTES,
  DEFAULT_MIN_FREE_BYTES,
  type SkippedLargeFile,
  type TurnChanges,
  type TurnFile,
  type SnapshotRecord,
  type RestoreDiffItem,
  type ProtectedConflict,
  type RestorePreview,
  type RestoreStage,
  type RestoreJournal,
  type RestoreResult,
  type SnapshotOptions,
  type RestoreOptions,
} from "./rewind/types";
export { projectSnapId, readInterruptedRestore } from "./rewind/repository";
export {
  pruneSnapshots,
  takeSnapshot,
  bindSnapshotById,
  bindPendingSnapshot,
  markTurnEnd,
  listSnapshots,
  findSnapshotForRewind,
} from "./rewind/snapshots";
export { previewRestore, restoreToSnapshot } from "./rewind/restore";
export { turnChanges, turnFileText } from "./rewind/turn";
export { formatSnapshotSkipSummary, formatRestoreConfirmBody } from "./rewind/summary";
