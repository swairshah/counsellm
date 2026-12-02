# counsellm

**Ask Claude Code, Codex and Antigravity the same question, on the same code, at the same time.**

counsellm opens your coding agents side by side in your terminal, all working on the project you're in, with one
input box at the bottom. Send a message to all of them, or to just one, and watch how each one goes about it.

![counsellm running Claude Code, Codex and Antigravity side by side](docs/screenshot.png)

- **Your agents, your logins.** It runs the agents you already have installed and signed in: Claude Code, Codex,
  Antigravity and Pi. No API keys, no extra accounts.
- **Each agent keeps its own session.** They don't see each other's answers. Each one reads, edits and runs commands
  in your project the way it normally would.
- **One place to type.** `/all` (or just Enter) sends to everyone; `/codex`, `/claude`, `/agy`, `/pi` send to one.
- **Works in [Rex](https://www.superlogical.com/rex) and [Ghostty](https://ghostty.org)** (macOS).

## Install

You need Node.js 22.18 or newer, and at least one of these, installed and signed in:

| Agent | Install | Sign in |
|---|---|---|
| Claude Code | [claude.com/claude-code](https://claude.com/claude-code) | run `claude` once |
| Codex | [developers.openai.com/codex](https://developers.openai.com/codex) | `codex login` |
| Antigravity | the `agy` CLI, version 1.5 or newer | run `agy` once |
| Pi | [pi](https://github.com/earendil-works/pi) | run `pi`, then `/login` |

Then:

```sh
git clone https://github.com/swairshah/counsellm
cd counsellm
npm install
npm link            # puts `counsellm` on your PATH
```

## Use

Pick your agents once:

```sh
mkdir -p ~/.config/counsellm
cp counsellm.example.toml ~/.config/counsellm/config.toml
```

```toml
thinking = "medium"

[[agent]]
harness = "claude-code"
model = "opus"

[[agent]]
harness = "codex"
model = "gpt-6.2-sol"

[[agent]]
harness = "antigravity"
```

Then start it in any project:

```sh
cd ~/code/my-app
counsellm
```

It opens a Rex session or a Ghostty tab (whichever terminal you're in) with one pane per agent and the input box
below. The agents work in the folder you started it in.

### The input box

| Type | What happens |
|---|---|
| `why is the login test flaky?` | sent to every agent |
| `/all why is the login test flaky?` | same |
| `/codex fix it` | sent to Codex only |
| `/claude /agy review the fix` | sent to Claude Code and Antigravity |
| `/codex! use sqlite instead` | interrupt Codex, then send this |
| `/stop` | stop what every agent is doing (`/stop /codex` for just one) |
| `/new` | start fresh sessions (`/new /claude` for just one) |
| `/model /codex gpt-6.2-sol` | switch an agent's model |
| `/exit` | close everything |

Type `/` to see every command; **Tab** or **Enter** picks one, **↑ / ↓** move through the list, **Esc** closes it.
It completes agents after `/stop`, `/new` and `/model`, and an agent's models after `/model /codex`.

**↑ / ↓** bring back earlier messages, **Ctrl-J** adds a new line, **Ctrl-C** stops every
agent.

**Busy agents get steered, not interrupted.** A message sent to an agent that's still working is slipped into what
it's doing, so it can change course without starting over (Claude Code, Codex and Antigravity; Pi queues it for
when it's done). Add `!` to interrupt instead: `/codex! …`, or `/all! …` for everyone.

In an agent's pane, **PgUp / PgDn** and the arrow keys scroll, and **End** jumps back to the latest output.

## Good to know

- **The agents can change your files.** They run in your project folder, and counsellm approves their permission
  requests automatically. Use git, or point it at a copy.
- **Agents pick up where they left off.** Close counsellm and start it again in the same folder, and each pane shows
  its earlier conversation, and the agents remember it too.
- **Your agent setup applies.** Each agent loads its own configuration as usual: your `CLAUDE.md`, `AGENTS.md`, skills
  and so on.
- **See what models an agent offers** with `counsellm models` (or `counsellm models codex`).

## Configuration

`counsellm` reads `./counsellm.toml` if the project has one, otherwise `~/.config/counsellm/config.toml`, or the file
you pass with `--config`.

```toml
thinking = "medium"        # off, minimal, low, medium, high, xhigh or max; each agent uses its closest level
# cwd = "~/code/my-app"    # always work in this folder instead of the one you start in
# name = "my-app"          # the session or tab name (defaults to the folder's name)

[[agent]]
harness = "claude-code"    # claude-code, codex, antigravity or pi
model = "opus"             # optional; the agent's default otherwise
# label = "Claude"         # pane title
# command = "cc"           # use /cc instead of /claude
# thinking = "high"        # this agent only
```

Up to four agents. Command-line options:

```
counsellm [--config FILE] [--cwd DIR] [--terminal rex|ghostty] [--here]
counsellm models [claude-code|codex|antigravity|pi ...]
```

`--here` (in Rex) opens counsellm as a new tab in your current session instead of a new session.

## How it works

Each agent runs through its [Agent Client Protocol](https://agentclientprotocol.com) adapter, the same way editors like
Zed talk to it, using the CLI and login already on your machine. A small background process keeps the agents'
sessions, and the panes and input box talk to it over a local socket. Transcripts and logs live in `~/.counsellm`.

## License

MIT
