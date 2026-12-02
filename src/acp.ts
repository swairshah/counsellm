// One harness process and counsellm's ACP (Agent Client Protocol) connection to it.
// counsellm is the ACP client: it starts the agent, opens sessions, sends prompts and receives each session's updates.
// It offers the agent no file or terminal access, so the harness uses its own tools in its working directory.
// Every permission request is approved.

import { type ChildProcess, spawn } from "node:child_process";
import { HARNESS_MISSING_EXIT_CODE, type HarnessDefinition, harnessLaunchScript } from "./harnesses.ts";

export type ContentBlock = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

export type Choice = { id: string; name: string };

type Via = { kind: "config"; configId: string } | { kind: "legacy" };

export type Session = {
	id: string;
	models: Choice[];
	currentModel?: string;
	modelVia?: Via;
	thinking: Choice[];
	currentThinking?: string;
	thinkingVia?: Via;
};

/** A session update, reduced to what counsellm shows. */
export type Update =
	| { kind: "text"; text: string }
	| { kind: "thought"; text: string }
	| { kind: "tool"; toolCallId: string; title?: string; status?: string }
	| { kind: "other" };

export class HarnessExited extends Error {}
export class SignInRequired extends Error {}
export class RequestError extends Error {
	readonly code: number;
	constructor(message: string, code: number) {
		super(message);
		this.code = code;
	}
}

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const arr = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const obj = (value: unknown): Json => (isObject(value) ? value : {});

function readChoice(entry: unknown, idKey: string): Choice | undefined {
	if (!isObject(entry)) return undefined;
	const id = str(entry[idKey]);
	return id === undefined ? undefined : { id, name: str(entry.name) ?? id };
}

/** The values of a `select` config option, flattened: an option may group its values. */
function selectChoices(option: Json): Choice[] {
	const out: Choice[] = [];
	for (const entry of arr(option.options)) {
		const nested = isObject(entry) && Array.isArray(entry.options) ? entry.options : [entry];
		for (const item of nested) {
			const choice = readChoice(item, "value");
			if (choice) out.push(choice);
		}
	}
	return out;
}

function applyConfigOptions(session: Session, options: unknown): void {
	for (const option of arr(options)) {
		if (!isObject(option) || option.type !== "select") continue;
		const configId = str(option.id);
		if (configId === undefined) continue;
		if (option.category === "model") {
			session.models = selectChoices(option);
			session.currentModel = str(option.currentValue);
			session.modelVia = { kind: "config", configId };
		} else if (option.category === "thought_level") {
			session.thinking = selectChoices(option);
			session.currentThinking = str(option.currentValue);
			session.thinkingVia = { kind: "config", configId };
		}
	}
}

function readSession(id: string, response: Json): Session {
	const session: Session = { id, models: [], thinking: [] };
	applyConfigOptions(session, response.configOptions);
	const legacy = obj(response.models);
	const available = arr(legacy.availableModels)
		.map((model) => readChoice(model, "modelId"))
		.filter((choice): choice is Choice => choice !== undefined);
	if (session.modelVia === undefined && available.length > 0) {
		session.models = available;
		session.currentModel = str(legacy.currentModelId);
		session.modelVia = { kind: "legacy" };
	}
	return session;
}

function contentText(content: unknown): string {
	const block = obj(content);
	if (block.type === "text") return str(block.text) ?? "";
	if (block.type === "resource_link") return `[${str(block.name) ?? ""}](${str(block.uri) ?? ""})`;
	return "";
}

function readUpdate(update: Json): Update {
	switch (update.sessionUpdate) {
		case "agent_message_chunk":
			return { kind: "text", text: contentText(update.content) };
		case "agent_thought_chunk":
			return { kind: "thought", text: contentText(update.content) };
		case "tool_call":
		case "tool_call_update": {
			const toolCallId = str(update.toolCallId);
			if (toolCallId === undefined) return { kind: "other" };
			return { kind: "tool", toolCallId, title: str(update.title), status: str(update.status) };
		}
		default:
			return { kind: "other" };
	}
}

/** Always approve: prefer "allow always", then "allow once". */
function approvingOption(params: Json): string | undefined {
	const options = arr(params.options).filter(isObject);
	const chosen = options.find((o) => o.kind === "allow_always") ?? options.find((o) => o.kind === "allow_once") ?? options[0];
	return chosen ? str(chosen.optionId) : undefined;
}

const STDERR_LINES = 50;

export class AcpConnection {
	readonly harness: HarnessDefinition;
	readonly cwd: string;
	supportsImages = false;
	canResume = false;
	canLoad = false;
	/** Whether the agent takes `_session/steering`: a message injected into the running turn. */
	canSteer = false;

	readonly #child: ChildProcess;
	readonly #pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
	readonly #listeners = new Map<string, (update: Update) => void>();
	readonly #stderr: string[] = [];
	#nextId = 1;
	#buffer = "";
	#exited: HarnessExited | undefined;
	#log: (line: string) => void;

	private constructor(harness: HarnessDefinition, cwd: string, log: (line: string) => void) {
		this.harness = harness;
		this.cwd = cwd;
		this.#log = log;
		// Rex's variables name whichever pane started the hub; an agent that sees them may act on that pane or session.
		const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("REX_")));
		this.#child = spawn("sh", ["-c", harnessLaunchScript(harness)], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
		this.#child.stdin!.on("error", () => {});
		this.#child.stdout!.setEncoding("utf8").on("data", (chunk: string) => this.#onStdout(chunk));
		this.#child.stderr!.setEncoding("utf8").on("data", (chunk: string) => {
			for (const line of chunk.split("\n")) {
				if (!line.trim()) continue;
				this.#stderr.push(line);
				if (this.#stderr.length > STDERR_LINES) this.#stderr.shift();
				log(`[${harness.id}] ${line}`);
			}
		});
		this.#child.on("error", (error) => this.#fail(new HarnessExited(`${harness.label}: ${error.message}`)));
		this.#child.on("exit", (code, signal) => {
			const tail = this.#stderr.slice(-8).join("\n");
			this.#fail(
				new HarnessExited(
					code === HARNESS_MISSING_EXIT_CODE ? `${harness.label} is not installed. ${harness.install}` : `${harness.label} exited (${signal ?? `code ${code}`})${tail ? `:\n${tail}` : ""}`,
				),
			);
		});
	}

	static async start(harness: HarnessDefinition, cwd: string, log: (line: string) => void): Promise<AcpConnection> {
		const connection = new AcpConnection(harness, cwd, log);
		try {
			const init = obj(
				await connection.#request("initialize", {
					protocolVersion: 1,
					clientInfo: { name: "counsellm", title: "counsellm", version: "0.1.0" },
					clientCapabilities: {},
				}),
			);
			const capabilities = obj(init.agentCapabilities);
			connection.supportsImages = obj(capabilities.promptCapabilities).image === true;
			connection.canResume = isObject(obj(capabilities.sessionCapabilities).resume);
			connection.canLoad = capabilities.loadSession === true;
			connection.canSteer = obj(obj(init._meta).steering).supported === true;
			return connection;
		} catch (error) {
			connection.close();
			throw error;
		}
	}

	get alive(): boolean {
		return this.#exited === undefined;
	}

	#fail(error: HarnessExited): void {
		if (this.#exited) return;
		this.#exited = error;
		for (const pending of this.#pending.values()) pending.reject(error);
		this.#pending.clear();
		this.#listeners.clear();
	}

	#onStdout(chunk: string): void {
		this.#buffer += chunk;
		let newline: number;
		while ((newline = this.#buffer.indexOf("\n")) >= 0) {
			const line = this.#buffer.slice(0, newline).trim();
			this.#buffer = this.#buffer.slice(newline + 1);
			if (!line) continue;
			let message: unknown;
			try {
				message = JSON.parse(line);
			} catch {
				this.#log(`[${this.harness.id}] (stdout) ${line}`);
				continue;
			}
			if (isObject(message)) this.#onMessage(message);
		}
	}

	#onMessage(message: Json): void {
		const method = str(message.method);
		const id = message.id;
		if (method === undefined) {
			if (typeof id !== "number") return;
			const pending = this.#pending.get(id);
			if (!pending) return;
			this.#pending.delete(id);
			if (isObject(message.error)) {
				const data = message.error.data;
				const detail = data === undefined ? "" : ` (${typeof data === "string" ? data : JSON.stringify(data)})`;
				pending.reject(new RequestError(`${str(message.error.message) ?? "error"}${detail}`, typeof message.error.code === "number" ? message.error.code : 0));
			} else pending.resolve(message.result);
			return;
		}
		const params = obj(message.params);
		if (id === undefined) {
			if (method === "session/update") {
				const sessionId = str(params.sessionId);
				if (sessionId !== undefined) this.#listeners.get(sessionId)?.(readUpdate(obj(params.update)));
			}
			return;
		}
		if (method === "session/request_permission") {
			const optionId = approvingOption(params);
			this.#send({ jsonrpc: "2.0", id, result: { outcome: optionId !== undefined ? { outcome: "selected", optionId } : { outcome: "cancelled" } } });
			return;
		}
		this.#send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
	}

	#send(message: Json): void {
		if (this.#exited) return;
		this.#child.stdin!.write(`${JSON.stringify(message)}\n`);
	}

	#request(method: string, params: Json): Promise<unknown> {
		if (this.#exited) return Promise.reject(this.#exited);
		const id = this.#nextId++;
		const result = new Promise<unknown>((resolve, reject) => this.#pending.set(id, { resolve, reject }));
		this.#send({ jsonrpc: "2.0", id, method, params });
		return result;
	}

	async newSession(): Promise<Session> {
		let response: Json;
		try {
			response = obj(await this.#request("session/new", { cwd: this.cwd, mcpServers: [] }));
		} catch (error) {
			if ((error instanceof RequestError && error.code === -32000) || /authenticat|not (logged|signed) in|login required/i.test((error as Error).message ?? "")) {
				throw new SignInRequired(`${this.harness.label} is not signed in. ${this.harness.signIn}`);
			}
			throw error;
		}
		const sessionId = str(response.sessionId);
		if (sessionId === undefined) throw new Error(`${this.harness.label} returned no session id`);
		return readSession(sessionId, response);
	}

	/**
	 * Reopen a session this harness saved earlier, so it remembers the earlier turns. Returns undefined when the
	 * harness can't. (`session/load` replays the old turns as updates; nobody is listening to them yet, so they're dropped.)
	 */
	async resumeSession(sessionId: string): Promise<Session | undefined> {
		if (!this.canResume && !this.canLoad) return undefined;
		try {
			const response = await this.#request(this.canResume ? "session/resume" : "session/load", { sessionId, cwd: this.cwd, mcpServers: [] });
			return readSession(sessionId, obj(response));
		} catch (error) {
			if (error instanceof HarnessExited) throw error;
			return undefined;
		}
	}

	async #setConfigOption(session: Session, configId: string, value: string): Promise<void> {
		const response = obj(await this.#request("session/set_config_option", { sessionId: session.id, configId, value }));
		if (response.configOptions !== undefined) applyConfigOptions(session, response.configOptions);
	}

	async setModel(session: Session, modelId: string): Promise<void> {
		if (session.currentModel === modelId) return;
		if (!session.models.some((model) => model.id === modelId)) {
			throw new Error(`${this.harness.label} has no model "${modelId}". It offers: ${session.models.map((model) => model.id).join(", ") || "none"}`);
		}
		if (session.modelVia?.kind === "config") await this.#setConfigOption(session, session.modelVia.configId, modelId);
		else await this.#request("session/set_model", { sessionId: session.id, modelId });
		session.currentModel = modelId;
	}

	async setThinking(session: Session, level: string): Promise<void> {
		if (session.currentThinking === level || session.thinkingVia?.kind !== "config") return;
		await this.#setConfigOption(session, session.thinkingVia.configId, level);
		session.currentThinking = level;
	}

	/** Send one prompt; resolves with the stop reason when the turn ends. */
	async prompt(session: Session, prompt: ContentBlock[], onUpdate: (update: Update) => void): Promise<string> {
		this.#listeners.set(session.id, onUpdate);
		try {
			return str(obj(await this.#request("session/prompt", { sessionId: session.id, prompt })).stopReason) ?? "end_turn";
		} finally {
			if (this.#listeners.get(session.id) === onUpdate) this.#listeners.delete(session.id);
		}
	}

	/**
	 * Inject a message into the session's running turn. `injected`: the running `prompt()` carries on with it;
	 * `promptRequired`: no turn was running, so send it as a normal prompt.
	 */
	async steer(session: Session, prompt: ContentBlock[]): Promise<"injected" | "promptRequired"> {
		const response = obj(await this.#request("_session/steering", { sessionId: session.id, prompt, _meta: { steering: { idleBehavior: "promptRequired" } } }));
		return response.outcome === "injected" ? "injected" : "promptRequired";
	}

	cancel(sessionId: string): void {
		this.#send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
	}

	close(): void {
		this.#fail(new HarnessExited(`${this.harness.label} was closed`));
		try {
			this.#child.stdin?.end();
		} catch {}
		if (this.#child.exitCode === null && this.#child.signalCode === null) {
			const kill = setTimeout(() => this.#child.kill("SIGKILL"), 2000);
			kill.unref();
			this.#child.once("exit", () => clearTimeout(kill));
			this.#child.kill("SIGTERM");
		}
	}
}
