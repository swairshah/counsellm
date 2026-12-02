# counsellm

Drive several coding agents on one project from one place, in [Rex](https://www.superlogical.com/rex) or Ghostty.

Each agent (Claude Code, Codex, Antigravity, Pi) runs its own ongoing session in the project folder, through the
harness already installed and signed in on this machine (over ACP; no API keys). Their output sits side by side, one
pane each, with a single input box across the bottom:

```
┌ Claude Code ─────┐┌ Codex ───────────┐┌ Antigravity ─────┐
│ …                ││ …                ││ …                │
└──────────────────┘└──────────────────┘└──────────────────┘
 ● /claude ready   ● /codex working   ● /agy ready
 › /codex /agy fix the failing test
```

## Use

```sh
npm install
cp counsellm.example.toml ~/.config/counsellm/config.toml   # pick the agents (or ./counsellm.toml per project)
bin/counsellm.mjs models                  # model ids each harness offers
cd ~/work/my-app && counsellm             # agents work in the folder you start it in (or --cwd DIR)
```

It lays itself out in the terminal you run it from (`--terminal rex|ghostty` to choose):

- **Rex**: a session named after the project folder (`--here`: a new tab in the current session).
- **Ghostty** (macOS): a new tab with splits, through Ghostty's AppleScript. The first run asks macOS to let
  counsellm control Ghostty.

In the input box:

| Type | Does |
|---|---|
| `fix the tests` or `/all fix the tests` | send to every agent |
| `/codex fix the tests` | send to Codex only (`/claude`, `/agy`, `/pi`, or the `command` set in the config) |
| `/codex /agy fix the tests` | send to both |
| `/stop [/agent…]` | stop running turns and drop queued messages (all agents by default) |
| `/new [/agent…]` | start new sessions (clears their panes) |
| `/model /codex gpt-6.2-sol` | switch an agent's model |
| `/help` | list the commands |
| `/exit` (or `/quit`) | close every pane and stop the agents |

Tab completes commands, ↑/↓ recall earlier messages, Ctrl-J adds a line, Ctrl-C stops every agent.
A message sent to a busy agent waits its turn. Agents' permission requests are approved automatically.
Each output pane reports its agent's state to Rex (OSC 7501), so Rex shows a spinner while it works.

## Pieces

- `src/hub.ts`: background process per config. Runs one harness per agent over ACP with one ongoing session each
  (resumed on restart when the harness supports it), and saves the transcripts in `~/.counsellm/state`. Panes start it
  on demand; it exits 30 s after the last pane closes.
- `src/output.ts`, `src/input.ts`: the output panes and the input box, talking to the hub over `~/.counsellm/run/NAME.sock`.
- `src/acp.ts`, `src/harnesses.ts`: the ACP client and how each harness's adapter is started.
- `src/launch.ts`, `src/ghostty.ts`: the Rex and Ghostty layouts.

Logs: `~/.counsellm/logs/NAME.log`.
