// An output pane: shows one agent's transcript as it streams. Read-only; type in the input box below.
// It reports the agent's state with the Program Status Protocol (OSC 7501), so Rex shows a spinner while it works.

import type { Socket } from "node:net";
import type { Config } from "./config.ts";
import { ensureHub } from "./launch.ts";
import { type AgentInfo, type AgentStatus, type HubMessage, onLines, write } from "./protocol.ts";
import type { Entry } from "./transcript.ts";
import { agentColor, enterScreen, fit, frame, type Key, KeyReader, programStatus, renderMarkdown, style, wrapLine } from "./tui.ts";

export class OutputPane {
	readonly #config: Config;
	readonly #index: number;
	#agents: AgentInfo[] = [];
	#entries: Entry[] = [];
	#status: AgentStatus | undefined;
	#connected = false;
	#notice: string | undefined;
	/** Lines scrolled up from the bottom. 0 follows new output. */
	#scroll = 0;
	#renderTimer: NodeJS.Timeout | undefined;
	readonly #lineCache = new Map<string, { key: string; lines: string[] }>();
	#reported: "idle" | "working" | "done" | "error" = "idle";
	readonly #keys = new KeyReader();

	constructor(config: Config, index: number) {
		this.#config = config;
		this.#index = index;
	}

	async start(): Promise<void> {
		enterScreen();
		process.stdin.on("data", (data: string) => {
			for (const key of this.#keys.feed(data)) this.#onKey(key);
			this.#render();
		});
		process.stdout.on("resize", () => {
			this.#lineCache.clear();
			this.#render();
		});
		this.#render();
		await this.#connect();
	}

	async #connect(): Promise<void> {
		let socket: Socket;
		try {
			socket = await ensureHub(this.#config, this.#index + 1);
		} catch (error) {
			this.#notice = `Could not reach the counsellm hub: ${(error as Error).message}`;
			this.#render();
			return;
		}
		this.#connected = true;
		this.#notice = undefined;
		onLines(socket, (message) => this.#onHubMessage(message as HubMessage));
		socket.on("close", () => {
			this.#connected = false;
			this.#notice = "Lost the hub. Reconnecting…";
			this.#render();
			setTimeout(() => void this.#connect(), 1000);
		});
		write(socket, { type: "hello", role: "output", agent: this.#index });
	}

	#onHubMessage(message: HubMessage): void {
		switch (message.type) {
			case "init":
				this.#agents = message.agents;
				this.#status = message.statuses[this.#index];
				// the terminal title, which Ghostty shows on the split
				process.stdout.write(`\x1b]2;${(message.agents[this.#index]?.label ?? "agent").replace(/[\x00-\x1f]/g, " ")}\x07`);
				break;
			case "statuses":
				this.#status = message.statuses[this.#index];
				break;
			case "entries":
				if (message.agent !== this.#index) return;
				this.#entries = message.entries;
				this.#scroll = 0;
				break;
			case "entry": {
				if (message.agent !== this.#index) return;
				const at = this.#entries.findIndex((entry) => entry.id === message.entry.id);
				if (at >= 0) this.#entries[at] = message.entry;
				else this.#entries.push(message.entry);
				break;
			}
			case "notice":
				return;
			case "exit":
				// /exit: close this pane too (in Ghostty the split closes with it)
				process.exit(0);
		}
		this.#reportStatus();
		this.#scheduleRender();
	}

	/** Tell Rex what this agent is doing. */
	#reportStatus(): void {
		const last = [...this.#entries].reverse().find((entry) => entry.role === "assistant");
		let state = this.#reported;
		if (this.#status?.busy || last?.status === "streaming") state = "working";
		else if (this.#reported === "working") state = last?.status === "error" ? "error" : "done";
		if (state === this.#reported) return;
		this.#reported = state;
		const label = this.#agents[this.#index]?.label ?? "agent";
		process.stdout.write(programStatus(state, state === "working" ? `${label} is working` : state === "done" ? `${label} finished` : state === "error" ? `${label} failed` : undefined));
	}

	#onKey(key: Key): void {
		if (this.#reported === "done" || this.#reported === "error") {
			this.#reported = "idle";
			process.stdout.write(programStatus("idle"));
		}
		const page = Math.max(1, (process.stdout.rows || 24) - 4);
		switch (key.name) {
			case "pageup":
				this.#scroll += page;
				return;
			case "pagedown":
				this.#scroll = Math.max(0, this.#scroll - page);
				return;
			case "up":
			case "scrollup":
				this.#scroll += 1;
				return;
			case "down":
			case "scrolldown":
				this.#scroll = Math.max(0, this.#scroll - 1);
				return;
			case "end":
				this.#scroll = 0;
				return;
			case "ctrl-c":
				this.#notice = "This pane shows the agent's output. Type in the input box below; /quit there closes everything.";
				return;
			case "char":
				if (key.text === "q") this.#notice = "Type in the input box below.";
				else if (key.text === "G") this.#scroll = 0;
				return;
		}
	}

	#entryLines(entry: Entry, width: number): string[] {
		const key = `${entry.rev}:${entry.status}:${width}`;
		const cached = this.#lineCache.get(entry.id);
		if (cached && cached.key === key) return cached.lines;
		const logical: string[] = [];
		if (entry.role === "user") {
			// Only the text goes to the agent; the tag is for you.
			const tag = [entry.toAll ? "all" : "", entry.status === "queued" ? "queued" : entry.status === "cancelled" ? "dropped" : (entry.via ?? "")].filter(Boolean).join(" · ");
			const lines = entry.segments.map((segment) => segment.text).join("").split("\n");
			lines.forEach((line, i) => {
				const lead = i === 0 ? `${style.cyan}›${style.reset} ` : "  ";
				const suffix = i === lines.length - 1 && tag ? ` ${style.gray}· ${tag}${style.reset}` : "";
				logical.push(`${lead}${style.bold}${line}${style.reset}${suffix}`);
			});
		} else if (entry.role === "notice") {
			for (const segment of entry.segments) logical.push(`${style.gray}${style.italic}${segment.text}${style.reset}`);
		} else {
			for (const segment of entry.segments) {
				if (segment.kind === "text") logical.push(...renderMarkdown(segment.text.replace(/^\n+/, "")));
				else if (segment.kind === "thought") for (const line of segment.text.trim().split("\n")) logical.push(`${style.gray}${style.italic}│ ${line}${style.reset}`);
				else {
					// one row per tool call; long commands are cut
					const text = segment.text.replace(/\s+/g, " ");
					const room = Math.max(10, width - 3);
					logical.push(`${style.gray}⚙ ${text.length > room ? `${text.slice(0, room - 1)}…` : text}${style.reset}`);
				}
			}
			if (entry.status === "streaming") logical.push(entry.segments.length === 0 ? `${style.gray}working…${style.reset}` : `${style.gray}▍${style.reset}`);
			if (entry.status === "cancelled") logical.push(`${style.gray}(stopped)${style.reset}`);
			if (entry.status === "error") logical.push(`${style.red}${entry.error ?? "failed"}${style.reset}`);
		}
		const lines = logical.flatMap((line) => wrapLine(line, width));
		this.#lineCache.set(entry.id, { key, lines });
		return lines;
	}

	#scheduleRender(): void {
		this.#renderTimer ??= setTimeout(() => {
			this.#renderTimer = undefined;
			this.#render();
		}, 16);
	}

	#render(): void {
		const width = Math.max(20, process.stdout.columns || 80);
		const height = process.stdout.rows || 24;
		const info = this.#agents[this.#index];
		const label = info?.label ?? this.#config.agents[this.#index]?.label ?? "agent";
		const color = agentColor(info?.harness ?? this.#config.agents[this.#index]?.harness);

		const lines: string[] = [];
		if (this.#entries.length === 0) lines.push("", ...wrapLine(`${style.gray}Nothing yet. Send with /${info?.command ?? this.#config.agents[this.#index]?.command} or /all in the input box.${style.reset}`, width - 2));
		for (const entry of this.#entries) lines.push("", ...this.#entryLines(entry, width - 2));

		const area = Math.max(1, height - 2);
		this.#scroll = Math.min(this.#scroll, Math.max(0, lines.length - area));
		const end = lines.length - this.#scroll;
		const visible = lines.slice(Math.max(0, end - area), end);

		const status = this.#status;
		const state = !this.#connected
			? "connecting…"
			: status?.state === "error"
				? `${style.red}error${style.reset}`
				: status?.busy
					? `working…${status.queued ? ` (${status.queued} queued)` : ""}`
					: status?.state === "starting"
						? "starting…"
						: "ready";
		// The label usually names the model already; show the current one only when it differs (after /model).
		const model = status?.model && !label.includes(status.model) ? ` ${style.gray}${status.model}${style.reset}` : "";
		const header = `${style.inverse}${style.bold}${color} ${label} ${style.reset} ${style.gray}${state}${style.reset}${model} ${style.gray}/${info?.command ?? ""}${style.reset}`;
		const footerText = this.#notice ?? (status?.state === "error" ? status.message : undefined);
		const footer = footerText
			? `${status?.state === "error" && !this.#notice ? style.red : style.gray}${footerText}${style.reset}`
			: `${style.gray}${this.#scroll > 0 ? `↑${this.#scroll} · ` : ""}PgUp/PgDn ↑/↓ scroll · End follow${style.reset}`;

		const rows = [fit(header, width)];
		for (let row = 0; row < area; row++) rows.push(` ${visible[row] ?? ""}`);
		rows.push(fit(footer, width));
		process.stdout.write(frame(rows));
	}
}
