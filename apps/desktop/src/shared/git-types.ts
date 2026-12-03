import type {
  GitReviewChangedFile,
  GitReviewChangesOptions,
  GitReviewChangesResult,
  GitReviewDiffScope,
  GitReviewFileDiffOptions,
  GitReviewFileDiffResult,
  GitReviewFileStatus,
  GitReviewRepositoryResult,
} from "@vykor/protocol"

export type DesktopGitFileStatus = GitReviewFileStatus
export type DesktopGitDiffScope = GitReviewDiffScope
export type DesktopGitChangedFile = GitReviewChangedFile
export type DesktopGitChangesResult = GitReviewChangesResult
export type DesktopGitFileDiffResult = GitReviewFileDiffResult
export type DesktopGitIsRepositoryResult = GitReviewRepositoryResult

export interface DesktopGitReviewRequest {
  id: number
  path?: string
  scope?: DesktopGitDiffScope
  /** Explicit repository from a stored Run observation; diff is still current. */
  rootPath?: string
}

export interface DesktopGitChangesInput extends GitReviewChangesOptions {
  rootPath: string
  sessionId?: string
}

export interface DesktopGitFileDiffInput extends GitReviewFileDiffOptions {
  rootPath: string
  sessionId?: string
}

export interface DesktopGitIsRepositoryInput {
  path: string
  sessionId?: string
}
