# How Ovis controls a live session

Chat and Terminal are two views of one pane. Switching views keeps the agent running in
the same terminal. The host reads the agent's conversation for Chat and streams the PTY
for Terminal. Herdr or herdr-core owns the PTY, scrollback and running agent.

```text
Web, desktop and mobile UI       ovis sdk, ovis mcp       Scripts
          │                              │                   │
    createHostClient                createSurface     createNativeClient
          └──────────────────────────────┴───────────────────┘
                       Ovis SDK · HTTP and OvisChannel
                                      │
                           Ovis Host on the entry PC
                        permissions and machine routing
                                      │
                         Host on the selected PC
                         ├─ SessionManager
                         ├─ AgentController → agentDriver
                         └─ terminal input and event streams
                                      │
                           herdr or herdr-core
```

The entry PC can also be the selected PC. When a client selects another machine, the
entry host routes requests and sockets to that PC. The host with the pane checks the live
agent and executes the operation.

## How a message reaches the agent

1. The [web client](../apps/web/src/lib/host.ts) supplies the current native or relay
   transport. The [CLI and MCP](../packages/sdk/surface.ts) share one tool registry
   for listing and calling operations. A script can use [the native client](../packages/sdk/core.ts)
   directly.
2. [OvisChannel](../packages/sdk/channel.ts) orders socket events. The browser keeps its
   connection for terminal attachments, receipts and reconnects. A one-shot SDK send
   attaches without resizing the terminal and waits for the matching receipt.
3. [PermissionManager](../apps/host/services/access/permission-manager.ts) derives the
   caller's rights. [MachineManager](../apps/host/services/machines/machines.ts) maintains
   the roster and the connections to other PCs. The same [routing rules](../apps/host/services/machines/machine-routing.ts)
   cover local aliases, remote HTTP requests and terminal sockets.
4. [SessionManager](../apps/host/core/session-manager.ts) tracks the runtime lifetime
   and coordinates pane creation, moves and closure. A passive roster read leaves the
   input queue untouched. A delivery read checks the agent at the time of the write.
5. [AgentController](../apps/host/core/agent-controller.ts) coordinates launches, reads,
   model changes, prompt answers and input. The [driver](../apps/host/agents/agent-driver.ts)
   supplies the operations that the agent implements. For example, an idle Codex can take
   a turn on its verified thread. A terminal-only command goes through the pane's input lane.

## What can change while a client waits

| What the client holds | What the host checks |
| --- | --- |
| Machine and pane ID | The current occupant, which can change when a tab moves or a process exits |
| A session `target` from the roster | The runtime, terminal and reported conversation after input admission |
| A model `binding` | The live control and whether the agent still offers the selection |
| A prompt ID | The question on screen when the answer arrives |
| A saved conversation ID | The agent's history and resume rules, including Claude's source store |

An unconfirmed agent session has no `target`. A send without one follows the pane's
current agent. A delayed client can require a confirmed selection by passing the
original target. [Session examples](sdk-sessions.md) cover stale selections, lost
receipts and resynchronization after missed events.

## Where FAP fits

The native SDK and the web app's session client work without the FAP runtime.
`client.agents` addresses FAP threads. The optional [FAP adapter](../packages/sdk/fap.ts)
offers native operations under `ovis_session_*` and delegates standard thread calls to the
FAP link. A thread ID and a live pane ID have independent lifetimes.
