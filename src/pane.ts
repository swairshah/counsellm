// A pane: the chat UI in one Rex tab. It shows one model's thread and sends what you type to every model, with this
// tab's history. It reports its model's state with the Program Status Protocol (OSC 7501), so the vertical tab bar
// shows a spinner while the model answers and a mark when the reply is ready.

import type { Socket } from "node:net";
import stringWidth from "string-width";
import wrapAnsi from "wrap-ansi";
import type { Config } from "./config.ts";
import type { MessageNode } from "./conversation.ts";
import { ensureHub } from "./launch.ts";
import { type HubMessage, type ModelInfo, type ModelStatus, onLines, type PaneMessage, write } from "./protocol.ts";

const ESC = "\x1b";
const CSI = `${ESC}[`;
const style = {
	reset: `${CSI}0m`,
	bold: `${CSI}1m`,
	dim: `${CSI}2m`,
	italic: `${CSI}3m`,
	inverse: `${CSI}7m`,
	red: `${CSI}31m`,
	cyan: `${CSI}36m`,
	gray: `${CSI}90m`,
};
/** A color per tab, so replies picked from other tabs are easy to tell apart. */
const MODEL_COLORS = [`${CSI}35m`, `${CSI}33m`, `${CSI}32m`];

const HELP = [
	"Enter sends to every model, with this tab's history. Ctrl-J or Alt-Enter adds a line.",
	"PgUp/PgDn or Shift-↑/↓ scroll. Esc or Ctrl-C stops the replies; Ctrl-C twice when idle quits this tab.",
	"/new  start a new conversation in every tab     /stop  stop the replies     /help  this help",
];

function programStatus(state: "idle" | "working" | "done" | "error", message?: string): string {
	const msg = message ? `:msg=${Buffer.from(message.replace(/[\x00-\x1f\x7f-\x9f]/g, " ").slice(0, 200)).toString("base64")}` : "";
	return `${ESC}]7501;state=${state}:app=paralrex${msg}${ESC}\\`;
}

/** Light Markdown for the terminal: headings and bold in bold, code in cyan. */
function renderMarkdown(text: string): string[] {
	const out: string[] = [];
	let inFence = false;
	for (const line of text.split("\n")) {
		if (/^\s*```/.test(line)) {
			inFence = !inFence;
			out.push(`${style.gray}${line}${style.reset}`);
			continue;
		}
		if (inFence) {
			out.push(`${style.cyan}${line}${style.reset}`);
			continue;
		}
		const heading = /^(#{1,6})\s+(.*)$/.exec(line);
		if (heading) {
			out.push(`${style.bold}${heading[2]}${style.reset}`);
			continue;
		}
		out.push(
			line
				.replace(/\*\*([^*]+)\*\*/g, `${style.bold}$1${style.reset}`)
				.replace(/`([^`]+)`/g, `${style.cyan}$1${style.reset}`),
		);
	}
	return out;
}

/** Wrap one line to `width`, keeping its indentation on every row and dropping spaces at the breaks. */
function wrapLine(line: string, width: number): string[] {
	const indent = /^[ \t]*/.exec(line)?.[0] ?? "";
	const room = Math.max(10, width - indent.length);
	if (!line.trim()) return [""];
	return wrapAnsi(line.slice(indent.length), room, { hard: true, trim: true })
		.split("\n")
		.map((row) => indent + row);
}

type SimpleKey =
	| "enter"
	| "newline"
	| "backspace"
	| "delete"
	| "left"
	| "right"
	| "up"
	| "down"
	| "home"
	| "end"
	| "pageup"
	| "pagedown"
	| "scrollup"
	| "scrolldown"
	| "escape"
	| "ctrl-c"
	| "ctrl-d"
	| "ctrl-u"
	| "ctrl-k"
	| "ctrl-w"
	| "word-left"
	| "word-right";

type Key = { name: "char"; text: string } | { name: "paste"; text: string } | { name: SimpleKey };

const SEQUENCES: Record<string, SimpleKey> = {
	"[A": "up",
	"[B": "down",
	"[C": "right",
	"[D": "left",
	"[H": "home",
	"[F": "end",
	"OH": "home",
	"OF": "end",
	"[1~": "home",
	"[4~": "end",
	"[3~": "delete",
	"[5~": "pageup",
	"[6~": "pagedown",
	"[1;2A": "scrollup",
	"[1;2B": "scrolldown",
	"[1;3D": "word-left",
	"[1;3C": "word-right",
	"[1;5D": "word-left",
	"[1;5C": "word-right",
	b: "word-left",
	f: "word-right",
	"\r": "newline",
};

/** Turns raw terminal input into keys. Handles escape sequences and bracketed paste. */
class KeyReader {
	#buffer = "";
	#paste: string | undefined;

	feed(data: string): Key[] {
		this.#buffer += data;
		const keys: Key[] = [];
		while (this.#buffer.length > 0) {
			if (this.#paste !== undefined) {
				const end = this.#buffer.indexOf(`${CSI}201~`);
				if (end < 0) {
					this.#paste += this.#buffer;
					this.#buffer = "";
					break;
				}
				keys.push({ name: "paste", text: this.#paste + this.#buffer.slice(0, end) });
				this.#paste = undefined;
				this.#buffer = this.#buffer.slice(end + 6);
				continue;
			}
			const ch = this.#buffer[0]!;
			if (ch === ESC) {
				if (this.#buffer.startsWith(`${CSI}200~`)) {
					this.#paste = "";
					this.#buffer = this.#buffer.slice(6);
					continue;
				}
				if (this.#buffer.length === 1) {
					keys.push({ name: "escape" });
					this.#buffer = "";
					break;
				}
				const rest = this.#buffer.slice(1);
				const match = /^(\[[0-9;]*[A-Za-z~]|O[A-Z]|.)/s.exec(rest);
				const sequence = match?.[1] ?? "";
				const name = SEQUENCES[sequence];
				if (name) keys.push({ name });
				this.#buffer = rest.slice(sequence.length);
				continue;
			}
			this.#buffer = this.#buffer.slice(1);
			const code = ch.charCodeAt(0);
			if (ch === "\r") keys.push({ name: "enter" });
			else if (ch === "\n") keys.push({ name: "newline" });
			else if (code === 0x7f || code === 0x08) keys.push({ name: "backspace" });
			else if (code === 0x03) keys.push({ name: "ctrl-c" });
			else if (code === 0x04) keys.push({ name: "ctrl-d" });
			else if (code === 0x01) keys.push({ name: "home" });
			else if (code === 0x05) keys.push({ name: "end" });
			else if (code === 0x15) keys.push({ name: "ctrl-u" });
			else if (code === 0x0b) keys.push({ name: "ctrl-k" });
			else if (code === 0x17) keys.push({ name: "ctrl-w" });
			else if (code === 0x02) keys.push({ name: "left" });
			else if (code === 0x06) keys.push({ name: "right" });
			else if (code >= 0x20) {
				// group ordinary characters into one key, so typing and unbracketed pastes stay cheap
				let text = ch;
				while (this.#buffer.length > 0 && this.#buffer.charCodeAt(0) >= 0x20 && this.#buffer[0] !== ESC && this.#buffer.charCodeAt(0) !== 0x7f) {
					text += this.#buffer[0];
					this.#buffer = this.#buffer.slice(1);
				}
				keys.push({ name: "char", text });
			}
		}
		return keys;
	}
}

export class Pane {
	readonly #config: Config;
	readonly #index: number;
	#socket: Socket | undefined;
	#models: ModelInfo[] = [];
	#thread: MessageNode[] = [];
	#statuses: ModelStatus[] = [];
	#notice: { level: "info" | "error"; text: string } | undefined;
	#connected = false;

	#input = "";
	#cursor = 0;
	/** Lines scrolled up from the bottom of the transcript. 0 follows new output. */
	#scroll = 0;
	#ctrlCArmed = false;
	#renderTimer: NodeJS.Timeout | undefined;
	readonly #lineCache = new Map<string, { key: string; lines: string[] }>();
	#reportedState: "idle" | "working" | "done" | "error" = "idle";
	readonly #keys = new KeyReader();

	constructor(config: Config, index: number) {
		this.#config = config;
		this.#index = index;
	}

	get #me(): ModelInfo | undefined {
		return this.#models[this.#index];
	}

	async start(): Promise<void> {
		const out = process.stdout;
		out.write(`${CSI}?1049h${CSI}?2004h${CSI}H${CSI}2J`);
		process.stdin.setRawMode?.(true);
		process.stdin.setEncoding("utf8");
		process.stdin.on("data", (data: string) => {
			for (const key of this.#keys.feed(data)) this.#onKey(key);
			this.#render();
		});
		out.on("resize", () => {
			this.#lineCache.clear();
			this.#render();
		});
		process.on("exit", () => out.write(`${programStatus("idle")}${CSI}?2004l${CSI}?1049l`));
		this.#render();
		await this.#connect();
	}

	async #connect(): Promise<void> {
		try {
			this.#socket = await ensureHub(this.#config, this.#index);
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
		write(socket, { type: "hello", index: this.#index });
	}

	#send(message: PaneMessage): void {
		if (this.#socket && this.#connected) write(this.#socket, message);
		else this.#notice = { level: "error", text: "Not connected to the hub yet." };
	}

	#onHubMessage(message: HubMessage): void {
		switch (message.type) {
			case "init":
				this.#models = message.models;
				this.#thread = message.thread;
				this.#statuses = message.statuses;
				this.#notice = undefined;
				break;
			case "thread":
				this.#thread = message.thread;
				this.#scroll = 0;
				break;
			case "node": {
				const at = this.#thread.findIndex((node) => node.id === message.node.id);
				if (at < 0) return;
				this.#thread[at] = message.node;
				break;
			}
			case "statuses":
				this.#statuses = message.statuses;
				break;
			case "notice":
				this.#notice = { level: message.level, text: message.text };
				break;
		}
		this.#reportStatus();
		this.#scheduleRender();
	}

	/** Tell Rex what this tab's model is doing, so the tab bar can show it. */
	#reportStatus(): void {
		const head = this.#thread.at(-1);
		let state = this.#reportedState;
		if (head?.role === "assistant" && head.status === "streaming") state = "working";
		else if (this.#reportedState === "working") state = head?.status === "error" ? "error" : head?.status === "done" ? "done" : "idle";
		if (state === this.#reportedState) return;
		this.#reportedState = state;
		const label = this.#me?.label ?? "model";
		const message = state === "working" ? `${label} is answering` : state === "done" ? `${label} replied` : state === "error" ? `${label} failed` : undefined;
		process.stdout.write(programStatus(state, message));
	}

	#busy(): boolean {
		return this.#thread.some((node) => node.status === "streaming");
	}

	#onKey(key: Key): void {
		if (this.#reportedState === "done" || this.#reportedState === "error") {
			// the user is back and has seen the reply
			this.#reportedState = "idle";
			process.stdout.write(programStatus("idle"));
		}
		if (key.name !== "ctrl-c") this.#ctrlCArmed = false;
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
				this.#cursor = before.search(/\S+$/) < 0 ? 0 : before.search(/\S+$/);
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
				// move between lines of a multi-line message; scroll the transcript otherwise
				if (!input.includes("\n")) {
					this.#scrollBy(key.name === "up" ? 3 : -3);
					return;
				}
				const lineStart = input.lastIndexOf("\n", this.#cursor - 1) + 1;
				const column = this.#cursor - lineStart;
				if (key.name === "up") {
					if (lineStart === 0) return;
					const prevStart = input.lastIndexOf("\n", lineStart - 2) + 1;
					this.#cursor = Math.min(prevStart + column, lineStart - 1);
				} else {
					const lineEnd = input.indexOf("\n", this.#cursor);
					if (lineEnd < 0) return;
					const nextEnd = input.indexOf("\n", lineEnd + 1);
					this.#cursor = Math.min(lineEnd + 1 + column, nextEnd < 0 ? input.length : nextEnd);
				}
				return;
			}
			case "pageup":
				this.#scrollBy(Math.max(1, this.#transcriptHeight() - 2));
				return;
			case "pagedown":
				this.#scrollBy(-Math.max(1, this.#transcriptHeight() - 2));
				return;
			case "scrollup":
				this.#scrollBy(1);
				return;
			case "scrolldown":
				this.#scrollBy(-1);
				return;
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
				if (this.#busy()) this.#send({ type: "stop" });
				return;
			case "ctrl-c":
				if (this.#busy()) {
					this.#send({ type: "stop" });
					this.#notice = { level: "info", text: "Stopping the replies." };
				} else if (input) {
					this.#input = "";
					this.#cursor = 0;
				} else if (this.#ctrlCArmed) {
					process.exit(0);
				} else {
					this.#ctrlCArmed = true;
					this.#notice = { level: "info", text: "Press Ctrl-C again to close this tab. The other tabs keep running." };
				}
				return;
			case "ctrl-d":
				if (!input) process.exit(0);
				return;
		}
	}

	#submit(): void {
		const text = this.#input.trim();
		if (!text) return;
		const command = text.toLowerCase();
		if (command === "/help" || command === "/?") {
			this.#notice = { level: "info", text: HELP.join("  ·  ") };
		} else if (command === "/stop") {
			this.#send({ type: "stop" });
		} else if (command === "/new" || command === "/clear") {
			this.#send({ type: "new" });
		} else if (command === "/quit" || command === "/exit") {
			process.exit(0);
		} else if (text.startsWith("/") && !text.includes(" ") && text.length < 12) {
			this.#notice = { level: "error", text: `Unknown command ${text}. Try /help.` };
			return;
		} else {
			if (this.#busy()) {
				this.#notice = { level: "error", text: "Still answering. Press Esc to stop the replies, or wait." };
				return;
			}
			this.#send({ type: "send", text });
			this.#notice = undefined;
		}
		this.#input = "";
		this.#cursor = 0;
		this.#scroll = 0;
	}

	#scrollBy(lines: number): void {
		this.#scroll = Math.max(0, this.#scroll + lines);
	}

	/// --------------------------------------------------------------------------------------------
	/// Rendering
	/// --------------------------------------------------------------------------------------------

	#width(): number {
		return Math.max(20, process.stdout.columns || 80);
	}

	#inputLines(width: number): { lines: string[]; cursorRow: number; cursorCol: number } {
		const prompt = "› ";
		const indent = "  ";
		const avail = width - stringWidth(prompt) - 1;
		const lines: string[] = [];
		let cursorRow = 0;
		let cursorCol = stringWidth(prompt);
		let offset = 0;
		const raw = this.#input.split("\n");
		raw.forEach((line, lineIndex) => {
			// break long lines by characters so the cursor position stays exact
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
			let chunkStart = offset;
			chunks.forEach((text, chunkIndex) => {
				const lead = lineIndex === 0 && chunkIndex === 0 ? prompt : indent;
				const chunkEnd = chunkStart + text.length;
				const isLast = chunkIndex === chunks.length - 1;
				if (this.#cursor >= chunkStart && (this.#cursor < chunkEnd || (isLast && this.#cursor === chunkEnd))) {
					cursorRow = lines.length;
					cursorCol = stringWidth(lead) + stringWidth(text.slice(0, this.#cursor - chunkStart));
				}
				lines.push(`${lead}${text}`);
				chunkStart = chunkEnd;
			});
			offset += line.length + 1;
		});
		return { lines, cursorRow, cursorCol };
	}

	#transcriptHeight(): number {
		const height = process.stdout.rows || 24;
		const inputRows = Math.min(8, this.#inputLines(this.#width()).lines.length);
		return Math.max(3, height - 1 - 1 - inputRows - 1);
	}

	#nodeLines(node: MessageNode, width: number): string[] {
		const key = `${node.rev}:${node.status}:${width}:${this.#models.length}`;
		const cached = this.#lineCache.get(node.id);
		if (cached && cached.key === key) return cached.lines;
		const logical: string[] = [];
		if (node.role === "user") {
			const from = node.sentFrom !== undefined && node.sentFrom !== this.#index ? ` ${style.gray}(sent from ${this.#models[node.sentFrom]?.label ?? `tab ${node.sentFrom + 1}`})${style.reset}` : "";
			logical.push(`${style.bold}${style.cyan}you${style.reset}${from}`);
			for (const segment of node.segments) logical.push(...segment.text.split("\n"));
		} else {
			const color = MODEL_COLORS[node.model ?? 0] ?? "";
			const mine = node.model === this.#index;
			const label = node.modelLabel ?? this.#models[node.model ?? 0]?.label ?? "assistant";
			logical.push(`${style.bold}${color}${label}${style.reset}${mine ? "" : ` ${style.gray}(the reply this tab continued from)${style.reset}`}`);
			for (const segment of node.segments) {
				if (segment.kind === "text") logical.push(...renderMarkdown(segment.text.replace(/^\n+/, "")));
				else if (segment.kind === "thought") {
					const lines = segment.text.trim().split("\n");
					for (const line of lines) logical.push(`${style.gray}${style.italic}│ ${line}${style.reset}`);
				} else logical.push(`${style.gray}⚙ ${segment.text.split("\n")[0]}${style.reset}`);
			}
			if (node.status === "streaming") logical.push(node.segments.length === 0 ? `${style.gray}thinking…${style.reset}` : `${style.gray}▍${style.reset}`);
			if (node.status === "cancelled") logical.push(`${style.gray}(stopped)${style.reset}`);
			if (node.status === "error") logical.push(`${style.red}${node.error ?? "failed"}${style.reset}`);
		}
		const lines = logical.flatMap((line) => wrapLine(line, width));
		this.#lineCache.set(node.id, { key, lines });
		return lines;
	}

	#scheduleRender(): void {
		this.#renderTimer ??= setTimeout(() => {
			this.#renderTimer = undefined;
			this.#render();
		}, 16);
	}

	#render(): void {
		const width = this.#width();
		const height = process.stdout.rows || 24;
		const textWidth = width - 2;

		// transcript
		const transcript: string[] = [];
		if (this.#thread.length === 0) {
			transcript.push("", `${style.gray}Every message you send here goes to all ${this.#models.length || ""} models, with this tab's history.`);
			transcript.push(`Each tab shows one model's replies. /help for keys.${style.reset}`);
		}
		for (const node of this.#thread) {
			transcript.push("");
			transcript.push(...this.#nodeLines(node, textWidth));
		}
		const input = this.#inputLines(width);
		const inputRows = Math.min(8, input.lines.length);
		const inputTop = Math.max(0, Math.min(input.cursorRow - inputRows + 1, input.lines.length - inputRows));
		const visibleInput = input.lines.slice(inputTop, inputTop + inputRows);
		const areaHeight = Math.max(3, height - 1 - 1 - inputRows - 1);
		const maxScroll = Math.max(0, transcript.length - areaHeight);
		this.#scroll = Math.min(this.#scroll, maxScroll);
		const end = transcript.length - this.#scroll;
		const visible = transcript.slice(Math.max(0, end - areaHeight), end);

		// header: this tab's model and how every model is doing
		const me = this.#me;
		const status = this.#statuses[this.#index];
		const head = this.#thread.at(-1);
		const state = !this.#connected
			? "connecting…"
			: status?.state === "error"
				? `error`
				: head?.status === "streaming"
					? "answering…"
					: status?.state === "starting"
						? "starting…"
						: "ready";
		const others = this.#models
			.filter((model) => model.index !== this.#index)
			.map((model) => {
				const other = this.#statuses[model.index];
				const mark = other?.state === "error" ? `${style.red}✕` : other?.busy ? "…" : "●";
				return `${MODEL_COLORS[model.index] ?? ""}${mark}${style.reset}${style.gray} ${model.label}${style.reset}`;
			})
			.join("  ");
		const title = ` ${me?.label ?? this.#config.models[this.#index]?.label ?? "paralrex"} `;
		const header = `${style.inverse}${style.bold}${MODEL_COLORS[this.#index] ?? ""}${title}${style.reset} ${style.gray}${state}${style.reset}  ${others}${style.reset}`;

		// footer: a notice, or the model's error, or hints
		const errorText = status?.state === "error" ? status.message : undefined;
		const notice = this.#notice
			? `${this.#notice.level === "error" ? style.red : style.gray}${this.#notice.text}${style.reset}`
			: errorText
				? `${style.red}${errorText}${style.reset}`
				: `${style.gray}${width < 70 ? "Enter send all · Esc stop · /help" : "Enter send to all · Ctrl-J newline · Esc stop · PgUp/PgDn scroll · /new · /help"}${this.#scroll > 0 ? ` · ↑${this.#scroll}` : ""}${style.reset}`;

		const fit = (line: string) => wrapAnsi(line, width, { hard: true, trim: false }).split("\n")[0] ?? "";
		let frame = `${CSI}?2026h${CSI}?25l${CSI}H`;
		frame += `${fit(header)}${CSI}K\r\n`;
		for (let row = 0; row < areaHeight; row++) frame += ` ${visible[row] ?? ""}${style.reset}${CSI}K\r\n`;
		frame += `${style.gray}${"─".repeat(width)}${style.reset}\r\n`;
		for (let row = 0; row < inputRows; row++) frame += `${visibleInput[row] ?? ""}${CSI}K\r\n`;
		frame += `${fit(notice)}${CSI}K${CSI}J`;
		const cursorRow = 1 + areaHeight + 1 + (input.cursorRow - inputTop) + 1;
		frame += `${CSI}${cursorRow};${input.cursorCol + 1}H${CSI}?25h${CSI}?2026l`;
		process.stdout.write(frame);
	}
}
