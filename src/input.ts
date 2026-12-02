// The input box: one text box under the agents' panes. Plain text and /all go to every agent; /codex, /claude, /agy,
// /pi (or whatever commands the config names) go to just that one, and several can be combined: /codex /agy fix it.

import type { Socket } from "node:net";
import type { Config } from "./config.ts";
import { ensureHub } from "./launch.ts";
import { type AgentInfo, type AgentStatus, type ClientMessage, type HubMessage, onLines, write } from "./protocol.ts";
import { AGENT_COLORS, CSI, enterScreen, fit, type Key, KeyReader, stringWidth, style } from "./tui.ts";

const BUILTIN_COMMANDS = [
	{ name: "all", usage: "/all <message>", help: "send to every agent (same as no command)" },
	{ name: "stop", usage: "/stop [/agent…]", help: "stop running turns and drop queued messages" },
	{ name: "new", usage: "/new [/agent…]", help: "start new sessions (clears their panes)" },
	{ name: "model", usage: "/model /agent <model>", help: "switch an agent's model" },
	{ name: "help", usage: "/help", help: "show the commands" },
	{ name: "quit", usage: "/quit", help: "close paralrex (the Rex session)" },
];

type Parsed =
	| { kind: "send"; targets: number[]; text: string }
	| { kind: "stop" | "new"; targets: number[] }
	| { kind: "model"; agent: number; model: string }
	| { kind: "help" | "quit" }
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

	constructor(config: Config) {
		this.#config = config;
		this.#agents = config.agents.map(({ index, label, command, harness }) => ({ index, label, command, harness }));
	}

	async start(): Promise<void> {
		enterScreen();
		process.stdin.on("data", (data: string) => {
			for (const key of this.#keys.feed(data)) this.#onKey(key);
			this.#render();
		});
		process.stdout.on("resize", () => this.#render());
		this.#render();
		await this.#connect();
	}

	async #connect(): Promise<void> {
		try {
			this.#socket = await ensureHub(this.#config, 0);
		} catch (error) {
			this.#notice = { level: "error", text: `Could not reach the paralrex hub: ${(error as Error).message}` };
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
		if (message.type === "init") {
			this.#agents = message.agents;
			this.#statuses = message.statuses;
			if (this.#notice?.text.startsWith("Lost the hub")) this.#notice = undefined;
		} else if (message.type === "statuses") this.#statuses = message.statuses;
		else if (message.type === "notice") this.#notice = { level: message.level, text: message.text };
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
		if (!text.startsWith("/")) return { kind: "send", targets: all, text };
		const words = text.split(/\s+/);
		const first = words[0]!.slice(1).toLowerCase();
		const leadingTargets = (start: number): { targets: number[]; rest: number } => {
			const targets: number[] = [];
			let i = start;
			for (; i < words.length; i++) {
				if (words[i]!.toLowerCase() === "/all") {
					targets.push(...all);
					continue;
				}
				const agent = words[i]!.startsWith("/") ? this.#agentByCommand(words[i]!) : undefined;
				if (!agent) break;
				targets.push(agent.index);
			}
			return { targets: [...new Set(targets)], rest: i };
		};
		const restText = (from: number) => text.replace(new RegExp(`^(?:\\S+\\s*){${from}}`), "").trim();

		switch (first) {
			case "help":
				return { kind: "help" };
			case "quit":
			case "exit":
				return { kind: "quit" };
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
		const { targets, rest } = leadingTargets(0);
		if (targets.length === 0) return { kind: "error", message: `Unknown command ${words[0]}. Try /help.` };
		const message = restText(rest);
		if (!message) return { kind: "error", message: "Type a message after the command." };
		return { kind: "send", targets, text: message };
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
						...BUILTIN_COMMANDS.map((c) => `${c.usage}  ${c.help}`),
					].join("  ·  "),
				};
				break;
			case "quit":
				void this.#quit();
				return;
			case "send":
				if (!this.#send({ type: "send", targets: parsed.targets, text: parsed.text })) return;
				this.#notice = { level: "info", text: `Sent to ${parsed.targets.length === this.#agents.length ? "all" : parsed.targets.map((i) => this.#agents[i]?.label).join(", ")}.` };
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

	async #quit(): Promise<void> {
		const { execFile } = await import("node:child_process");
		if (process.env.REX_BLOCK) execFile("rex", ["kill", this.#config.name], () => process.exit(0));
		else process.exit(0);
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
				} else if (this.#ctrlC) void this.#quit();
				else {
					this.#ctrlC = true;
					this.#notice = { level: "info", text: "Press Ctrl-C again to close paralrex." };
				}
				return;
			case "ctrl-d":
				if (!input) void this.#quit();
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
				lines.push(`${lead}${text.replace(/(^|\s)(\/[a-z0-9_-]+)/gi, (whole, space: string, word: string) => {
					const agent = this.#agentByCommand(word);
					const color = agent ? (AGENT_COLORS[agent.index] ?? "") : word.toLowerCase() === "/all" ? style.bold : "";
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
				const color = AGENT_COLORS[agent.index] ?? "";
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
		const inputRows = Math.max(1, Math.min(input.lines.length, height - 2));
		const top = Math.max(0, Math.min(input.cursorRow - inputRows + 1, input.lines.length - inputRows));
		const notice = this.#notice
			? `${this.#notice.level === "error" ? style.red : style.gray}${this.#notice.text}${style.reset}`
			: `${style.gray}Enter sends to all · /${this.#agents.map((a) => a.command).join(" /")} for one · Tab completes · /help${style.reset}`;

		let frame = `${CSI}?2026h${CSI}?25l${CSI}H${fit(statusLine, width)}${CSI}K\r\n`;
		for (let row = 0; row < inputRows; row++) frame += `${input.lines[top + row] ?? ""}${CSI}K\r\n`;
		// any spare rows go between the input and the hint line
		for (let row = inputRows + 2; row < height; row++) frame += `${CSI}K\r\n`;
		frame += `${fit(notice, width)}${CSI}K${CSI}J`;
		frame += `${CSI}${2 + input.cursorRow - top};${input.cursorCol + 1}H${CSI}?25h${CSI}?2026l`;
		process.stdout.write(frame);
	}
}
