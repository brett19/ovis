import { LOCAL_MACHINE } from "../../../../packages/protocol/machines.ts";
import type { MachineManager } from "./machines.ts";
import { PC_MOVE_PATH } from "./remote-move.ts";

/**
 * Another PC's own "Adding a PC of your account" routes (docs/account.md), asked through this PC: that PC answers by
 * this server's row there, which for a PC added from the account only watches (read_only), as for any write.
 */
const ACCOUNT_PC_PATH = /^machines\/relay\/account\/(?:check|start|pair)$/;
const WINDOW_PC_PATH = /^\/api\/machines\/relay\/account\/(open|close|signs|sign)$/;

/**
 * A PC route whose answer can take longer than the proxy's usual 75 s: a worktree's creation waits on
 * git and then an agent's start, and a resume on the agent's start and then the check of its store.
 */
// runtime/move/install waits 200 s here: that PC holds the request up to 180 s (dispatch.ts), so an install that ends late is still told
export const slowMachinePath = (path: string): boolean => path === "worktree/create" || path === "sessions/resume" || path === "runtime/move/install" || path === "pane/side-question";

/**
 * A path no route is spelled as: an empty segment (`//`, or a trailing `/`) or an encoded separator.
 * Path checks match the canonical spelling, and the PC proxy drops empty segments before it
 * forwards, so such a path must be no route at all rather than "some other route".
 */
export const nonCanonicalPath = (pathname: string): boolean => pathname.includes("//") || (pathname.length > 1 && pathname.endsWith("/")) || /%2f|%5c/i.test(pathname);
// account/status: a Disconnect here has that PC read its account now (removeDevice.ts refreshConnectedPcs), as the hosted
// list does over its own session; read-only, and refused to a watching device below as that PC refuses one (account/routes.ts)
export const MACHINE_PROXY_PATH = /^(?:session(?:\/passive)?|account\/status|sessions\/(?:history|resume)|agents(?:\/models)?|agent-catalog(?:\/(?:install|sign-in))?|integrations|system|usage\/statusline|pane\/(?:read|scroll|find|selection|conversation(?:\/image|\/tool-output)?|summary|commands|files|docs|omo-tasks|background-agent|plan|artifacts|btw|side-question(?:\/close)?|model|prompt|prompt\/answer|input|keys|close|rename|image|split|zoom|swap|move|resize|clear|focus)|workspace\/(?:create|rename|move|close|directories|diff\/files|diff\/file|diff\/refs|git\/log|git\/branches|git\/show|pr|pr\/log|pr\/merge)|worktree\/(?:create|list|inventory|open|remove)|tab\/(?:create|rename|close|move|move-to-workspace)|layout\/ratio|agent\/(?:rename|commands)|plugins\/actions|plugin\/action|fs\/(?:stat|file|favicon|text))$/;

const LOCAL_API = /^\/api\/(session|agents|agent-catalog$|agent-catalog\/(?:install|sign-in)$|integrations|pane\/|workspace\/|worktree\/|tab\/|layout\/ratio$|agent\/(?:rename|commands)$|plugins\/actions$|plugin\/action$|sessions\/(?:history|resume)$)/;

/** Keep the original machine segment for admission. A local alias is translated only after admission. */
export interface MachineRoute {
  readonly kind: "machines";
  readonly parts: readonly string[];
  readonly id: string | undefined;
  readonly path: string;
  readonly windowAction: string | undefined;
  readonly localAlias: boolean;
  readonly localPath: string | null;
  readonly timeoutSeconds: number;
}

export type HostTarget = { kind: "host" } | { kind: "socket"; id: string | null } | MachineRoute;

/** Only the terminal socket takes its destination from the query. HTTP routing uses the literal path. */
export function hostTarget(url: URL): HostTarget {
  const { pathname } = url;
  if (pathname === "/ws") {
    const id = url.searchParams.get("machine_id");
    return { kind: "socket", id: id && id !== LOCAL_MACHINE ? id : null };
  }
  if (pathname === "/api/machines" || pathname.startsWith("/api/machines/")) return machineRoute(pathname);
  return { kind: "host" };
}

export function machineRoute(pathname: string): MachineRoute {
  const parts = pathname === "/api/machines" ? [] : pathname.slice("/api/machines/".length).split("/");
  const id = parts[0] || undefined;
  const path = parts.slice(1).join("/");
  const windowAction = WINDOW_PC_PATH.exec(pathname)?.[1];
  const localAlias = id === LOCAL_MACHINE && parts.length > 1;
  const localPath = localAlias && LOCAL_API.test("/api/" + path) ? "/api/" + path : null;
  // Hold the inbound request longer than the PC proxy waits for the response.
  const timeoutSeconds = pathname === "/api/machines/events" || windowAction === "signs" ? 0
    : path === "runtime/move/install" || path === "machines/relay/account/pair" ? 210
    : slowMachinePath(path) || pathname === "/api/machines/relay/account/pair" ? 180 : 80;
  return { kind: "machines", parts, id, path, windowAction, localAlias, localPath, timeoutSeconds };
}

export type ForwardKind = "api" | "account-records" | "account-pc" | "window-links" | "move";

/** The subset of machine requests served by a second PC. Other requests stay with this registry. */
export function forwardKind(route: MachineRoute, method: string, manager: Pick<MachineManager, "ownWindowDrives">,
  accountOpensAll: boolean, ownWindow: boolean): ForwardKind | null {
  const { path, id } = route;
  if (MACHINE_PROXY_PATH.test(path)) return "api";
  if (method === "POST" && accountOpensAll && path === "account/records") return "account-records";
  if (method === "POST" && ACCOUNT_PC_PATH.test(path)) return "account-pc";
  if (method === "GET" && ownWindow && path === "pc-links" && manager.ownWindowDrives(id ?? "")) return "window-links";
  if (PC_MOVE_PATH.test(path)) return "move";
  return null;
}
