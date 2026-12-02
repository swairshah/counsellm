// The hub: one background process per config. It owns the conversation and one harness process per model, and the
// panes (one per Rex tab) connect to it over a Unix socket. A message sent from a pane goes to every model with that
// pane's history.

import { appendFileSync, existsSync, mkdirSync, unlinkSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { dirname } from "node:path";
import { AcpConnection, type ContentBlock, type Session } from "./acp.ts";
import { type Config, conversationPath, logPath, type ModelConfig, socketPath } from "./config.ts";
import { appendSegment, Conversation, type MessageNode, nodeText } from "./conversation.ts";
import { closestThinkingLevel, HARNESSES } from "./harnesses.ts";
import { connect, type HubMessage, type ModelStatus, onLines, type PaneMessage, write } from "./protocol.ts";

/** The hub exits this long after the last pane disconnects. */
const IDLE_EXIT_MS = 30_000;
/** Streamed changes to a node are sent to panes at most this often. */
const NODE_THROTTLE_MS = 40;

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** One configured model: its harness process and the ACP sessions it has open. */
class ModelRunner {
	readonly config: ModelConfig;
	readonly #cwd: string;
	readonly #thinking: string;
	readonly #log: (line: string) => void;
	#connection: Promise<AcpConnection> | undefined;
	/** Open sessions, keyed by the id of the last node each one has seen ("root" for an empty conversation). */
	readonly #sessions = new Map<string, Session>();
	#active: { connection: AcpConnection; session: Session } | undefined;
	status: ModelStatus = { state: "starting" };

	constructor(config: ModelConfig, cwd: string, thinking: string, log: (line: string) => void) {
		this.config = config;
		this.#cwd = cwd;
		this.#thinking = config.thinking ?? thinking;
		this.#log = log;
	}

	async #getConnection(): Promise<AcpConnection> {
		const existing = this.#connection && (await this.#connection.catch(() => undefined));
		if (existing?.alive) return existing;
		this.#sessions.clear();
		const started = AcpConnection.start(HARNESSES[this.config.harness], this.#cwd, this.#log);
		this.#connection = started;
		return started;
	}

	/** A new session with the configured model and thinking level. */
	async #newSession(connection: AcpConnection): Promise<Session> {
		const session = await connection.newSession();
		await connection.setModel(session, this.config.model);
		const level = closestThinkingLevel(session.thinking, this.#thinking);
		if (level !== undefined) await connection.setThinking(session, level);
		return session;
	}

	/** Start the harness and open a session ahead of the first message, so configuration errors show up right away. */
	async warm(): Promise<void> {
		try {
			const connection = await this.#getConnection();
			this.#sessions.set("root", await this.#newSession(connection));
			this.status = { state: "ready" };
		} catch (error) {
			this.status = { state: "error", message: errorMessage(error) };
		}
	}

	/** Answer `user` (whose ancestors are `history`), writing the reply into `reply`. */
	async run(history: MessageNode[], user: MessageNode, reply: MessageNode, changed: () => void): Promise<void> {
		const connection = await this.#getConnection();
		const key = user.parent ?? "root";
		let session = this.#sessions.get(key);
		this.#sessions.delete(key);
		const reused = session !== undefined;
		session ??= await this.#newSession(connection);
		this.status = { state: "ready", busy: true };

		const text = reused ? nodeText(user) : transcriptPrompt(history, nodeText(user));
		const prompt: ContentBlock[] = [{ type: "text", text }];
		const tools = new Map<string, number>();
		this.#active = { connection, session };
		let stopReason: string;
		try {
			stopReason = await connection.prompt(session, prompt, (update) => {
				if (update.kind === "text" || update.kind === "thought") appendSegment(reply, update.kind, update.text);
				else if (update.kind === "tool") {
					const at = tools.get(update.toolCallId);
					const failed = update.status === "failed" ? " (failed)" : "";
					if (at === undefined) {
						appendSegment(reply, "tool", `${update.title ?? "tool call"}${failed}`);
						tools.set(update.toolCallId, reply.segments.length - 1);
					} else if (update.title || failed) {
						const segment = reply.segments[at];
						if (segment) segment.text = `${(update.title ?? segment.text.replace(/ \(failed\)$/, "")).split("\n")[0]}${failed}`;
						reply.rev++;
					} else return;
				} else return;
				changed();
			});
		} finally {
			this.#active = undefined;
		}
		reply.status = stopReason === "cancelled" ? "cancelled" : "done";
		// The session has now seen this reply; the next message in this branch only needs to send the new text.
		if (reply.status === "done") this.#sessions.set(reply.id, session);
	}

	cancel(): void {
		if (this.#active) this.#active.connection.cancel(this.#active.session.id);
	}

	close(): void {
		void this.#connection?.then((connection) => connection.close()).catch(() => {});
	}
}

/** The first prompt of a fresh session: the conversation so far, then the new message. */
function transcriptPrompt(history: MessageNode[], latest: string): string {
	if (history.length === 0) return latest;
	const turns = history
		.map((node) => (node.role === "user" ? `<user>\n${nodeText(node)}\n</user>` : `<assistant>\n${nodeText(node)}\n</assistant>`))
		.join("\n\n");
	return `This conversation started elsewhere (possibly with another assistant). Here it is so far:\n\n${turns}\n\nNow respond to my latest message:\n\n${latest}`;
}

export class Hub {
	readonly config: Config;
	readonly #conversation: Conversation;
	readonly #runners: ModelRunner[];
	readonly #panes = new Map<Socket, number>();
	readonly #pendingNodes = new Map<string, MessageNode>();
	#flushTimer: NodeJS.Timeout | undefined;
	#saveTimer: NodeJS.Timeout | undefined;
	#idleTimer: NodeJS.Timeout | undefined;
	#server: Server | undefined;

	constructor(config: Config) {
		this.config = config;
		this.#conversation = Conversation.load(conversationPath(config), config.models.length);
		this.#runners = config.models.map((model) => new ModelRunner(model, config.cwd, config.thinking, (line) => this.log(line)));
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
		this.log(`hub listening on ${path} for ${this.config.models.map((m) => `${m.harness}:${m.model}`).join(", ")}`);
		this.#armIdleExit();
		for (const runner of this.#runners) void runner.warm().then(() => this.#broadcastStatuses());
		return true;
	}

	#statuses(): ModelStatus[] {
		return this.#runners.map((runner) => runner.status);
	}

	#accept(socket: Socket): void {
		socket.on("error", () => {});
		socket.on("close", () => {
			this.#panes.delete(socket);
			this.#armIdleExit();
		});
		onLines(socket, (message) => this.#onPaneMessage(socket, message as PaneMessage));
	}

	#onPaneMessage(socket: Socket, message: PaneMessage): void {
		if (message.type === "hello") {
			const index = Math.max(0, Math.min(this.config.models.length - 1, message.index));
			this.#panes.set(socket, index);
			clearTimeout(this.#idleTimer);
			write(socket, {
				type: "init",
				name: this.config.name,
				cwd: this.config.cwd,
				models: this.config.models.map(({ index, label, harness, model }) => ({ index, label, harness, model })),
				thread: this.#conversation.thread(index),
				statuses: this.#statuses(),
			});
			return;
		}
		const index = this.#panes.get(socket);
		if (index === undefined) return;
		switch (message.type) {
			case "send":
				this.#send(index, socket, message.text);
				return;
			case "stop":
				for (const runner of this.#runners) runner.cancel();
				return;
			case "new":
				if (this.#busy()) {
					write(socket, { type: "notice", level: "error", text: "Wait for the replies to finish, or /stop them first." });
					return;
				}
				this.#conversation.reset();
				this.#broadcastThreads();
				this.#scheduleSave();
				return;
		}
	}

	#busy(): boolean {
		for (const node of this.#conversation.nodes.values()) if (node.status === "streaming") return true;
		return false;
	}

	/** Send `text` to every model, continuing the thread of the pane it was typed in. */
	#send(from: number, socket: Socket, text: string): void {
		if (!text.trim()) return;
		if (this.#busy()) {
			write(socket, { type: "notice", level: "error", text: "Still answering. Wait for the replies, or /stop them." });
			return;
		}
		const conversation = this.#conversation;
		const parent = conversation.heads[from] ?? null;
		const history = conversation.path(parent);
		const user = conversation.add({ parent, role: "user", segments: [{ kind: "text", text }], status: "done", sentFrom: from });
		const replies = this.#runners.map((runner) => {
			const reply = conversation.add({ parent: user.id, role: "assistant", segments: [], status: "streaming", model: runner.config.index, modelLabel: runner.config.label });
			conversation.heads[runner.config.index] = reply.id;
			return reply;
		});
		this.log(`message from tab ${from + 1} (${history.length} earlier messages) to ${replies.length} models`);
		this.#broadcastThreads();
		queueMicrotask(() => this.#broadcastStatuses());
		this.#scheduleSave();

		this.#runners.forEach((runner, i) => {
			const reply = replies[i]!;
			const changed = () => this.#queueNode(reply);
			runner.status = { ...runner.status, busy: true };
			runner
				.run(history, user, reply, changed)
				.catch((error: unknown) => {
					reply.status = "error";
					reply.error = errorMessage(error);
					reply.rev++;
					this.log(`${runner.config.label}: ${reply.error}`);
				})
				.finally(() => {
					runner.status = { ...runner.status, busy: false };
					reply.rev++;
					this.#queueNode(reply, true);
					this.#broadcastStatuses();
					this.#scheduleSave();
				});
		});
	}

	#queueNode(node: MessageNode, now = false): void {
		this.#pendingNodes.set(node.id, node);
		if (now) {
			this.#flushNodes();
			return;
		}
		this.#flushTimer ??= setTimeout(() => this.#flushNodes(), NODE_THROTTLE_MS);
	}

	#flushNodes(): void {
		clearTimeout(this.#flushTimer);
		this.#flushTimer = undefined;
		for (const node of this.#pendingNodes.values()) this.#broadcast({ type: "node", node });
		this.#pendingNodes.clear();
	}

	#broadcast(message: HubMessage): void {
		for (const socket of this.#panes.keys()) write(socket, message);
	}

	#broadcastThreads(): void {
		for (const [socket, index] of this.#panes) write(socket, { type: "thread", thread: this.#conversation.thread(index) });
	}

	#broadcastStatuses(): void {
		this.#broadcast({ type: "statuses", statuses: this.#statuses() });
	}

	#scheduleSave(): void {
		clearTimeout(this.#saveTimer);
		this.#saveTimer = setTimeout(() => this.#save(), 500);
	}

	#save(): void {
		try {
			this.#conversation.save(conversationPath(this.config));
		} catch (error) {
			this.log(`could not save the conversation: ${errorMessage(error)}`);
		}
	}

	#armIdleExit(): void {
		clearTimeout(this.#idleTimer);
		if (this.#panes.size > 0) return;
		this.#idleTimer = setTimeout(() => {
			if (this.#panes.size === 0 && !this.#busy()) this.shutdown();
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
