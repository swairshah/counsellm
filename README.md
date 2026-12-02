# paralrex

Chorus-style multi-model chat in [Rex](https://www.superlogical.com/rex). Up to three models sit side by side in one
Rex tab. Every message goes to all of them, and the pane you type in decides the history they all get.

Models run through coding-agent harnesses that are already installed and signed in on this machine (Claude Code,
Codex, Pi, Antigravity), over the Agent Client Protocol. No API keys.

## Use

```sh
npm install
cp paralrex.example.toml ~/.config/paralrex/config.toml   # or ./paralrex.toml
bin/paralrex.mjs models            # model ids each harness offers
bin/paralrex.mjs                   # opens a Rex session named after the config
bin/paralrex.mjs --here            # or a new tab in the current Rex session
```

In a pane: Enter sends to every model, Ctrl-J or Alt-Enter adds a line, Esc stops the replies, PgUp/PgDn scroll,
`/new` starts a new conversation, `/help` lists keys. Each pane reports its model's state to Rex (OSC 7501), so the
tab shows a spinner while models answer.

## How history works

The conversation is a tree, as in Chorus. Each user message gets one reply per model, and each pane follows one path:
its own model's replies. Sending from a pane continues that pane's path, so every model sees that pane's history, and
the other panes switch to it (earlier replies from another model are marked "the reply this tab continued from").

A model that already has that exact history open in a session only gets the new message. Otherwise it starts a fresh
session with the conversation so far in the first prompt.

## Pieces

- `src/hub.ts`: background process per config. Owns the conversation (saved in `~/.paralrex/conversations`) and one
  harness process per model. Panes start it on demand; it exits 30 s after the last pane closes.
- `src/pane.ts`: the terminal UI in each Rex pane, talking to the hub over `~/.paralrex/run/NAME.sock`.
- `src/acp.ts`, `src/harnesses.ts`: the ACP client and harness launch scripts (shared design with Chorus).
- `src/launch.ts`: creates the Rex session and splits.

Logs: `~/.paralrex/logs/NAME.log`.
