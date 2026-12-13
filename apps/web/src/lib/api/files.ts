import { host } from "../host.ts";
export type { RepoDiffQuery, PullRequestTarget } from "../../../../../packages/sdk/host.ts";

export const {
  fetchDirectories, createDirectory, fetchFileInfo, fetchEditableText, saveEditableText, fetchProjectFavicon,
  projectFaviconUrl, fileUrl, fetchRepoDiffRefs, fetchRepoDiffFiles, fetchRepoDiffFile, fetchPullRequest,
  fetchPullRequestLog, mergePullRequest,
} = host.files;
