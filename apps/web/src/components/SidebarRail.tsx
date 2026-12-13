import { Folder, PanelLeftOpen, Plus, Search, Settings } from "lucide-react";
import type { Machine } from "../../../../packages/protocol/machines.ts";
import { rosterPanes } from "../lib/dagPane.ts";
import { useT } from "../lib/i18n.ts";
import type { SidebarActivity } from "../lib/sidebarActivity.tsx";
import { knownStatus } from "../lib/status.ts";
import { AgentMark } from "./AgentMark.tsx";
import { displayPaneTitle } from "./SidebarParts.tsx";
import "./SidebarRail.css";

export interface SidebarRailProps {
  readonly machines: readonly Machine[];
  readonly selectedMachineId: string;
  readonly selectedPaneId: string | null;
  readonly activity: SidebarActivity;
  readonly newDisabled: boolean;
  readonly onExpand: () => void;
  readonly onNew: () => void;
  readonly onSelect: (machineId: string, paneId: string | null) => void;
  readonly onPalette: () => void;
  readonly onSettings: () => void;
}

interface RailEntry {
  readonly key: string;
  readonly machineId: string;
  readonly paneId: string;
  readonly label: string;
  readonly agent: string | null;
  readonly status: "working" | "blocked" | "done" | null;
  readonly current: boolean;
}

/**
 * Compact 44px desktop icon rail shown when the full sidebar is collapsed: keeps workspace/agent
 * switching, status visibility, new session, command palette and settings one click away.
 */
export function SidebarRail({
  machines,
  selectedMachineId,
  selectedPaneId,
  activity,
  newDisabled,
  onExpand,
  onNew,
  onSelect,
  onPalette,
  onSettings,
}: SidebarRailProps) {
  const t = useT();
  const entries: RailEntry[] = [];

  for (const machine of machines) {
    const snapshot = machine.snapshot;
    if (!snapshot) continue;
    for (const workspace of snapshot.workspaces) {
      const workspacePanes = rosterPanes(
        snapshot.panes.filter((pane) => pane.workspace_id === workspace.workspace_id),
        machine.id === selectedMachineId ? selectedPaneId : null,
      );
      const agents = workspacePanes.filter((pane) => pane.agent != null);
      if (agents.length > 0) {
        for (const pane of agents) {
          const rawStatus = activity.status(machine.id, pane);
          const known = knownStatus(rawStatus);
          const status = known === "working" || known === "blocked" || known === "done" ? known : null;
          const title = displayPaneTitle(pane);
          entries.push({
            key: `${machine.id}:${pane.pane_id}`,
            machineId: machine.id,
            paneId: pane.pane_id,
            label: `${title} · ${workspace.label}`,
            agent: pane.agent ?? null,
            status,
            current: machine.id === selectedMachineId && pane.pane_id === selectedPaneId,
          });
        }
      } else if (workspacePanes[0]) {
        const first = workspacePanes[0];
        const current = machine.id === selectedMachineId && workspacePanes.some((pane) => pane.pane_id === selectedPaneId);
        entries.push({
          key: `${machine.id}:${workspace.workspace_id}`,
          machineId: machine.id,
          paneId: first.pane_id,
          label: workspace.label,
          agent: null,
          status: null,
          current,
        });
      }
    }
  }

  return (
    <nav className="sidebar-rail" aria-label={t("Workspace list")}>
      <div className="sidebar-rail-group">
        <button
          type="button"
          className="icon-button sidebar-rail-item"
          aria-label={t("Show workspace list")}
          title={t("Show workspace list")}
          onClick={onExpand}
        >
          <PanelLeftOpen aria-hidden="true" />
        </button>
        <button
          type="button"
          className="icon-button sidebar-rail-item"
          aria-label={t("New workspace")}
          title={t("New workspace")}
          disabled={newDisabled}
          onClick={onNew}
        >
          <Plus aria-hidden="true" />
        </button>
      </div>

      <div className="sidebar-rail-divider" aria-hidden="true" />

      <div className="sidebar-rail-list">
        {entries.map((entry) => (
          <button
            key={entry.key}
            type="button"
            className="sidebar-rail-item"
            aria-label={entry.label}
            title={entry.label}
            aria-current={entry.current ? "true" : undefined}
            onClick={() => onSelect(entry.machineId, entry.paneId)}
          >
            {entry.agent ? <AgentMark agent={entry.agent} size={16} /> : <Folder aria-hidden="true" />}
            {entry.status !== null && <span className="sidebar-rail-dot" data-status={entry.status} aria-hidden="true" />}
          </button>
        ))}
      </div>

      <div className="sidebar-rail-footer">
        <button
          type="button"
          className="icon-button sidebar-rail-item"
          aria-label={t("Command palette")}
          title={t("Command palette")}
          onClick={onPalette}
        >
          <Search aria-hidden="true" />
        </button>
        <button
          type="button"
          className="icon-button sidebar-rail-item"
          aria-label={t("Settings")}
          title={t("Settings")}
          onClick={onSettings}
        >
          <Settings aria-hidden="true" />
        </button>
      </div>
    </nav>
  );
}
