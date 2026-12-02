// The hub: one background process per config. It runs one harness per agent (Claude Code, Codex, Antigravity, Pi)
// over ACP, each with its own ongoing session in the project folder, and routes what you type in the input box to
// one, some or all of them. Output panes and the input box connect to it over a Unix socket.

import { appendFileSync, existsSync, mkdirSync, unlinkSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { dirname } from "node:path";
import { AcpConnection, type ContentBlock, type Session, type Update } from "./acp.ts";
import { type AgentConfig, type Config, logPath, socketPath, statePath } from "./config.ts";
import { closestThinkingLevel, HARNESSES } from "./harnesses.ts";
import { type AgentStatus, type ClientMessage, connect, type HubMessage, onLines, write } from "./protocol.ts";
import { type AgentTranscript, agentKey, appendSegment, type Entry, loadTranscripts, newEntry, saveTranscripts } from "./transcript.ts";

/** The hub exits this long after the last pane disconnects. */
const IDLE_EXIT_MS = 30_000;
/** Streamed changes to an entry are sent to panes at most this often. */
const ENTRY_THROTTLE_MS = 40;

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

type HubCallbacks = {
	entry(agent: number, entry: Entry, now?: boolean): void;
	entries(agent: number): void;
	statuses(): void;
	save(): void;
	log(line: string): void;
};

/**
 * One running turn: the prompts in flight for it (more than one when steering by prompt) and the reply entry that
 * new output goes into (a new one after each steering message).
 */
class Turn {
	readonly connection: AcpConnection;
	readonly session: Session;
	reply: Entry;
	readonly #changed: (entry: Entry) => void;
	readonly #tools = new Map<string, { entry: Entry; index: number }>();
	readonly #inFlight = new Set<Promise<string>>();
	#lastStopReason = "end_turn";
	#onSettled: ((stopReason: string) => void) | undefined;

	constructor(connection: AcpConnection, session: Session, reply: Entry, changed: (entry: Entry) => void) {
		this.connection = connection;
		this.session = session;
		this.reply = reply;
		this.#changed = changed;
	}

	/** Wait for a prompt of this turn; the turn ends when none are left. */
	track(prompt: Promise<string>): void {
		this.#inFlight.add(prompt);
		prompt
			.then((stopReason) => (this.#lastStopReason = stopReason))
			.catch((error: unknown) => {
				this.#error ??= error;
			})
			.finally(() => {
				this.#inFlight.delete(prompt);
				if (this.#inFlight.size === 0) this.#onSettled?.(this.#lastStopReason);
			});
	}

	#error: unknown;

	settled(): Promise<string> {
		return new Promise((resolve, reject) => {
			this.#onSettled = (stopReason) => (this.#error !== undefined ? reject(this.#error) : resolve(stopReason));
			if (this.#inFlight.size === 0) this.#onSettled(this.#lastStopReason);
		});
	}

	apply(update: Update): void {
		const reply = this.reply;
		if (update.kind === "text" || update.kind === "thought") appendSegment(reply, update.kind, update.text);
		else if (update.kind === "tool") {
			const failed = update.status === "failed" ? " (failed)" : "";
			const known = this.#tools.get(update.toolCallId);
			if (!known) {
				appendSegment(reply, "tool", `${(update.title ?? "tool call").split("\n")[0]}${failed}`);
				this.#tools.set(update.toolCallId, { entry: reply, index: reply.segments.length - 1 });
			} else {
				const segment = known.entry.segments[known.index];
				if (!segment || (!update.title && !failed)) return;
				segment.text = `${(update.title ?? segment.text.replace(/ \(failed\)$/, "")).split("\n")[0]}${failed}`;
				known.entry.rev++;
				this.#changed(known.entry);
				return;
			}
		} else return;
		this.#changed(reply);
	}
}

/** One agent: a harness process with one ongoing session, and a queue of messages for it. */
class AgentRunner {
	readonly config: AgentConfig;
	readonly transcript: AgentTranscript;
	readonly #cwd: string;
	readonly #thinking: string;
	readonly #hub: HubCallbacks;
	#connection: Promise<AcpConnection> | undefined;
	#session: Promise<Session> | undefined;
	readonly #queue: { user: Entry; text: string }[] = [];
	#turn: Turn | undefined;
	#pumping = false;
	status: AgentStatus = { state: "starting" };

	constructor(config: AgentConfig, transcript: AgentTranscript, cwd: string, thinking: string, hub: HubCallbacks) {
		this.config = config;
		this.transcript = transcript;
		this.#cwd = cwd;
		this.#thinking = config.thinking ?? thinking;
		this.#hub = hub;
	}

	#setStatus(status: Partial<AgentStatus>): void {
		this.status = { ...this.status, ...status, queued: this.#queue.length, busy: this.#turn !== undefined };
		this.#hub.statuses();
	}

	async #getConnection(): Promise<AcpConnection> {
		const existing = this.#connection && (await this.#connection.catch(() => undefined));
		if (existing?.alive) return existing;
		this.#session = undefined;
		const started = AcpConnection.start(HARNESSES[this.config.harness], this.#cwd, (line) => this.#hub.log(line));
		this.#connection = started;
		return started;
	}

	/** The agent's session: resumed from last time when the harness can, otherwise a new one. */
	#getSession(): Promise<Session> {
		this.#session ??= (async () => {
			const connection = await this.#getConnection();
			// Harnesses only keep sessions that had a turn, so there's nothing to reopen before the first message.
			const hadTurns = this.transcript.entries.some((entry) => entry.role === "assistant" && entry.status === "done");
			let session = this.transcript.sessionId && hadTurns ? await connection.resumeSession(this.transcript.sessionId) : undefined;
			if (!session) {
				if (this.transcript.sessionId && hadTurns) this.#notice("Started a new session; the harness couldn't reopen the previous one, so it doesn't remember the turns above.");
				session = await connection.newSession();
			}
			await this.#configure(connection, session);
			this.transcript.sessionId = session.id;
			this.#hub.save();
			return session;
		})();
		this.#session.catch(() => (this.#session = undefined));
		return this.#session;
	}

	async #configure(connection: AcpConnection, session: Session): Promise<void> {
		if (this.config.model) await connection.setModel(session, this.config.model);
		const level = closestThinkingLevel(session.thinking, this.#thinking);
		if (level !== undefined) await connection.setThinking(session, level);
		this.#setStatus({ state: "ready", message: undefined, model: session.currentModel, models: session.models.map((model) => model.id) });
	}

	/** Start the harness and open the session ahead of the first message, so problems show up right away. */
	async start(): Promise<void> {
		try {
			await this.#getSession();
		} catch (error) {
			this.#setStatus({ state: "error", message: errorMessage(error) });
		}
	}

	#notice(text: string): void {
		const entry = newEntry({ role: "notice", segments: [{ kind: "text", text }], status: "done" });
		this.transcript.entries.push(entry);
		this.#hub.entry(this.config.index, entry, true);
	}

	/**
	 * Send a message. When the agent is busy it steers the running turn if the agent can take that (Claude Code and
	 * Codex through `_session/steering`, Antigravity through a second prompt); otherwise it waits its turn.
	 * `interrupt` stops the running turn and drops anything queued first.
	 */
	send(text: string, toAll: boolean, interrupt = false): void {
		if (interrupt && (this.#turn || this.#queue.length)) {
			this.stop();
			this.#enqueue(text, toAll, "interrupt");
			return;
		}
		if (this.#turn) {
			void this.#steer(text, toAll);
			return;
		}
		this.#enqueue(text, toAll);
	}

	#enqueue(text: string, toAll: boolean, via?: Entry["via"]): void {
		const user = newEntry({ role: "user", segments: [{ kind: "text", text }], status: "queued", toAll, via });
		this.transcript.entries.push(user);
		this.#queue.push({ user, text });
		this.#hub.entry(this.config.index, user, true);
		this.#setStatus({});
		void this.#pump();
	}

	async #steer(text: string, toAll: boolean): Promise<void> {
		const turn = this.#turn;
		if (!turn) return this.#enqueue(text, toAll);
		const blocks: ContentBlock[] = [{ type: "text", text }];
		if (turn.connection.canSteer) {
			let outcome: "injected" | "promptRequired" = "promptRequired";
			try {
				outcome = await turn.connection.steer(turn.session, blocks);
			} catch (error) {
				this.#hub.log(`${this.config.label}: steering failed (${errorMessage(error)}); queueing instead`);
			}
			if (outcome === "injected" && this.#turn === turn) this.#steered(turn, text, toAll);
			else this.#enqueue(text, toAll);
			return;
		}
		if (HARNESSES[this.config.harness].steerByPrompt) {
			// A second prompt steers the running one: the first returns, the second carries the turn on.
			this.#steered(turn, text, toAll);
			turn.track(turn.connection.prompt(turn.session, blocks, (update) => turn.apply(update)));
			return;
		}
		this.#enqueue(text, toAll);
	}

	/** Show a steering message, and send what the agent says next into a new reply below it. */
	#steered(turn: Turn, text: string, toAll: boolean): void {
		const previous = turn.reply;
		previous.status = "done";
		previous.rev++;
		this.#hub.entry(this.config.index, previous, true);
		const user = newEntry({ role: "user", segments: [{ kind: "text", text }], status: "done", toAll, via: "steer" });
		const reply = newEntry({ role: "assistant", segments: [], status: "streaming" });
		this.transcript.entries.push(user, reply);
		turn.reply = reply;
		this.#hub.entry(this.config.index, user, true);
		this.#hub.entry(this.config.index, reply, true);
	}

	async #pump(): Promise<void> {
		if (this.#pumping) return;
		this.#pumping = true;
		try {
			for (let next = this.#queue.shift(); next; next = this.#queue.shift()) await this.#run(next.user, next.text);
		} finally {
			this.#pumping = false;
		}
	}

	async #run(user: Entry, text: string): Promise<void> {
		user.status = "done";
		user.rev++;
		this.#hub.entry(this.config.index, user, true);
		const first = newEntry({ role: "assistant", segments: [], status: "streaming" });
		this.transcript.entries.push(first);
		this.#hub.entry(this.config.index, first, true);
		let turn: Turn | undefined;
		try {
			const session = await this.#getSession();
			const connection = await this.#getConnection();
			turn = new Turn(connection, session, first, (entry) => this.#hub.entry(this.config.index, entry));
			this.#turn = turn;
			this.#setStatus({ state: "ready" });
			turn.track(connection.prompt(session, [{ type: "text", text }], (update) => turn!.apply(update)));
			const stopReason = await turn.settled();
			turn.reply.status = stopReason === "cancelled" ? "cancelled" : "done";
		} catch (error) {
			const reply = turn?.reply ?? first;
			reply.status = "error";
			reply.error = errorMessage(error);
			this.#hub.log(`${this.config.label}: ${reply.error}`);
		} finally {
			if (this.#turn === turn) this.#turn = undefined;
			const reply = turn?.reply ?? first;
			reply.rev++;
			this.#hub.entry(this.config.index, reply, true);
			this.#setStatus({});
			this.#hub.save();
		}
	}

	/** Stop the running turn and drop queued messages. */
	stop(): void {
		for (const { user } of this.#queue.splice(0)) {
			user.status = "cancelled";
			user.rev++;
			this.#hub.entry(this.config.index, user, true);
		}
		if (this.#turn) this.#turn.connection.cancel(this.#turn.session.id);
		this.#setStatus({});
	}

	/** Start a new session; the transcript is cleared. */
	async newSession(): Promise<void> {
		this.stop();
		const previous = this.#session;
		this.#session = (async () => {
			await previous?.catch(() => {});
			const connection = await this.#getConnection();
			const session = await connection.newSession();
			await this.#configure(connection, session);
			return session;
		})();
		this.#session.catch(() => (this.#session = undefined));
		try {
			const session = await this.#session;
			this.transcript.sessionId = session.id;
			this.transcript.entries = [];
			this.#hub.entries(this.config.index);
			this.#hub.save();
		} catch (error) {
			this.#setStatus({ state: "error", message: errorMessage(error) });
		}
	}

	async setModel(model: string): Promise<void> {
		try {
			const session = await this.#getSession();
			const connection = await this.#getConnection();
			const match =
				session.models.find((m) => m.id === model) ??
				session.models.find((m) => m.id.toLowerCase().includes(model.toLowerCase()) || m.name.toLowerCase().includes(model.toLowerCase()));
			if (!match) throw new Error(`${this.config.label} has no model matching "${model}". It offers: ${session.models.map((m) => m.id).join(", ")}`);
			await connection.setModel(session, match.id);
			this.#setStatus({ model: session.currentModel });
			this.#notice(`Model: ${match.name}`);
		} catch (error) {
			this.#notice(errorMessage(error));
		}
	}

	close(): void {
		void this.#connection?.then((connection) => connection.close()).catch(() => {});
	}
}

type Client = { role: "output"; agent: number } | { role: "input" };

export class Hub {
	readonly config: Config;
	readonly #transcripts: Record<string, AgentTranscript>;
	readonly #runners: AgentRunner[];
	readonly #clients = new Map<Socket, Client>();
	readonly #pending = new Map<string, { agent: number; entry: Entry }>();
	#flushTimer: NodeJS.Timeout | undefined;
	#saveTimer: NodeJS.Timeout | undefined;
	#idleTimer: NodeJS.Timeout | undefined;
	#server: Server | undefined;

	constructor(config: Config) {
		this.config = config;
		this.#transcripts = loadTranscripts(statePath(config));
		const callbacks: HubCallbacks = {
			entry: (agent, entry, now) => this.#queueEntry(agent, entry, now),
			entries: (agent) => this.#sendEntries(agent),
			statuses: () => this.#broadcast({ type: "statuses", statuses: this.#statuses() }),
			save: () => this.#scheduleSave(),
			log: (line) => this.log(line),
		};
		this.#runners = config.agents.map((agent) => {
			const key = agentKey(agent.index, agent.harness);
			this.#transcripts[key] ??= { entries: [] };
			return new AgentRunner(agent, this.#transcripts[key]!, config.cwd, config.thinking, callbacks);
		});
	}

	log(line: string): void {
		try {
			appendFileSync(logPath(this.config), `${new Date().toISOString()} ${line}\n`);
		} catch {}
	}

	/** Listen on the config's socket. Resolves false when another hub is already serving it. */
	async listen(): Promise<boolean> {
		const path = socketPath(this.config);
		mkdirSync(dirname(path), { recursive: true });
		mkdirSync(dirname(logPath(this.config)), { recursive: true });
		if (existsSync(path)) {
			try {
				(await connect(path)).destroy();
				return false;
			} catch {
				unlinkSync(path);
			}
		}
		const server = createServer((socket) => this.#accept(socket));
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(path, () => resolve());
		});
		this.#server = server;
		this.log(`hub listening on ${path} for ${this.config.agents.map((a) => a.harness).join(", ")} in ${this.config.cwd}`);
		this.#armIdleExit();
		for (const runner of this.#runners) void runner.start();
		return true;
	}

	#statuses(): AgentStatus[] {
		return this.#runners.map((runner) => runner.status);
	}

	#accept(socket: Socket): void {
		socket.on("error", () => {});
		socket.on("close", () => {
			this.#clients.delete(socket);
			this.#armIdleExit();
		});
		onLines(socket, (message) => this.#onMessage(socket, message as ClientMessage));
	}

	#onMessage(socket: Socket, message: ClientMessage): void {
		const valid = (targets: number[]) => targets.filter((i) => Number.isInteger(i) && i >= 0 && i < this.#runners.length);
		switch (message.type) {
			case "hello": {
				const client: Client = message.role === "output" ? { role: "output", agent: Math.max(0, Math.min(this.#runners.length - 1, message.agent)) } : { role: "input" };
				this.#clients.set(socket, client);
				clearTimeout(this.#idleTimer);
				write(socket, {
					type: "init",
					name: this.config.name,
					cwd: this.config.cwd,
					agents: this.config.agents.map(({ index, label, command, harness }) => ({ index, label, command, harness })),
					statuses: this.#statuses(),
				});
				if (client.role === "output") write(socket, { type: "entries", agent: client.agent, entries: this.#runners[client.agent]!.transcript.entries });
				return;
			}
			case "send": {
				const targets = valid(message.targets);
				if (!message.text.trim() || targets.length === 0) return;
				const toAll = targets.length === this.#runners.length && targets.length > 1;
				for (const i of targets) this.#runners[i]!.send(message.text, toAll, message.interrupt === true);
				this.log(`sent to ${targets.map((i) => this.config.agents[i]!.command).join(", ")}`);
				return;
			}
			case "stop":
				for (const i of valid(message.targets)) this.#runners[i]!.stop();
				return;
			case "new":
				for (const i of valid(message.targets)) void this.#runners[i]!.newSession();
				return;
			case "shutdown":
				this.log("shutdown requested from the input box");
				for (const runner of this.#runners) runner.stop();
				this.#broadcast({ type: "exit" });
				this.shutdown();
				return;
			case "model": {
				const [i] = valid([message.agent]);
				if (i !== undefined) void this.#runners[i]!.setModel(message.model);
				return;
			}
		}
	}

	#queueEntry(agent: number, entry: Entry, now = false): void {
		this.#pending.set(entry.id, { agent, entry });
		if (now) this.#flush();
		else this.#flushTimer ??= setTimeout(() => this.#flush(), ENTRY_THROTTLE_MS);
	}

	#flush(): void {
		clearTimeout(this.#flushTimer);
		this.#flushTimer = undefined;
		for (const { agent, entry } of this.#pending.values()) {
			for (const [socket, client] of this.#clients) if (client.role === "output" && client.agent === agent) write(socket, { type: "entry", agent, entry });
		}
		this.#pending.clear();
	}

	#sendEntries(agent: number): void {
		const entries = this.#runners[agent]!.transcript.entries;
		for (const [socket, client] of this.#clients) if (client.role === "output" && client.agent === agent) write(socket, { type: "entries", agent, entries });
	}

	#broadcast(message: HubMessage): void {
		for (const socket of this.#clients.keys()) write(socket, message);
	}

	#scheduleSave(): void {
		clearTimeout(this.#saveTimer);
		this.#saveTimer = setTimeout(() => this.#save(), 500);
	}

	#save(): void {
		try {
			saveTranscripts(statePath(this.config), this.#transcripts);
		} catch (error) {
			this.log(`could not save transcripts: ${errorMessage(error)}`);
		}
	}

	#busy(): boolean {
		return this.#runners.some((runner) => runner.status.busy || (runner.status.queued ?? 0) > 0);
	}

	#armIdleExit(): void {
		clearTimeout(this.#idleTimer);
		if (this.#clients.size > 0) return;
		this.#idleTimer = setTimeout(() => {
			if (this.#clients.size === 0 && !this.#busy()) this.shutdown();
			else this.#armIdleExit();
		}, IDLE_EXIT_MS);
	}

	shutdown(): void {
		this.log("hub exiting");
		clearTimeout(this.#saveTimer);
		this.#save();
		for (const runner of this.#runners) runner.close();
		this.#server?.close();
		try {
			unlinkSync(socketPath(this.config));
		} catch {}
		setTimeout(() => process.exit(0), 300).unref();
	}
}

export async function runHub(config: Config): Promise<void> {
	const hub = new Hub(config);
	if (!(await hub.listen())) return;
	process.on("SIGTERM", () => hub.shutdown());
	process.on("SIGINT", () => hub.shutdown());
	process.on("uncaughtException", (error) => hub.log(`uncaught: ${error.stack ?? error.message}`));
	process.on("unhandledRejection", (error) => hub.log(`unhandled: ${errorMessage(error)}`));
}
