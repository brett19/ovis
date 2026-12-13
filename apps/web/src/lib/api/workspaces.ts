import { host } from "../host.ts";

export const {
  createWorkspace, createWorktree, listWorktrees, readWorktreeInventory, openWorktree, fetchSessionHistory,
  resumeSession, sessionHistoryOffered, createTab, renameTab, moveTab, moveTabToWorkspace, closeTab,
  renameWorkspace, moveWorkspace, closeWorkspace, removeWorktree,
} = host.workspaces;
