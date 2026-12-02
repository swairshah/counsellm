// Terminal helpers shared by the output panes and the input box: styles, key input, wrapping, light Markdown.

import stringWidth from "string-width";
import wrapAnsi from "wrap-ansi";

export { stringWidth };

export const ESC = "\x1b";
export const CSI = `${ESC}[`;
export const style = {
	reset: `${CSI}0m`,
	bold: `${CSI}1m`,
	dim: `${CSI}2m`,
	italic: `${CSI}3m`,
	inverse: `${CSI}7m`,
	underline: `${CSI}4m`,
	noUnderline: `${CSI}24m`,
	red: `${CSI}31m`,
	cyan: `${CSI}36m`,
	gray: `${CSI}90m`,
};
export function programStatus(state: "idle" | "working" | "done" | "error", message?: string): string {
	const msg = message ? `:msg=${Buffer.from(message.replace(/[\x00-\x1f\x7f-\x9f]/g, " ").slice(0, 200)).toString("base64")}` : "";
	return `${ESC}]7501;state=${state}:app=counsellm${msg}${ESC}\\`;
}

/** Light Markdown for the terminal: headings and bold in bold, code in cyan. */
export function renderMarkdown(text: string): string[] {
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
				// links show their text only; file links from agents are long absolute paths
				.replace(/\[([^\]]+)\]\((?:[^()]|\([^()]*\))+\)/g, `${style.underline}$1${style.noUnderline}`)
				.replace(/\*\*([^*]+)\*\*/g, `${style.bold}$1${style.reset}`)
				.replace(/`([^`]+)`/g, `${style.cyan}$1${style.reset}`),
		);
	}
	return out;
}

/** Wrap one line to `width`, keeping its indentation on every row and dropping spaces at the breaks. */
export function wrapLine(line: string, width: number): string[] {
	const indent = /^[ \t]*/.exec(line)?.[0] ?? "";
	const room = Math.max(10, width - indent.length);
	if (!line.trim()) return [""];
	return wrapAnsi(line.slice(indent.length), room, { hard: true, trim: true })
		.split("\n")
		.map((row) => indent + row);
}

export type SimpleKey =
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
	| "word-right"
	| "tab"
	| "shift-tab";

export type Key = { name: "char"; text: string } | { name: "paste"; text: string } | { name: SimpleKey };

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
	"[Z": "shift-tab",
	b: "word-left",
	f: "word-right",
	"\r": "newline",
};

/** Turns raw terminal input into keys. Handles escape sequences and bracketed paste. */
export class KeyReader {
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
			else if (code === 0x09) keys.push({ name: "tab" });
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


/** Each harness's color (256-color palette): Claude Code orange, Codex blue, Antigravity green, Pi grey. */
const HARNESS_COLORS: Record<string, string> = {
	"claude-code": `${CSI}38;5;208m`,
	codex: `${CSI}38;5;39m`,
	antigravity: `${CSI}38;5;71m`,
	pi: `${CSI}38;5;250m`,
};

export function agentColor(harness: string | undefined): string {
	return (harness && HARNESS_COLORS[harness]) || `${CSI}38;5;250m`;
}

/** Cut a styled line to `width` columns. */
export function fit(line: string, width: number): string {
	return wrapAnsi(line, width, { hard: true, trim: false }).split("\n")[0] ?? "";
}

/** Enter the alternate screen with bracketed paste; restore the terminal on exit. */
export function enterScreen(): void {
	process.stdout.write(`${CSI}?1049h${CSI}?2004h${CSI}H${CSI}2J`);
	process.stdin.setRawMode?.(true);
	process.stdin.setEncoding("utf8");
	process.on("exit", () => process.stdout.write(`${programStatus("idle")}${CSI}?2004l${CSI}?1049l`));
}

/**
 * One screen update: each row drawn at its own position with autowrap off, so a row that turns out too wide (the
 * pane was resized between measuring and drawing) is cut off instead of wrapping and scrolling the screen.
 */
export function frame(rows: string[], cursor?: { row: number; col: number }): string {
	let out = `${CSI}?2026h${CSI}?25l${CSI}?7l`;
	rows.forEach((row, i) => (out += `${CSI}${i + 1};1H${row}${style.reset}${CSI}K`));
	// clear anything left below (only when there is a row below; a cursor move past the bottom stops at the last row)
	if (rows.length < (process.stdout.rows || 0)) out += `${CSI}${rows.length + 1};1H${CSI}J`;
	out += `${CSI}?7h`;
	if (cursor) out += `${CSI}${cursor.row};${cursor.col}H${CSI}?25h`;
	return `${out}${CSI}?2026l`;
}
