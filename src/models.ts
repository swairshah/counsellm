// Calling models through pi's SDK. Every model pi can use (with its logins in ~/.pi/agent/auth.json and any custom
// models in ~/.pi/agent/models.json) can be configured here.
//
// Like Chorus, every turn is stateless: each model gets a fresh in-memory pi session seeded with the chosen history,
// where earlier replies are ordinary assistant messages, whichever model wrote them.

import { join } from "node:path";
import {
	createAgentSession,
	createExtensionRuntime,
	ModelRuntime,
	type ResourceLoader,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { stateDir } from "./config.ts";

/** pi-ai's transcript message (user, assistant or tool result), kept as plain JSON in the conversation file. */
export type PiMessage = Record<string, unknown> & { role: string };

type Model = NonNullable<ReturnType<ModelRuntime["getModel"]>>;
type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";

let runtime: Promise<ModelRuntime> | undefined;

/** pi's model catalog and credentials, shared with the pi CLI. */
export function modelRuntime(): Promise<ModelRuntime> {
	runtime ??= ModelRuntime.create();
	return runtime;
}

/** Split `provider/model-id`. The id itself may contain slashes (openrouter/anthropic/claude-…). */
function splitSpec(spec: string): [string, string] | undefined {
	const slash = spec.indexOf("/");
	return slash > 0 ? [spec.slice(0, slash), spec.slice(slash + 1)] : undefined;
}

/** Find a configured model, and check pi has credentials for it. */
export async function resolveModel(spec: string): Promise<Model> {
	const models = await modelRuntime();
	const parts = splitSpec(spec);
	const model = parts ? models.getModel(parts[0], parts[1]) : undefined;
	if (!model) {
		const wanted = spec.toLowerCase();
		const similar = (await models.getAvailable())
			.map((m) => `${m.provider}/${m.id}`)
			.filter((id) => id.toLowerCase().includes(wanted.split("/").at(-1) ?? wanted))
			.slice(0, 8);
		throw new Error(`pi has no model "${spec}" (use provider/model-id).${similar.length ? ` Did you mean: ${similar.join(", ")}?` : " Run `paralrex models` to list them."}`);
	}
	const available = await models.getAvailable(model.provider);
	if (!available.some((m) => m.id === model.id)) throw new Error(`pi has no credentials for ${model.provider}. Run \`pi\` and /login, or set its API key.`);
	return model;
}

export async function listModels(filter?: string): Promise<string[]> {
	const models = await (await modelRuntime()).getAvailable();
	const wanted = filter?.toLowerCase();
	return models.map((m) => `${m.provider}/${m.id}`).filter((id) => !wanted || id.toLowerCase().includes(wanted));
}

function emptyResources(systemPrompt: string): ResourceLoader {
	return {
		getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
		getSkills: () => ({ skills: [], diagnostics: [] }),
		getPrompts: () => ({ prompts: [], diagnostics: [] }),
		getThemes: () => ({ themes: [], diagnostics: [] }),
		getAgentsFiles: () => ({ agentsFiles: [] }),
		getSystemPrompt: () => systemPrompt,
		getSystemPromptSource: () => undefined,
		getAppendSystemPrompt: () => [],
		getAppendSystemPromptSources: () => [],
		extendResources: () => {},
		reload: async () => {},
	};
}

const ZERO_USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

export function userMessage(text: string, at: number): PiMessage {
	return { role: "user", content: [{ type: "text", text }], timestamp: at };
}

/** A plain assistant message, for replies that have no transcript of their own (failed or stopped ones). */
export function assistantTextMessage(text: string, at: number, by?: { api?: string; provider?: string; model?: string }): PiMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: by?.api ?? "anthropic-messages",
		provider: by?.provider ?? "unknown",
		model: by?.model ?? "unknown",
		usage: ZERO_USAGE,
		stopReason: "stop",
		timestamp: at,
	};
}

export type TurnEvent =
	| { kind: "text" | "thought"; text: string }
	| { kind: "tool-start"; toolCallId: string; title: string }
	| { kind: "tool-end"; toolCallId: string; failed: boolean };

export type TurnResult = { status: "done" | "cancelled" | "error"; error?: string; messages: PiMessage[] };

export type Turn = { result: Promise<TurnResult>; abort: () => void };

function toolTitle(name: string, args: unknown): string {
	const a = (typeof args === "object" && args !== null ? args : {}) as Record<string, unknown>;
	const detail = a.command ?? a.path ?? a.file_path ?? a.pattern ?? a.url ?? a.query;
	return typeof detail === "string" ? `${name} ${detail.split("\n")[0]!.slice(0, 120)}` : name;
}

/**
 * Run one model on `history` plus a new user message, in a fresh in-memory pi session.
 * Returns the messages the model produced (its replies, tool calls and tool results).
 */
export function runTurn(options: {
	model: Model;
	thinking: string;
	tools: string[];
	cwd: string;
	systemPrompt: string;
	history: PiMessage[];
	text: string;
	onEvent: (event: TurnEvent) => void;
}): Turn {
	let abort = () => {};
	let aborted = false;
	const result = (async (): Promise<TurnResult> => {
		const sessionManager = SessionManager.inMemory(options.cwd);
		for (const message of options.history) sessionManager.appendMessage(message as never);
		const { session } = await createAgentSession({
			cwd: options.cwd,
			agentDir: join(stateDir(), "pi-agent"),
			model: options.model,
			thinkingLevel: options.thinking as ThinkingLevel,
			modelRuntime: await modelRuntime(),
			resourceLoader: emptyResources(options.systemPrompt),
			...(options.tools.length ? { tools: options.tools } : { noTools: "all" as const }),
			sessionManager,
			settingsManager: SettingsManager.inMemory({ compaction: { enabled: false } }),
		});
		abort = () => void session.abort();
		if (aborted) abort();
		const before = session.messages.length;
		const unsubscribe = session.subscribe((event) => {
			if (event.type === "message_update") {
				const update = event.assistantMessageEvent;
				if (update.type === "text_delta") options.onEvent({ kind: "text", text: update.delta });
				else if (update.type === "thinking_delta") options.onEvent({ kind: "thought", text: update.delta });
			} else if (event.type === "tool_execution_start") {
				options.onEvent({ kind: "tool-start", toolCallId: event.toolCallId, title: toolTitle(event.toolName, event.args) });
			} else if (event.type === "tool_execution_end") {
				options.onEvent({ kind: "tool-end", toolCallId: event.toolCallId, failed: event.isError });
			}
		});
		try {
			await session.prompt(options.text);
		} finally {
			unsubscribe();
		}
		// what this turn added: the user message, then the model's messages (minus pi's system entries)
		const added = (session.messages.slice(before) as unknown as PiMessage[]).filter((m) => m.role !== "system");
		const produced = added.slice(added.findIndex((m) => m.role === "user") + 1);
		session.dispose();
		const last = [...produced].reverse().find((m) => m.role === "assistant");
		const stopReason = last?.stopReason;
		if (aborted || stopReason === "aborted") return { status: "cancelled", messages: produced };
		if (stopReason === "error") return { status: "error", error: String(last?.errorMessage ?? "the model failed"), messages: produced };
		return { status: "done", messages: produced };
	})();
	return {
		result,
		abort: () => {
			aborted = true;
			abort();
		},
	};
}
