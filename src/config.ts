// paralrex's configuration: one TOML file naming up to three models, each one any model pi can use.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { parse } from "smol-toml";

export const MAX_MODELS = 3;

export type ModelConfig = {
	/** Position in the config, which is also the tab's position. */
	index: number;
	/** A pi model as `provider/model-id`, such as `anthropic/claude-opus-4-5`. */
	model: string;
	/** The tab title. */
	label: string;
	/** Overrides the top-level thinking level for this model. */
	thinking?: string;
};

export type Config = {
	/** The config file's absolute path. */
	path: string;
	/** Names the Rex session and the saved conversation. */
	name: string;
	/** The working directory for the models' tools (when `tools` are enabled). */
	cwd: string;
	thinking: string;
	/** pi tools the models may use in `cwd`, such as read, bash, edit, write. Empty for plain chat. */
	tools: string[];
	systemPrompt: string;
	models: ModelConfig[];
};

export const DEFAULT_SYSTEM_PROMPT = "You are a helpful assistant. Answer clearly and concisely; use Markdown when it helps.";

export const DEFAULT_CONFIG_PATHS = [join(process.cwd(), "paralrex.toml"), join(homedir(), ".config", "paralrex", "config.toml")];

export function findConfigPath(explicit?: string): string {
	if (explicit) return resolve(explicit);
	const found = DEFAULT_CONFIG_PATHS.find((path) => existsSync(path));
	if (!found) throw new Error(`no config found. Create one of:\n  ${DEFAULT_CONFIG_PATHS.join("\n  ")}\n(see paralrex.example.toml), or pass --config FILE`);
	return found;
}

function expandHome(path: string): string {
	return path === "~" ? homedir() : path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

function optionalString(table: Record<string, unknown>, key: string, where: string): string | undefined {
	const value = table[key];
	if (value === undefined) return undefined;
	if (typeof value !== "string" || !value.trim()) throw new Error(`${where}: "${key}" must be a non-empty string`);
	return value.trim();
}

export function loadConfig(explicitPath?: string): Config {
	const path = findConfigPath(explicitPath);
	let data: Record<string, unknown>;
	try {
		data = parse(readFileSync(path, "utf8"));
	} catch (error) {
		throw new Error(`${path}: ${(error as Error).message}`);
	}

	const name = optionalString(data, "name", path) ?? "paralrex";
	if (!/^[A-Za-z0-9_.-]{1,64}$/.test(name)) throw new Error(`${path}: "name" may only contain letters, digits, ".", "_" and "-"`);
	const cwdSetting = optionalString(data, "cwd", path);
	const cwd = cwdSetting ? resolve(dirname(path), expandHome(cwdSetting)) : dirname(path);
	if (!existsSync(cwd)) throw new Error(`${path}: cwd ${cwd} does not exist`);
	const thinking = optionalString(data, "thinking", path) ?? "medium";
	const tools = data.tools ?? [];
	if (!Array.isArray(tools) || tools.some((tool) => typeof tool !== "string")) throw new Error(`${path}: "tools" must be a list of pi tool names, such as ["read", "bash"]`);
	const systemPrompt = optionalString(data, "system_prompt", path) ?? DEFAULT_SYSTEM_PROMPT;

	const rawModels = data.model ?? data.models;
	if (!Array.isArray(rawModels) || rawModels.length === 0) throw new Error(`${path}: add at least one [[model]] table`);
	if (rawModels.length > MAX_MODELS) throw new Error(`${path}: at most ${MAX_MODELS} models are supported (found ${rawModels.length})`);

	const models = rawModels.map((raw, index): ModelConfig => {
		const where = `${path}: model ${index + 1}`;
		if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error(`${where} must be a table`);
		const table = raw as Record<string, unknown>;
		const model = optionalString(table, "model", where);
		if (!model || !model.includes("/")) throw new Error(`${where}: "model" must be provider/model-id, such as anthropic/claude-opus-4-5 (run \`paralrex models\`)`);
		return {
			index,
			model,
			label: optionalString(table, "label", where) ?? model.slice(model.indexOf("/") + 1),
			thinking: optionalString(table, "thinking", where),
		};
	});
	return { path, name, cwd: isAbsolute(cwd) ? cwd : resolve(cwd), thinking, tools: tools as string[], systemPrompt, models };
}

/** Where paralrex keeps its socket, logs and saved conversations. */
export function stateDir(): string {
	return process.env.PARALREX_HOME ?? join(homedir(), ".paralrex");
}

export function socketPath(config: Config): string {
	return join(stateDir(), "run", `${config.name}.sock`);
}

export function conversationPath(config: Config): string {
	return join(stateDir(), "conversations", `${config.name}.json`);
}

export function logPath(config: Config): string {
	return join(stateDir(), "logs", `${config.name}.log`);
}
