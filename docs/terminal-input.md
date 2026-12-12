# Terminal input

libghostty runs the terminal (Ovis draws its rows, `apps/web/src/lib/ghostty/`) and herdr owns the PTY. Keys,
composition and the mouse go through `apps/web/src/lib/terminalInput/`, adapted from xterm.js's input code.
The screen is rendered from the attach stream.

## Input modes and drafts

The terminal takes input two ways: Direct typing, the default, and Input line, a line edited before
it is sent.

The input line keeps its unsent text per `paneStorageId(machineId, paneId)`, including across
lens changes and reloads. Storage refusal falls back to memory for view changes. Pending sends
are shared across mounts, so switching modes cannot submit the same pending line twice. A late
acknowledgement removes only an unchanged sent prefix; replacement text stays even if it happens
to equal the text sent before it. Editing remains available while disconnected; sending does not.
Passwords use the separate non-persistent secret-input path.

The terminal's inputs (the input line and the helper textarea of direct typing) turn off
autocorrect, autocapitalize and spell-check and set `autocomplete="off"`, which asks an Android
keyboard for no suggestion strip; a keyboard may ignore the request. The chat composer keeps its
suggestions.

Chat Send during work asks a `pending-input` bridge to retain an identified message until the
current response ends. The bridge checks its original connection, attachment, agent and visible
prompt before input and Enter, and each automatic next message waits for evidence that the
preceding turn started and finished. It never sends native Tab and then resends that text. A page
left for another address ends its connection at `pagehide`, also when the browser keeps it for
Back, and its queue is lost like any closed connection's. Connection loss, actual pane detachment
and observe mode pause the pending list; reconnect or reload cannot rearm it. Losing a pane lease
permanently cancels its in-flight send. A queue request that finds no agent in front of the pane is
refused and nothing is typed there. The checks read the pane's live screen, not a viewport scrolled
into its history, and leave a model list alone, since Enter there saves a default. An uncertain
delivery never retries automatically. Secret input stays outside this path. Send now delivers
through the same paste-and-Enter path, except to a working Codex that Ovis started on its own
server: a plain message (no command, mention, `$skill` or path) goes as that server's `turn/steer`,
and is typed only when no steer went (`apps/host/core/pending.ts`).

Direct input arriving before readiness or during a disconnect is held for explicit Send/Discard.
The promise is scoped to what the app knows: keys typed while it knows the link is down are never
sent by themselves. It knows when the terminal's connection has ended, or when the browser reports
its network gone (on any path but a direct local connection to a server on this device: a server on
this device reached through the relay is held too), until the connection answers again with the
network back. A connection that stalls while the browser still reports a network and the socket
stays open is known to be down only when its liveness probe goes unanswered; keys typed while the
probe waits for its answer are held. `HerdrSocket.takesKey` in `apps/web/src/lib/ws.ts` holds the rule and
the probe timing. A key typed while the link is known down, or queued before then and not yet sent,
stays in the draft; keys queued behind a held one stay with it, Enter included. A file's path counts
as typed at the pick, drop or paste that started its upload. Text an input method, dictation or a
paste lets out later (a composition's commit, a key reported as 229) counts as typed when it began
(its `compositionstart` or `paste`). Known limit: text that comes with no start event (Safari's
dictation as a `beforeinput` replacement, a lone key reported as 229) counts as typed when it comes
out.

An IME may commit several code points at once, so printable chunks (including emoji) are retained.
Control sequences are left out, never saved for later execution, and not counted: the terminal's
own answers to a program (cursor position, focus, mouse) arrive the same way. Send transmits the
held text alone, without an Enter typed meanwhile. The draft holds 1,024 characters; text past that
is left out whole and the notice says some input was left out. No draft is replayed on reconnect.
Send tapped during a composition finishes the word first; a keyboard that does not commit in time
gets the tap withdrawn, and a word that commits empty sends nothing, not a bare Enter.

The key bar waits only for a direct-typing composition, so a key cannot overtake its pending
commit; a composition in the input line leaves the key bar live. A key bar key, or a hardware
arrow, Home, Tab, Esc or Ctrl key, empties the helper textarea as Enter does, so a keyboard's later
correction only reaches text typed since the cursor moved.

Direct typing and arrow buttons send logical key chords; herdr encodes them for the PTY's keyboard
protocol. Home/End, Page and Delete/Insert keys use CSI navigation through the attach stream
because herdr's RPC key parser lacks those names. Paste, IME commits and terminal reports pass
through unchanged. The input line and chat composer send their text as typed.

On macOS, Cmd+Left and Cmd+Right in direct typing send Ctrl+A and Ctrl+E, after any pending IME
text. Ctrl+Left and Ctrl+Right are sent unchanged on every platform, so a program in the pane that
binds them (tmux, an editor) still receives them; Option+Left and Option+Right move by word.

## Readiness and failures

A server advertising `input-ready` sends `{type:"input-ready", pane_id}` only after the attach's
initial output has passed refusal detection, or when an existing ready attachment is joined.
`ready:false` revokes readiness when that attachment ends or retries. A mirrored attachment uses
the existing RPC input path. Legacy unattached mirror input remains serialized with submits.
Clients talking to an older bridge use its first output, after capabilities are known, as the
compatibility signal. A screen frame alone does not establish readiness on a new bridge.

A client that joins an attachment whose stream ended after it was ready (the replacement attach has
not taken yet) first gets `{type:"output-recovering", pane_id}`, then the retained replay, and no
`input-ready`. The client treats that replay as the screen from before: it does not present it as
the pane's current screen (so it does not count as reading the agent's finish) or read the agent's
input row from it, until the next attach takes (`input-ready`) and new output arrives. The replay's
output credit is still acknowledged as usual. The wait belongs to that pane: another pane's output
is its own; a reconnect drops it, and so does a terminal that leaves the pane (herdr could not
restore it), as a rejoin is told again while the attachment still recovers. A replaced terminal of
the same pane keeps it until its new attach answers: `output-recovering` again (the replay that
follows it is still the screen from before), or a replay without it, which joined an attachment
that recovered meanwhile and is the current screen. Queued input still waits for `input-ready`.

`input_not_ready` reports a rejected PTY input. `input_failed` reports an RPC or local sidecar
write failure; the UI displays it outside the terminal stream. These are not acknowledgements
that the application consumed individual keystrokes. Failed input is never automatically retried.

## Who wrote into a pane: the input ledger

The PC that owns a pane's attach numbers every write into the pane, per pane, in one ledger
(`apps/host/terminal/input-ledger.ts`), at the moment the bytes reach the pane's owner, never when
the write was only allowed. Each sink tells the ledger itself through a hand-off
(`apps/host/herdr/channel.ts`):

- herdr-core's adapter, inside the pane's input turn, where hc's attach channel takes typed bytes
  (once the attach has opened), and around hc's `terminal.send` and `terminal.keys`, which hc may
  hold (behind a typed draft, until nobody types): while hc holds them, every read of the pane's
  output counts the write as still coming.
- legacy herdr's socket, once the request's last byte, its newline, is written, until herdr answers.
- a browser's own attach: where `CoreAttachSession` writes to hc's channel (a write queued while the
  attach opens counts when it is written; a reply or focus report the session keeps, and a write
  after it closed, count as nothing), the PTY host's stdin, Windows control, and a mirror's
  `pane.send_text`.

Writers are a connection's own typing and its terminal's replies, or the server's, named for its
source (composer, pending, card, http, agent) and the connection that asked, if any: a composer or
queued send, its skill pieces and its Claude draft clearing are that send's. Agent launch lines and
Claude Code's `/model` and `/effort` lines are recorded too. Server code writes through
`sendText`, `sendKeys`, `promptAgent` and `startAgent`, which take a writer;
`apps/host/conventions.test.ts` refuses a raw `paneSendText`, `paneSendKeys`, `agentPrompt` or
`agentStart`, and a sink (an hc channel write, `terminal.send`, `terminal.keys`, an attach write)
that tells no hand-off.

A server advertising `input-ledger` stamps each `pty-data` frame with one of two stamps. `through` is the
pane's write number at the PTY read the output came from.

- `writes: { through, foreign: true }`: a write by someone other than this connection was handed to the pane since
  the connection's previous frame. That's known. A server-side write counts as foreign even for the connection that
  asked for it, because the composer types text that connection never saw as keystrokes. A held write (a
  `terminal.send` hc may hold behind a typed draft, a herdr request until it answers) is recorded where it's handed
  and again when the request settles here, so output read either side of the hold sees it. That second mark is local
  settlement (a reply, a refusal, a timeout, a line that went), not the owner confirming the bytes went in.
- `writes: { through, foreign: true, unknown: true }`: the server can't tell. No other writer's write was recorded
  in the range, or the frame is a replay or a first paint (those draw the terminal's history, written before this
  server ran, under another pane id, or by writers the ledger can't see), or the server has no record of the pane.

No stamp says that only this connection wrote. A client treats both stamps as foreign and neither as proof that a write
of its own reached the pane: that guarantee belongs to the typing lease at the write gate (below). The rule
lives in one place, `InputLedger.stamp`. The bridge's own output (a question to the viewer's terminal) carries no
stamp and moves no watermark. A page keeps a stamp only for a pane it has attached, drops it on detach, ignores output
that arrives after the detach, and keeps the last stamp across a frame that carries none.

Through another PC, a forwarding PC passes the stamps on unchanged and adds its mark,
`input_ledger_hops`, to the features and snapshot frames when the PC behind it lists
`input-ledger`. The page (`HerdrSocket.inputLedger()`) expects one mark per forwarder on the
route its socket takes: none for a paired PC's row, which opens that PC's own session, one for a
machine reached through this PC. A forwarder from before the ledger passes the list on unmarked,
so the path reads as unsupported.

## Typing lease: holding other writers at the write gate

A connection that wants to draw its own keys before the pane echoes them holds the pane's typing lease. The PC that
owns the pane's attach grants it (`apps/host/terminal/typing-lease.ts`), one holder per pane, only to a connection that
may type into the pane through a ready attach it is a member of, and only while that PC is the one Ovis writing into
its runtime: it holds its herdr-core's lock (one Ovis per herdr-core, `apps/host/herdr-core/core-lock.ts`). On plain
herdr, where a second Ovis can serve the same runtime and write past this gate, the feature is not advertised and
prediction stays opt-in. A server advertising `typing-lease` takes these frames (`packages/protocol/typing-lease.ts`):

- client: `lease-request { pane_id, id? }` (also a renewal), `lease-ack { pane_id, seq }`, `lease-release { pane_id, seq }`,
  `lease-leave { pane_id, seq }` (a forwarding PC's, below)
- server: `lease-grant { pane_id, seq, ttl_ms, id? }`, `lease-revoke { pane_id, seq }`,
  `lease-end { pane_id, seq?, reason, id? }`, with `reason` one of `refused`, `timeout`, `expired`, `ended`

A grant is a classic lease with a TTL (`LEASE_TTL_MS`, 1.5 s). The client counts it from when it sent the
`lease-request` the grant answers and stops drawing guesses when it runs out; the holder renews by asking again while
it types. The PC counts it from when it granted, which is later, plus `LEASE_MARGIN_MS` (0.25 s), so the client's
permission always ends first. A lease nobody renews ends then (`expired`). A request's `id` comes back on its answer,
so the client times a grant only from the send it answers, never from a later renewal; a client without ids keeps one
request per pane outstanding. The client's clock is an elapsed one, its expiry is checked each time it would draw a
guess, and it drops the permission whenever that clock may not have run (the page suspended or hidden, a jump): the
margin covers a client clock running at least 6/7 as fast as the PC's, not a stopped one.

The page's side is `apps/web/src/lib/terminalInput/typingLease.ts`, used only where `typing-lease` and `input-ledger`
both reach the page (`HerdrSocket.typingLease()`); elsewhere prediction keeps its own sole-viewer gates. One owner per
connection (`SessionLeases`) reads its lease frames and routes each to the pane it names, with request ids unique across
the page's panes, terminals and connections, so a terminal never answers another pane's grant or revoke; a revoke is
acked, and a lease the page ends is given back, only once every terminal showing that pane drew a frame without its
guesses. The first key that could be guessed at a line editor's prompt asks for the lease, and a guess line starts only
with a key sent while it is held, at a prompt drawn after any key that went unguessed. Keys renew it once half its time
went, one request at a time; a request unanswered for a grant's life is given up. Giving the permission up in any way
(it ran out, a pause of a second, the page hidden, frozen or hidden away, a clock jump, the connection or its carrier
lost, a revoke) forgets the request still open, so its late answer grants nothing, and nothing is asked again until the
ack or release went. A grant answering nothing open goes back and takes any newer request with it, and no grant at or
below a seq the connection gave back is ever taken: the PC renews under the same seq. The carrier's loss is heard as the
route goes, before any resume is tried. A socket that closes ends its leases with it: an ack or release still waiting
for an erase is that connection's and never goes on the next one, whose server may number grants anew. Input the page sends a pane outside its typing (an input row's Enter, the composer) ends the line
too: the PC takes it as the holder's own, so the lease does not hold it back. A cell of the edited line not awaiting an
echo that changes (a write the PC never saw), wherever the cursor is, ends it like any guess the screen contradicts;
that is checked at each draw and before each key's edit, the blank an insert would claim included, so a key typed
before the frame that shows such a write never takes the changed cells for its own.

Stamps only end guesses, and which stamp ends them follows what it says. A known `foreign` stamp ends the guess line as
its frame arrives. An `unknown` stamp alone ends nothing while the lease holds: the server stamps `unknown` whenever no
other writer was recorded in the range, the holder's own echo included (`InputLedger.stamp`), and under the lease no
other Ovis writer's bytes go in before the guesses are erased, so the lease, not the stamp, is the proof. The other
cases `unknown` covers end the line through their own signals: a replay carries `replay: true` and ends it at receipt;
an attach that restarts sends `lease-end` (`ended`), then `input-ready` false, which end the line before its new paint;
every piece of a paint carries `paint: true` and, as a replay does, ends the line at receipt and draws no prompt a line
may start at, whatever stream it comes on; a reconnect is a new connection with no lease; and for a pane whose ledger record is missing or evicted, every
Ovis write is still held at the gate while the lease holds (and the fence covers a predecessor's grants). This amends the design's rule that any `foreign` or
`unknown` frame ends a line, which would end every line at its own first echo.

One residual remains in the paint mark. The attach batch's delivery deadline (`ATTACH_BATCH_MAX_MS`,
`apps/host/core/attach-batch.ts`) can end the first paint before hc's `PAINT_END`, so history delayed past it goes out
unmarked and reads as live output, and a bracketed-paste-on inside it can count as a live prompt. That affects only
what is drawn and doesn't bypass the first-key witness. Fixing it changes the pinned `AttachBatch`, so it is a gate for
turning prediction on by default and needs the owner's approval for that pin then.

The guarantee lives at the write gate, the ledger's hand-off. A sink gets its admission from the hand-off before its
bytes go (`enter` now, or `admit`, which waits), and only that admission records the write in the ledger. While a
lease is held, any other writer's hand-off (another connection's typing and its terminal's replies, composer, pending,
card, http, agent launch, model change, a mirror's relay) first sends the holder `lease-revoke`, and its bytes go only
after the holder acks (it erases its guesses first) or gives the lease back, or once the holder's permission has
surely run out: its last grant or renewal plus the TTL and the margin, at most 1.75 s. Then the PC ends the lease
itself (`timeout`) and the bytes go. Only the holder's own word or that bound lets another writer in: a lease the PC
ends otherwise (the holder left the pane, turned to observe mode or disconnected, its attach stopped taking input, its
relay carrier went) is told `ended` at once and never renewed, but other writers still wait for the holder's ack or
release, or the bound, as the browser may not have heard yet. That a `lease-end` was sent is never taken as proof the
client stopped. Input never waits longer and is never dropped. A renewal asked while a revoke waits, after the lease
ended, or while the pane is uncertain (below) is refused and moves nothing. A reconnect is a new connection with no
lease.

A sink decides its write at the gate, never before it: `admitted(pane, writer, decide, write)`
(`apps/host/terminal/input-ledger.ts`; `decided` in `apps/host/herdr/channel.ts` for a sink handed a HandOff) admits
the writer first (waiting out a lease), then `decide` runs every check the write rests on (a card's screen and choice,
an editor's text, a model command's prompt, box and approvals, the shell in front of an agent launch, a dialog over a
pasted text) and may refuse, writing nothing, then `write` hands the bytes. The admission is held until `write`
settled, so no lease is granted between a check and its bytes, nor between the keys of a card's answer or a message's
paste and Enter. Every sink that reads the pane before it writes runs on it: card answers and their moves between
questions, Codex's queue keys, agent launches (herdr-core's and herdr's, installs and sign-ins), model commands,
composer and pending messages, the HTTP text route, and the input lane's secrets and inserts.
`apps/host/conventions.test.ts` fails a check of those sinks asked outside an admission.

A server that just took its runtime's lock, at its start, holds every write and grant back for one bound (TTL plus
margin): a predecessor that served the same herdr-core may have left a grant this server never saw.

The wait happens in the turn the sink already runs in: the herdr-core adapter's per-pane turn, the input lane's
per-pane queue (typing that would go straight into the attach waits there as queued typing does), herdr's socket
before the request's first byte. A synchronous sink that is not admitted writes nothing and says so. The holder's own
typing never waits: it is admitted at once, and while a revoke of its lease is out its plain typing goes past the
queue when the turn at its head is another writer waiting at the gate for that very ack (input of its own already
queued keeps its place, and so does an earlier turn waiting on anything else, a composer send or a secret's screen
check). No lease is
granted while another connection's bytes are admitted and not yet handed, the holder's own included (held by hc or
herdr until they answer included), nor on a pane where a write's outcome is unknown (its request timed out here, or
the line to hc or herdr was lost after the bytes went, so they may still be typed) until a fresh attach of the pane
is ready; such input still flows. So once a lease is granted no other Ovis writer's byte reaches the pane before its
holder was told and its permission given up or run out.

A lease ends when its holder gives it back, leaves the pane, turns to observe mode or disconnects, when its relay
carrier goes away (a resumed session asks again, and gets a new grant once the old one's bound passed or the device
released it), when the pane's attach stops taking input (it restarts, another bridge holds it, a Windows fit opens) or
ends, and when it expires. A forwarding PC passes each of its browser's requests on under an id of its own and hands
an answer back only to the request that id names (or, with no id, the pane's oldest open one), in the epoch it was
asked in. When the browser's carrier goes, the epoch ends: answers to its earlier requests reach no one, and each grant
it held or was answered with since is retired at the PC behind (`lease-leave`: never renewed there, others still wait
for its bound). The forwarder never gives a grant back for the browser, which alone can say it stopped.
The served runtime's own registration passes every call's hand-off on (`forwarding`, `apps/host/herdr/wire.ts`).
`apps/host/conventions.test.ts` refuses a hand-off made outside the ledger (and the served runtime's re-asking
wrapper), a direct call of the ledger's recorders, and a gateless `UNNAMED` fallback outside the sinks it lists.

The guarantee covers the writes Ovis makes through this server's gate, in the one server that holds the runtime; it
does not cover every write started from an Ovis UI. Writers that reach hc another way stay the residual risk: herdr's
own window, `hc attach` and `hc send` from an agent or a script, an Ovis TUI whose presence this server has not heard
(below), and a machine bridge's writes through its machine-scoped hc connection to another machine's terminals (no
lock of that machine is held).

The Ovis TUI (`apps/tui`) types into its own hc channel, straight away, its terminal's automatic replies included:
this server never sees those writes, and never holds or delays them. Instead, when `ovis tui` names the server
(`OVIS_TUI_SERVER`), the TUI tells it which terminals it shows (`apps/tui/core/presence.ts`,
`packages/protocol/screen-presence.ts`): `POST /api/screen/presence` with the whole set, on every change (a tab shown,
a pane hidden), again every `PRESENCE_HEARTBEAT_MS` while it shows any, and empty at quit. Only this PC's own window
may report, and only for the core this server reaches over hc. While any TUI shows a pane
(`apps/host/terminal/screen-presence.ts`), this server grants and renews no typing lease there, and a lease held
there ends at once (`TypingLeases.show`: its holder is told `lease-end ended`, which erases a browser's guesses). A
report holds for `PRESENCE_TTL_MS`: a TUI that crashed lapses then, and a report older than its screen's last (a
lower `seq`) changes nothing. A server that takes the core (`fence`) grants nothing until one TTL has passed, by when
every TUI still showing a pane has reported to it. A report this server never hears (no server named, or no answer)
leaves that TUI an uncovered writer as above: a guess its write contradicts is drawn only and erased by the next
frame. The TUI's writes are not in the ledger; a pane it shows has no lease to stamp for.

Through another PC, a forwarding PC passes the lease frames on both ways unchanged and adds its mark,
`typing_lease_hops`, to the features and snapshot frames when the PC behind it lists `typing-lease` (the same hop rule
as `input-ledger`, `packages/protocol/hop-marks.ts`). A forwarder from before the lease leaves it unmarked, so the path
reads as unsupported. The lease covers Ovis's own writers only; the writers below are outside it.

Writers that talk to hc or herdr directly are not in the ledger: herdr's own window, `hc attach`,
`hc send` from an agent or a script, and the Ovis TUI (`apps/tui`), which writes to its own hc
channel, its terminal's automatic replies included (its presence keeps the lease shut instead, above). hc does not report another client's input, so
their writes reach a page's stamps as nothing. Nor does it report who is attached: its terminal record
(`packages/hc/hc-api.generated.ts` `Terminal`), an attach's answer (`AttachResult`) and an events subscription
(`SubscribeResult`) list no viewers, and `HolderInfo` is the core lock's holder, not a terminal's. So the PC cannot
withhold a typing lease while another hc client is attached. A guess such a write contradicts is erased by the frame
that shows the write (a cell the cursor passed shows something else); it is drawn only, and nothing is typed for it.

## Native input methods

Synthetic composition events exercise event handling, not a real Samsung, Gboard or iOS IME.
Validate rapid Hangul, final-consonant movement, Enter, Backspace, dictation, keyboard-app round
trips and pane changes on those keyboards before claiming universal IME compatibility.

Do not adopt an input workaround from an unrelated IME issue without matching its event sequence.
When bytes are corrupted downstream, check the spawned session's locale first; do not replace a
locale the user configured.

### Android emulator check

`scripts/android-ime-regression.ts` taps Gboard's on-screen keys through ADB and compares the raw
bytes an owned herdr workspace receives, with a plain textarea as the control. It refuses
physical-device serials and any emulator whose screen is not 1080×2400 at 420 dpi; the caller
owns the emulator's startup and shutdown. Boot such an emulator, choose Korean two-bulsik in Gboard and let its language model finish downloading (a plain textarea
that produces only compatibility jamo is a fixture failure, not an app defect), enable Chrome
command-line support, build the app, then run:

```sh
ANDROID_IME_SERIAL=emulator-5580 \
ANDROID_ADB=/path/to/android-sdk/platform-tools/adb \
UI_EVIDENCE_DIR=/path/to/evidence \
bun scripts/android-ime-regression.ts
```
