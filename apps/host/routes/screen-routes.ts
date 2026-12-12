import { badRequest, jsonResponse, readJsonObject, setRequestRoute } from "../platform/http.ts";
import { sameOrigin } from "../services/access/machine-security.ts";
import { coreConnection } from "../herdr-core/runtime.ts";
import { capabilities } from "../runtime/capabilities.ts";
import { screenPresence, type ScreenPresence } from "../terminal/screen-presence.ts";
import { PRESENCE_PANES_MAX, PRESENCE_TTL_MS } from "../../../packages/protocol/screen-presence.ts";

export const SCREEN_PRESENCE_PATH = "/api/screen/presence";

export interface ScreenRouteDeps {
  readonly presence: ScreenPresence;
  /** the id of the core whose terminals this server reaches on its own hc connection, or null where it reaches none (plain herdr) */
  readonly core: () => Promise<string | null>;
}

const servedCore = async (): Promise<string | null> => capabilities().attach === "hc" ? (await coreConnection().hello()).core.id : null;

const refuse = (code: string, message: string, status: number): Response => jsonResponse({ error: { code, message } }, status, { "cache-control": "no-store" });

const paneList = (value: unknown): string[] | null =>
  Array.isArray(value) && value.length <= PRESENCE_PANES_MAX && value.every((pane): pane is string => typeof pane === "string" && pane !== "") ? value : null;

/**
 * An Ovis TUI says which panes it shows (packages/protocol/screen-presence.ts). Only this PC's own window may say it (a
 * TUI reaches its PC over loopback), and only for the core this server serves: a pane of another core has another gate.
 */
export async function handleScreenRequest(request: Request, pathname: string, ownWindow: boolean, deps: ScreenRouteDeps = { presence: screenPresence, core: servedCore }): Promise<Response | null> {
  if (pathname !== SCREEN_PRESENCE_PATH) return null;
  setRequestRoute(pathname);
  if (request.method !== "POST") return refuse("method_not_allowed", "use POST", 405);
  if (!ownWindow || !sameOrigin(request)) return refuse("local_required", "Only a screen on this PC says where it is.", 403);
  const body = await readJsonObject<{ core?: unknown; screen?: unknown; seq?: unknown; panes?: unknown }>(request);
  if (body instanceof Response) return body;
  const { core, screen, seq } = body;
  const panes = paneList(body.panes);
  if (typeof core !== "string" || !core || typeof screen !== "string" || !screen || typeof seq !== "number" || !Number.isSafeInteger(seq) || panes === null) {
    return badRequest("invalid_params", `core, screen, seq and panes (at most ${PRESENCE_PANES_MAX}) are required`);
  }
  if (await deps.core() !== core) return refuse("core_not_served", "This server does not serve that core.", 409);
  deps.presence.report({ screen, seq, panes });
  return jsonResponse({ ok: true, ttl_ms: PRESENCE_TTL_MS }, 200, { "cache-control": "no-store" });
}
