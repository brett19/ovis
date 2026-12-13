### Added
- Watch one pane with `live.events()` and send to the conversation selected in `sessions.list`
  with its `target`. A host that cannot verify the target refuses the send.
- Read a question or approval card with `sessions.prompt` and answer the displayed card
  with `sessions.answer` in the SDK, CLI or MCP.
### Fixed
- Chat refreshes the conversation when a terminal changes under the same pane ID. The model
  picker checks that the agent still offers the selected model or effort before changing it.
- Ovis can connect to a pane's Codex server when macOS omits the socket creation event.
- Canceling a usage sign-in through a relay reaches the same PC that started it.
