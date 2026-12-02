// The input box: one text box under the agents' panes. Plain text and /all go to every agent; /codex, /claude, /agy,
// /pi (or whatever commands the config names) go to just that one, and several can be combined: /codex /agy fix it.

import { execFile } from "node:child_process";
import type { Socket } from "node:net";
import { promisify } from "node:util";
import type { Config } from "./config.ts";
import { ghosttyCloseOwnTab, ghosttyResizeBelow } from "./ghostty.ts";
import { ensureHub } from "./launch.ts";
import { type AgentInfo, type AgentStatus, type ClientMessage, type HubMessage, onLines, write } from "./protocol.ts";
import { agentColor, enterScreen, fit, frame, type Key, KeyReader, stringWidth, style } from "./tui.ts";

const BUILTIN_COMMANDS = [
	{ name: "all", usage: "/all <message>", help: "send to every agent (same as no command)" },
	{ name: "stop", usage: "/stop [/agent…]", help: "interrupt: stop running turns and drop queued messages" },
	{ name: "new", usage: "/new [/agent…]", help: "start new sessions (clears their panes)" },
	{ name: "model", usage: "/model /agent <model>", help: "switch an agent's model" },
	{ name: "help", usage: "/help", help: "show the commands" },
	{ name: "exit", usage: "/exit", help: "close every pane and stop the agents (also /quit)" },
];

type Layout = { split?: { direction: string; ratio: number; before: Layout; after: Layout }; block_id?: string };

/** The vertical split whose lower side is `block`, in `rex session inspect --json` output. */
function findSplitAbove(session: { windows?: { layers?: { layout?: Layout }[] }[] }, block: string): { ratio: number } | undefined {
	const visit = (node: Layout | undefined): { ratio: number } | undefined => {
		const split = node?.split;
		if (!split) return undefined;
		if (split.direction === "vertical" && split.after.block_id === block) return { ratio: split.ratio };
		return visit(split.before) ?? visit(split.after);
	};
	for (const window of session.windows ?? []) for (const layer of window.layers ?? []) {
		const found = visit(layer.layout);
		if (found) return found;
	}
	return undefined;
}

/** How tall the input box tries to be: the agents' status, up to two lines of input, and a hint. */
const BOX_ROWS = 4;

type Parsed =
	| { kind: "send"; targets: number[]; text: string; interrupt: boolean }
	| { kind: "stop" | "new"; targets: number[] }
	| { kind: "model"; agent: number; model: string }
	| { kind: "help" | "exit" }
	| { kind: "error"; message: string };

export class InputBox {
	readonly #config: Config;
	#socket: Socket | undefined;
	#agents: AgentInfo[] = [];
	#statuses: AgentStatus[] = [];
	#connected = false;
	#notice: { level: "info" | "error"; text: string } | undefined;
	#input = "";
	#cursor = 0;
	readonly #history: string[] = [];
	#historyAt = 0;
	#ctrlC = false;
	readonly #keys = new KeyReader();
	/** The pane above this one in Rex, so the box can keep itself a few rows tall. */
	readonly #above: string | undefined;
	#sizedFor = -1;
	#ghosttyResizes = 0;
	#ghosttyLast: { rows: number; pixels: number } | undefined;
	/** A guess at Ghostty's row height in pixels, corrected after the first resize. */
	#pixelsPerRow = 20;
	#exiting = false;

	constructor(config: Config, above?: string) {
		this.#config = config;
		this.#above = above;
		this.#agents = config.agents.map(({ index, label, command, harness }) => ({ index, label, command, harness }));
	}

	async start(): Promise<void> {
		enterScreen();
		process.stdin.on("data", (data: string) => {
			for (const key of this.#keys.feed(data)) this.#onKey(key);
			this.#render();
		});
		process.stdout.on("resize", () => {
			this.#render();
			void this.#keepHeight();
		});
		this.#render();
		void this.#keepHeight();
		await this.#connect();
	}

	/**
	 * Keep the box about BOX_ROWS rows tall. Rex sizes splits by ratio, so with a large font the box can end up one or
	 * two rows high; when that happens, move the border between it and the panes above.
	 */
	async #keepHeight(): Promise<void> {
		const rows = process.stdout.rows || 0;
		if (rows === 0 || (rows >= BOX_ROWS && rows <= BOX_ROWS + 1) || rows === this.#sizedFor) return;
		this.#sizedFor = rows;
		if (process.env.TERM_PROGRAM?.toLowerCase() === "ghostty" && !process.env.REX_BLOCK) {
			// Learn the row height from the last resize, then move the border by the rows still off.
			const last = this.#ghosttyLast;
			if (last && last.rows !== rows) this.#pixelsPerRow = Math.min(80, Math.max(8, Math.abs(last.pixels / (last.rows - rows))));
			if (++this.#ghosttyResizes > 5) return;
			const pixels = (rows - BOX_ROWS) * this.#pixelsPerRow;
			if (await ghosttyResizeBelow(pixels)) this.#ghosttyLast = { rows, pixels };
			return;
		}
		const self = process.env.REX_BLOCK;
		if (!self || !this.#above) return;
		const run = promisify(execFile);
		try {
			// The split whose lower side is this box, and its current ratio.
			const { stdout } = await run("rex", ["session", "inspect", "--json"]);
			const split = findSplitAbove(JSON.parse(stdout), self);
			if (!split) return;
			// Scale the box's share so its rows come out at BOX_ROWS (pane chrome makes this approximate; the next
			// resize event corrects it).
			const share = Math.min(0.5, Math.max(0.02, ((1 - split.ratio) * BOX_ROWS) / rows));
			const args = JSON.stringify({ direction: "vertical", before_block_id: this.#above, after_block_id: self, ratio: 1 - share });
			await run("rex", ["api", "call", "-s", self, "session.resize_pane", args]);
		} catch {}
	}

	async #exit(): Promise<void> {
		this.#exiting = true;
		this.#send({ type: "shutdown" });
		const run = promisify(execFile);
		const self = process.env.REX_BLOCK;
		try {
			if (!self && process.env.TERM_PROGRAM?.toLowerCase() === "ghostty") {
				// give the hub a moment to tell the other panes, then close the whole tab
				await new Promise((resolve) => setTimeout(resolve, 300));
				await ghosttyCloseOwnTab();
			} else if (self) {
				// Close the tab holding the agents' panes and this box. With --here, the session's other tabs stay; when
				// this is its only tab, end the session (closing the tab alone would leave it empty).
				const { stdout } = await run("rex", ["session", "inspect", "--json"]);
				const session = JSON.parse(stdout) as { session_id: string; windows?: { window_id: string; layers?: { layout?: Layout }[] }[] };
				const windows = session.windows ?? [];
				const mine = windows.find((window) => JSON.stringify(window.layers ?? []).includes(self));
				if (windows.length <= 1 || !mine) await run("rex", ["kill", session.session_id]);
				else await run("rex", ["window", "close", mine.window_id]);
			}
		} catch {}
		process.exit(0);
	}

	async #connect(): Promise<void> {
		try {
			this.#socket = await ensureHub(this.#config, 0);
		} catch (error) {
			this.#notice = { level: "error", text: `Could not reach the counsellm hub: ${(error as Error).message}` };
			this.#render();
			return;
		}
		const socket = this.#socket;
		this.#connected = true;
		onLines(socket, (message) => this.#onHubMessage(message as HubMessage));
		socket.on("close", () => {
			this.#connected = false;
			this.#notice = { level: "error", text: "Lost the hub. Reconnecting…" };
			this.#render();
			setTimeout(() => void this.#connect(), 1000);
		});
		write(socket, { type: "hello", role: "input" });
	}

	#onHubMessage(message: HubMessage): void {
		if (message.type === "init") process.stdout.write("\x1b]2;counsellm\x07");
		if (message.type === "init") {
			this.#agents = message.agents;
			this.#statuses = message.statuses;
			if (this.#notice?.text.startsWith("Lost the hub")) this.#notice = undefined;
		} else if (message.type === "statuses") this.#statuses = message.statuses;
		else if (message.type === "notice") this.#notice = { level: message.level, text: message.text };
		else if (message.type === "exit" && !this.#exiting) process.exit(0);
		this.#render();
	}

	#send(message: ClientMessage): boolean {
		if (!this.#socket || !this.#connected) {
			this.#notice = { level: "error", text: "Not connected to the hub yet." };
			return false;
		}
		write(this.#socket, message);
		return true;
	}

	#agentByCommand(word: string): AgentInfo | undefined {
		const name = word.replace(/^\//, "").toLowerCase();
		return this.#agents.find((agent) => agent.command === name);
	}

	/** Leading `/agent` words pick the targets; the rest is the message. */
	#parse(raw: string): Parsed {
		const text = raw.trim();
		const all = this.#agents.map((agent) => agent.index);
		if (!text.startsWith("/")) return { kind: "send", targets: all, text, interrupt: false };
		const words = text.split(/\s+/);
		const first = words[0]!.slice(1).toLowerCase();
		// `/codex!` (or `/all!`) interrupts instead of steering
		const leadingTargets = (start: number): { targets: number[]; rest: number; interrupt: boolean } => {
			const targets: number[] = [];
			let interrupt = false;
			let i = start;
			for (; i < words.length; i++) {
				const word = words[i]!.toLowerCase();
				const bang = word.endsWith("!") && word.length > 2;
				const name = bang ? word.slice(0, -1) : word;
				if (name === "/all") targets.push(...all);
				else {
					const agent = name.startsWith("/") ? this.#agentByCommand(name) : undefined;
					if (!agent) break;
					targets.push(agent.index);
				}
				interrupt ||= bang;
			}
			return { targets: [...new Set(targets)], rest: i, interrupt };
		};
		const restText = (from: number) => text.replace(new RegExp(`^(?:\\S+\\s*){${from}}`), "").trim();

		switch (first) {
			case "help":
				return { kind: "help" };
			case "quit":
			case "exit":
				return { kind: "exit" };
			case "stop":
			case "new": {
				const { targets } = leadingTargets(1);
				return { kind: first, targets: targets.length ? targets : all };
			}
			case "model": {
				const agent = words[1] ? this.#agentByCommand(words[1]) : undefined;
				const model = words.slice(2).join(" ");
				if (!agent || !model) return { kind: "error", message: `Usage: /model /agent <model>, e.g. /model /${this.#agents[0]?.command ?? "codex"} ${"opus"}` };
				return { kind: "model", agent: agent.index, model };
			}
		}
		const { targets, rest, interrupt } = leadingTargets(0);
		if (targets.length === 0) return { kind: "error", message: `Unknown command ${words[0]}. Try /help.` };
		const message = restText(rest);
		if (!message) return { kind: "error", message: "Type a message after the command." };
		return { kind: "send", targets, text: message, interrupt };
	}

	#submit(): void {
		const raw = this.#input;
		if (!raw.trim()) return;
		const parsed = this.#parse(raw);
		switch (parsed.kind) {
			case "error":
				this.#notice = { level: "error", text: parsed.message };
				return;
			case "help":
				this.#notice = {
					level: "info",
					text: [
						`${this.#agents.map((a) => `/${a.command}`).join(" ")} <msg> send to one (combine them: /${this.#agents[0]?.command} /${this.#agents[1]?.command ?? this.#agents[0]?.command} <msg>)`,
						"a busy agent is steered by default; /agent! <msg> (or /all!) interrupts it instead",
						...BUILTIN_COMMANDS.map((c) => `${c.usage}  ${c.help}`),
					].join("  ·  "),
				};
				break;
			case "exit":
				void this.#exit();
				return;
			case "send":
				if (!this.#send({ type: "send", targets: parsed.targets, text: parsed.text, interrupt: parsed.interrupt })) return;
				this.#notice = undefined;
				break;
			case "stop":
			case "new":
				if (!this.#send({ type: parsed.kind, targets: parsed.targets })) return;
				break;
			case "model":
				if (!this.#send({ type: "model", agent: parsed.agent, model: parsed.model })) return;
				break;
		}
		if (this.#history.at(-1) !== raw) this.#history.push(raw);
		this.#historyAt = this.#history.length;
		this.#input = "";
		this.#cursor = 0;
	}

	/** Complete a /command at the cursor. */
	#complete(): void {
		const before = this.#input.slice(0, this.#cursor);
		const match = /(^|\s)(\/[a-z0-9_-]*)$/i.exec(before);
		if (!match) return;
		const partial = match[2]!.slice(1).toLowerCase();
		const names = [...this.#agents.map((a) => a.command), ...BUILTIN_COMMANDS.map((c) => c.name)];
		const options = names.filter((name) => name.startsWith(partial));
		if (options.length === 0) return;
		let common = options[0]!;
		for (const option of options) while (!option.startsWith(common)) common = common.slice(0, -1);
		const completion = options.length === 1 ? `${options[0]} ` : common;
		const start = this.#cursor - partial.length;
		this.#input = this.#input.slice(0, start) + completion + this.#input.slice(this.#cursor);
		this.#cursor = start + completion.length;
		if (options.length > 1) this.#notice = { level: "info", text: options.map((o) => `/${o}`).join("  ") };
	}

	#onKey(key: Key): void {
		if (key.name !== "ctrl-c") this.#ctrlC = false;
		const input = this.#input;
		switch (key.name) {
			case "char":
			case "paste": {
				const text = key.name === "paste" ? key.text.replace(/\r\n?/g, "\n") : key.text;
				this.#input = input.slice(0, this.#cursor) + text + input.slice(this.#cursor);
				this.#cursor += text.length;
				return;
			}
			case "newline":
				this.#input = `${input.slice(0, this.#cursor)}\n${input.slice(this.#cursor)}`;
				this.#cursor++;
				return;
			case "enter":
				this.#submit();
				return;
			case "tab":
				this.#complete();
				return;
			case "backspace":
				if (this.#cursor === 0) return;
				this.#input = input.slice(0, this.#cursor - 1) + input.slice(this.#cursor);
				this.#cursor--;
				return;
			case "delete":
				this.#input = input.slice(0, this.#cursor) + input.slice(this.#cursor + 1);
				return;
			case "left":
				this.#cursor = Math.max(0, this.#cursor - 1);
				return;
			case "right":
				this.#cursor = Math.min(input.length, this.#cursor + 1);
				return;
			case "word-left": {
				const before = input.slice(0, this.#cursor).replace(/\s+$/, "");
				const at = before.search(/\S+$/);
				this.#cursor = at < 0 ? 0 : at;
				return;
			}
			case "word-right": {
				const match = /^\s*\S+/.exec(input.slice(this.#cursor));
				this.#cursor = match ? this.#cursor + match[0].length : input.length;
				return;
			}
			case "home":
				this.#cursor = input.lastIndexOf("\n", this.#cursor - 1) + 1;
				return;
			case "end": {
				const end = input.indexOf("\n", this.#cursor);
				this.#cursor = end < 0 ? input.length : end;
				return;
			}
			case "up":
			case "down": {
				// recall earlier messages, unless moving within a multi-line message
				if (input.includes("\n")) {
					const lineStart = input.lastIndexOf("\n", this.#cursor - 1) + 1;
					const column = this.#cursor - lineStart;
					if (key.name === "up" && lineStart > 0) {
						const prevStart = input.lastIndexOf("\n", lineStart - 2) + 1;
						this.#cursor = Math.min(prevStart + column, lineStart - 1);
						return;
					}
					const lineEnd = input.indexOf("\n", this.#cursor);
					if (key.name === "down" && lineEnd >= 0) {
						const nextEnd = input.indexOf("\n", lineEnd + 1);
						this.#cursor = Math.min(lineEnd + 1 + column, nextEnd < 0 ? input.length : nextEnd);
						return;
					}
				}
				const at = key.name === "up" ? this.#historyAt - 1 : this.#historyAt + 1;
				if (at < 0 || at > this.#history.length) return;
				this.#historyAt = at;
				this.#input = this.#history[at] ?? "";
				this.#cursor = this.#input.length;
				return;
			}
			case "ctrl-u":
				this.#input = input.slice(this.#cursor);
				this.#cursor = 0;
				return;
			case "ctrl-k":
				this.#input = input.slice(0, this.#cursor);
				return;
			case "ctrl-w": {
				const before = input.slice(0, this.#cursor).replace(/\S+\s*$/, "");
				this.#input = before + input.slice(this.#cursor);
				this.#cursor = before.length;
				return;
			}
			case "escape":
				this.#notice = undefined;
				return;
			case "ctrl-c":
				if (input) {
					this.#input = "";
					this.#cursor = 0;
				} else if (this.#statuses.some((s) => s.busy || s.queued)) {
					this.#send({ type: "stop", targets: this.#agents.map((a) => a.index) });
					this.#notice = { level: "info", text: "Stopping every agent." };
				} else if (this.#ctrlC) void this.#exit();
				else {
					this.#ctrlC = true;
					this.#notice = { level: "info", text: "Press Ctrl-C again to close every pane (same as /exit)." };
				}
				return;
			case "ctrl-d":
				if (!input) void this.#exit();
				return;
		}
	}

	#inputLines(width: number): { lines: string[]; cursorRow: number; cursorCol: number } {
		const prompt = "› ";
		const avail = width - 3;
		const lines: string[] = [];
		let cursorRow = 0;
		let cursorCol = 2;
		let offset = 0;
		this.#input.split("\n").forEach((line, lineIndex) => {
			const chunks: string[] = [];
			let chunk = "";
			for (const ch of line) {
				if (stringWidth(chunk + ch) > avail) {
					chunks.push(chunk);
					chunk = "";
				}
				chunk += ch;
			}
			chunks.push(chunk);
			let start = offset;
			chunks.forEach((text, i) => {
				const lead = lineIndex === 0 && i === 0 ? prompt : "  ";
				const end = start + text.length;
				if (this.#cursor >= start && (this.#cursor < end || (i === chunks.length - 1 && this.#cursor === end))) {
					cursorRow = lines.length;
					cursorCol = 2 + stringWidth(text.slice(0, this.#cursor - start));
				}
				// show the target commands in the agent's color
				lines.push(`${lead}${text.replace(/(^|\s)(\/[a-z0-9_-]+!?)/gi, (whole, space: string, word: string) => {
					const name = word.replace(/!$/, "");
					const agent = this.#agentByCommand(name);
					const color = agent ? agentColor(agent.harness) : name.toLowerCase() === "/all" ? style.bold : "";
					return color ? `${space}${color}${word}${style.reset}` : whole;
				})}`);
				start = end;
			});
			offset += line.length + 1;
		});
		return { lines, cursorRow, cursorCol };
	}

	#render(): void {
		const width = Math.max(20, process.stdout.columns || 80);
		const height = Math.max(3, process.stdout.rows || 6);

		const agents = this.#agents
			.map((agent) => {
				const status = this.#statuses[agent.index];
				const color = agentColor(agent.harness);
				const state = !this.#connected
					? ""
					: status?.state === "error"
						? `${style.red}error${style.reset}`
						: status?.busy
							? `working${status.queued ? ` +${status.queued}` : ""}`
							: status?.state === "starting"
								? "starting"
								: "ready";
				return `${color}●${style.reset} ${color}/${agent.command}${style.reset} ${style.gray}${state}${style.reset}`;
			})
			.join("   ");
		const statusLine = this.#connected ? agents : `${style.gray}connecting to the hub…${style.reset}`;

		const input = this.#inputLines(width);
		const notice = this.#notice
			? `${this.#notice.level === "error" ? style.red : style.gray}${this.#notice.text}${style.reset}`
			: `${style.gray}Enter sends to all · /${this.#agents.map((a) => a.command).join(" /")} for one · Tab completes · /help${style.reset}`;

		// Never draw more rows than the pane has (anything extra would scroll the status line away). The input comes
		// first, then the status line, then the hint.
		const showStatus = height >= 2;
		const showNotice = height >= 3 || (height === 2 && this.#notice !== undefined);
		const statusShown = showStatus && !(height === 2 && showNotice);
		const inputRows = Math.max(1, Math.min(input.lines.length, height - (statusShown ? 1 : 0) - (showNotice ? 1 : 0)));
		const top = Math.max(0, Math.min(input.cursorRow - inputRows + 1, input.lines.length - inputRows));
		const rows: string[] = [];
		if (statusShown) rows.push(fit(statusLine, width));
		const inputStart = rows.length;
		for (let row = 0; row < inputRows; row++) rows.push(input.lines[top + row] ?? "");
		while (showNotice && rows.length < height - 1) rows.push("");
		if (showNotice) rows.push(fit(notice, width));

		process.stdout.write(frame(rows, { row: inputStart + 1 + input.cursorRow - top, col: input.cursorCol + 1 }));
	}
}
