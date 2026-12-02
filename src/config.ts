// counsellm's configuration: one TOML file naming the harnesses to drive (up to four) and the project they work on.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parse } from "smol-toml";
import { HARNESS_IDS, HARNESSES, isHarnessId, type HarnessId } from "./harnesses.ts";

export const MAX_AGENTS = 4;

export type AgentConfig = {
	/** Position in the config, which is also the pane's position. */
	index: number;
	harness: HarnessId;
	/** The harness's own model id, such as `opus` or `gpt-6.2-sol`. Left out: the harness's default. */
	model?: string;
	/** The command that sends to this agent from the input box: `/codex …`. */
	command: string;
	/** The pane title. */
	label: string;
	thinking?: string;
};

export type Config = {
	/** The config file's absolute path. */
	path: string;
	/** Names the Rex session and the saved state. */
	name: string;
	/** The project the harnesses work in. */
	cwd: string;
	thinking: string;
	agents: AgentConfig[];
};

export const DEFAULT_CONFIG_PATHS = [join(process.cwd(), "counsellm.toml"), join(homedir(), ".config", "counsellm", "config.toml")];

export function findConfigPath(explicit?: string): string {
	if (explicit) return resolve(explicit);
	const found = DEFAULT_CONFIG_PATHS.find((path) => existsSync(path));
	if (!found) throw new Error(`no config found. Create one of:\n  ${DEFAULT_CONFIG_PATHS.join("\n  ")}\n(see counsellm.example.toml), or pass --config FILE`);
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

/** Commands the input box uses itself. */
export const RESERVED_COMMANDS = ["all", "stop", "new", "help", "model", "quit", "exit"];

/**
 * Load the config. The project folder is, in order: `cwdOverride` (--cwd), the config's `cwd`, or the folder counsellm
 * was started in. The name (which names the Rex session and the saved state) defaults to the project folder's name.
 */
export function loadConfig(explicitPath?: string, cwdOverride?: string): Config {
	const path = findConfigPath(explicitPath);
	let data: Record<string, unknown>;
	try {
		data = parse(readFileSync(path, "utf8"));
	} catch (error) {
		throw new Error(`${path}: ${(error as Error).message}`);
	}

	const cwdSetting = optionalString(data, "cwd", path);
	const cwd = cwdOverride ? resolve(expandHome(cwdOverride)) : cwdSetting ? resolve(dirname(path), expandHome(cwdSetting)) : process.cwd();
	if (!existsSync(cwd)) throw new Error(`${cwdOverride ? "--cwd" : `${path}: cwd`} ${cwd} does not exist`);
	const name = optionalString(data, "name", path) ?? (basename(cwd).replace(/[^A-Za-z0-9_.-]/g, "-").slice(0, 64) || "counsellm");
	if (!/^[A-Za-z0-9_.-]{1,64}$/.test(name)) throw new Error(`${path}: "name" may only contain letters, digits, ".", "_" and "-"`);
	const thinking = optionalString(data, "thinking", path) ?? "medium";

	const raw = data.agent ?? data.agents;
	if (!Array.isArray(raw) || raw.length === 0) throw new Error(`${path}: add at least one [[agent]] table`);
	if (raw.length > MAX_AGENTS) throw new Error(`${path}: at most ${MAX_AGENTS} agents are supported (found ${raw.length})`);

	const agents = raw.map((entry, index): AgentConfig => {
		const where = `${path}: agent ${index + 1}`;
		if (typeof entry !== "object" || entry === null || Array.isArray(entry)) throw new Error(`${where} must be a table`);
		const table = entry as Record<string, unknown>;
		const harness = optionalString(table, "harness", where);
		if (!harness || !isHarnessId(harness)) throw new Error(`${where}: "harness" must be one of ${HARNESS_IDS.join(", ")}`);
		const model = optionalString(table, "model", where);
		const command = (optionalString(table, "command", where) ?? HARNESSES[harness].command).replace(/^\//, "").toLowerCase();
		if (!/^[a-z0-9_-]+$/.test(command)) throw new Error(`${where}: "command" may only contain letters, digits, "_" and "-"`);
		if (RESERVED_COMMANDS.includes(command)) throw new Error(`${where}: "/${command}" is reserved; pick another "command"`);
		return {
			index,
			harness,
			model,
			command,
			label: optionalString(table, "label", where) ?? (model ? `${HARNESSES[harness].label} · ${model}` : HARNESSES[harness].label),
			thinking: optionalString(table, "thinking", where),
		};
	});
	const seen = new Set<string>();
	for (const agent of agents) {
		if (seen.has(agent.command)) throw new Error(`${path}: two agents use /${agent.command}; give one a different "command"`);
		seen.add(agent.command);
	}
	return { path, name, cwd, thinking, agents };
}

/** Where counsellm keeps its socket, logs and saved transcripts. */
export function stateDir(): string {
	return process.env.COUNSELLM_HOME ?? join(homedir(), ".counsellm");
}

export function socketPath(config: Config): string {
	return join(stateDir(), "run", `${config.name}.sock`);
}

export function statePath(config: Config): string {
	return join(stateDir(), "state", `${config.name}.json`);
}

export function logPath(config: Config): string {
	return join(stateDir(), "logs", `${config.name}.log`);
}
