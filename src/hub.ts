// The hub: one background process per config. It owns the conversation and calls the models through pi, and the
// panes (one per model, side by side in a Rex tab) connect to it over a Unix socket. A message sent from a pane goes
// to every model with that pane's history.

import { appendFileSync, existsSync, mkdirSync, unlinkSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { dirname } from "node:path";
import { type Config, conversationPath, logPath, type ModelConfig, socketPath } from "./config.ts";
import { appendSegment, Conversation, type MessageNode, nodeText } from "./conversation.ts";
import { assistantTextMessage, type PiMessage, resolveModel, runTurn, type Turn } from "./models.ts";
import { connect, type HubMessage, type ModelStatus, onLines, type PaneMessage, write } from "./protocol.ts";

/** The hub exits this long after the last pane disconnects. */
const IDLE_EXIT_MS = 30_000;
/** Streamed changes to a node are sent to panes at most this often. */
const NODE_THROTTLE_MS = 40;

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * The history a model is sent, as Chorus does it: the user messages and the chosen replies on the path, with every
 * reply an ordinary assistant turn (including its tool calls and results), whichever model wrote it.
 */
function historyMessages(path: MessageNode[]): PiMessage[] {
	const out: PiMessage[] = [];
	for (const node of path) {
		if (node.role === "user") out.push({ role: "user", content: [{ type: "text", text: nodeText(node) }], timestamp: node.at });
		else if (node.status === "done" && node.messages?.length) out.push(...node.messages);
		else out.push(assistantTextMessage(nodeText(node) || "(no reply)", node.at, node.by));
	}
	return out;
}

/** One configured model. */
class ModelRunner {
	readonly config: ModelConfig;
	readonly #hub: Config;
	#turn: Turn | undefined;
	status: ModelStatus = { state: "starting" };

	constructor(config: ModelConfig, hub: Config) {
		this.config = config;
		this.#hub = hub;
	}

	/** Check the model exists and pi can sign in to it, so configuration errors show up before the first message. */
	async check(): Promise<void> {
		try {
			await resolveModel(this.config.model);
			this.status = { state: "ready" };
		} catch (error) {
			this.status = { state: "error", message: errorMessage(error) };
		}
	}

	/** Answer `text` after `history`, writing the reply into `reply`. */
	async run(history: PiMessage[], text: string, reply: MessageNode, changed: () => void): Promise<void> {
		const model = await resolveModel(this.config.model);
		reply.by = { api: model.api, provider: model.provider, model: model.id };
		const tools = new Map<string, number>();
		const turn = runTurn({
			model,
			thinking: this.config.thinking ?? this.#hub.thinking,
			tools: this.#hub.tools,
			cwd: this.#hub.cwd,
			systemPrompt: this.#hub.systemPrompt,
			history,
			text,
			onEvent: (event) => {
				if (event.kind === "text" || event.kind === "thought") appendSegment(reply, event.kind, event.text);
				else if (event.kind === "tool-start") {
					appendSegment(reply, "tool", event.title);
					tools.set(event.toolCallId, reply.segments.length - 1);
				} else if (event.kind === "tool-end") {
					const segment = reply.segments[tools.get(event.toolCallId) ?? -1];
					if (!segment || !event.failed) return;
					segment.text += " (failed)";
					reply.rev++;
				}
				changed();
			},
		});
		this.#turn = turn;
		try {
			const result = await turn.result;
			reply.messages = result.messages;
			reply.status = result.status;
			if (result.error) reply.error = result.error;
		} finally {
			this.#turn = undefined;
		}
	}

	cancel(): void {
		this.#turn?.abort();
	}
}

/** What panes need of a node: everything but the model transcript. */
function paneView(node: MessageNode): MessageNode {
	const { messages: _messages, ...view } = node;
	return view;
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
		this.#runners = config.models.map((model) => new ModelRunner(model, config));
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
		this.log(`hub listening on ${path} for ${this.config.models.map((m) => m.model).join(", ")}`);
		this.#armIdleExit();
		for (const runner of this.#runners) void runner.check().then(() => this.#broadcastStatuses());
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
				models: this.config.models.map(({ index, label, model }) => ({ index, label, model })),
				thread: this.#conversation.thread(index).map(paneView),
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
		const history = historyMessages(conversation.path(parent));
		const user = conversation.add({ parent, role: "user", segments: [{ kind: "text", text }], status: "done", sentFrom: from });
		const replies = this.#runners.map((runner) => {
			const reply = conversation.add({ parent: user.id, role: "assistant", segments: [], status: "streaming", model: runner.config.index, modelLabel: runner.config.label });
			conversation.heads[runner.config.index] = reply.id;
			return reply;
		});
		this.log(`message from pane ${from + 1} (${history.length} earlier messages) to ${replies.length} models`);
		this.#broadcastThreads();
		queueMicrotask(() => this.#broadcastStatuses());
		this.#scheduleSave();

		this.#runners.forEach((runner, i) => {
			const reply = replies[i]!;
			const changed = () => this.#queueNode(reply);
			runner.status = { ...runner.status, busy: true };
			runner
				.run(history, text, reply, changed)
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
		for (const node of this.#pendingNodes.values()) this.#broadcast({ type: "node", node: paneView(node) });
		this.#pendingNodes.clear();
	}

	#broadcast(message: HubMessage): void {
		for (const socket of this.#panes.keys()) write(socket, message);
	}

	#broadcastThreads(): void {
		for (const [socket, index] of this.#panes) write(socket, { type: "thread", thread: this.#conversation.thread(index).map(paneView) });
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
		for (const runner of this.#runners) runner.cancel();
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
