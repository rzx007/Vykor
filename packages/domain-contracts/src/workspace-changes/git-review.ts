export type GitReviewFileStatus = "added" | "modified" | "deleted" | "renamed" | "copied" | "untracked";
export type GitReviewDiffScope = "uncommitted" | "unstaged" | "staged";

export interface GitReviewChangesOptions {
  scope?: GitReviewDiffScope;
  ignoreWhitespace?: boolean;
}

export interface GitReviewFileDiffOptions extends GitReviewChangesOptions {
  path: string;
  status?: GitReviewFileStatus;
}

export interface GitReviewChangedFile {
  path: string;
  oldPath?: string;
  status: GitReviewFileStatus;
  additions: number | null;
  deletions: number | null;
  binary: boolean;
}

export interface GitReviewChangesResult {
  rootPath: string;
  files: GitReviewChangedFile[];
  totalAdditions: number;
  totalDeletions: number;
}

export interface GitReviewFileDiffResult {
  path: string;
  patch: string;
  binary: boolean;
}

export interface GitReviewRepositoryResult {
  isRepository: boolean;
  rootPath: string | null;
}
