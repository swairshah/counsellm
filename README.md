# paralrex

Chorus-style multi-model chat in [Rex](https://www.superlogical.com/rex). Up to three models sit side by side in one
Rex tab. Every message goes to all of them, and the pane you type in decides the history they all get.

Models are called through [pi](https://github.com/earendil-works/pi)'s SDK, so any model pi can use works, with pi's
logins (`~/.pi/agent/auth.json`) and custom models (`~/.pi/agent/models.json`). No extra API keys.

## Use

```sh
npm install
cp paralrex.example.toml ~/.config/paralrex/config.toml   # or ./paralrex.toml
bin/paralrex.mjs models [filter]   # models pi can use, as provider/model-id
bin/paralrex.mjs                   # opens a Rex session named after the config
bin/paralrex.mjs --here            # or a new tab in the current Rex session
```

In a pane: Enter sends to every model, Ctrl-J or Alt-Enter adds a line, Esc stops the replies, PgUp/PgDn scroll,
`/new` starts a new conversation, `/help` lists keys. Each pane reports its model's state to Rex (OSC 7501), so the
tab shows a spinner while models answer.

## How history works

Like Chorus. The conversation is a tree: each user message gets one reply per model, and each pane follows one path
(its own model's replies). Sending from a pane continues that pane's path; the other panes switch to it, with earlier
replies from another model marked "the reply this tab continued from".

Every turn is stateless. Each model gets a fresh in-memory pi session seeded with that path: user messages, and each
chosen reply as an ordinary assistant turn (with its tool calls and results), whichever model wrote it. No model is
told that another model wrote part of its history.

Plain chat by default. Set `tools = ["read", "bash", "edit", "write"]` and `cwd` to let the models use pi's tools.

## Pieces

- `src/hub.ts`: background process per config. Owns the conversation (saved in `~/.paralrex/conversations`) and runs
  the turns. Panes start it on demand; it exits 30 s after the last pane closes.
- `src/pane.ts`: the terminal UI in each Rex pane, talking to the hub over `~/.paralrex/run/NAME.sock`.
- `src/models.ts`: model lookup and one turn through pi's SDK.
- `src/launch.ts`: creates the Rex session and splits.

Logs: `~/.paralrex/logs/NAME.log`.
