// Starting things: the hub in the background, and the Rex session with one tab per model.

import { execFile, spawn } from "node:child_process";
import { mkdirSync, openSync } from "node:fs";
import type { Socket } from "node:net";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { type Config, logPath, socketPath } from "./config.ts";
import { launchInGhostty } from "./ghostty.ts";
import { connect } from "./protocol.ts";

const execFileAsync = promisify(execFile);

export const CLI_PATH = fileURLToPath(new URL("./cli.ts", import.meta.url));

/** The command that runs a counsellm subcommand with this same Node and config. */
export function selfCommand(config: Config, ...args: string[]): string[] {
	// Rex starts panes with its own environment, so pass along a non-default state directory.
	const env = process.env.COUNSELLM_HOME ? ["/usr/bin/env", `COUNSELLM_HOME=${process.env.COUNSELLM_HOME}`] : [];
	// Pass the resolved project folder along, since Rex and the hub start in other folders.
	return [...env, process.execPath, "--disable-warning=ExperimentalWarning", CLI_PATH, ...args, "--config", config.path, "--cwd", config.cwd];
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function startHub(config: Config): void {
	mkdirSync(dirname(logPath(config)), { recursive: true });
	const log = openSync(logPath(config), "a");
	const [program, ...args] = selfCommand(config, "hub");
	const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("REX_")));
	spawn(program!, args, { detached: true, stdio: ["ignore", log, log], cwd: config.cwd, env }).unref();
}

/**
 * Connect to the config's hub, starting it when nothing answers. Panes after the first wait a little before starting
 * one, so tabs opening together don't all start a hub.
 */
export async function ensureHub(config: Config, stagger = 0): Promise<Socket> {
	const path = socketPath(config);
	try {
		return await connect(path);
	} catch {}
	if (stagger > 0) {
		await sleep(400 * stagger);
		try {
			return await connect(path);
		} catch {}
	}
	startHub(config);
	for (let attempt = 0; attempt < 100; attempt++) {
		await sleep(100);
		try {
			return await connect(path);
		} catch {}
	}
	throw new Error(`the hub did not start; see ${logPath(config)}`);
}

async function rex(args: string[]): Promise<string> {
	try {
		const { stdout } = await execFileAsync("rex", args, { maxBuffer: 16 * 1024 * 1024 });
		return stdout;
	} catch (error) {
		const detail = (error as { stderr?: string }).stderr?.trim() || (error as Error).message;
		throw new Error(`rex ${args.slice(0, 2).join(" ")} failed: ${detail}`);
	}
}

type Launched = { sessionId: string; created: boolean };

/**
 * Open the agents side by side in one Rex tab, with the input box across the bottom. By default the tab goes in its
 * own session, named after the config; with `here`, it's added to the session counsellm runs in.
 */
export async function launchInRex(config: Config, options: { here: boolean; select: boolean }): Promise<Launched> {
	const command = (...args: string[]) => ["--", ...selfCommand(config, ...args)];
	const output = (index: number) => command("output", "--agent", String(index));
	const [first, ...rest] = config.agents;
	let sessionId: string;
	let firstBlock: string;

	if (options.here) {
		if (!process.env.REX_BLOCK) throw new Error("--here only works inside Rex");
		sessionId = JSON.parse(await rex(["whoami", "--json"])).session_id;
		const window = JSON.parse(await rex(["window", "new", "-s", sessionId, config.name, "-c", config.cwd, "--json", ...output(0)]));
		firstBlock = window.block_ids[0];
	} else {
		const listed = JSON.parse(await rex(["ls", "--json"])) as { sessions?: { session_id: string; label?: string }[] };
		const existing = listed.sessions?.find((session) => session.label === config.name);
		if (existing) {
			if (options.select) await selectInApp(existing.session_id);
			return { sessionId: existing.session_id, created: false };
		}
		const created = JSON.parse(await rex(["new", config.name, "--window", config.name, "-c", config.cwd, "--json", ...output(0)]));
		sessionId = created.session_id;
		firstBlock = created.initial_windows[0].block_ids[0];
	}
	await rex(["block", "rename", "-s", sessionId, firstBlock, first!.label]).catch(() => {});

	// The input box first, across the whole width, then the other agents to the right of the first.
	const input = JSON.parse(await rex(["split", "-s", sessionId, "-b", firstBlock, "--split=below", "--ratio=12", "--label", "input", "-c", config.cwd, "--json", ...command("input", "--above", firstBlock)]));
	const inputBlock: string = input.block_ids[0];
	let anchor = firstBlock;
	for (const [i, agent] of rest.entries()) {
		const remaining = rest.length - i;
		const ratio = Math.round((100 * remaining) / (remaining + 1));
		const split = JSON.parse(await rex(["split", "-s", sessionId, "-b", anchor, "--split=right", `--ratio=${ratio}`, "--label", agent.label, "--focus=false", "-c", config.cwd, "--json", ...output(agent.index)]));
		anchor = split.block_ids[0];
	}
	await rex(["focus", "-s", sessionId, inputBlock]).catch(() => {});
	if (options.select && !options.here) await selectInApp(sessionId);
	return { sessionId, created: true };
}

/** Show the session in the Rex app. Needs Remote Control; quietly does nothing without it. */
async function selectInApp(sessionId: string): Promise<void> {
	await rex(["do", "session.select", `session_id=${sessionId}`]).catch(() => {});
}

export type TerminalKind = "rex" | "ghostty";

/** Rex when running inside Rex, Ghostty when running inside Ghostty, otherwise Rex. */
export function detectTerminal(requested?: string): TerminalKind {
	if (requested === "rex" || requested === "ghostty") return requested;
	if (requested) throw new Error(`--terminal must be rex or ghostty`);
	if (process.env.REX_BLOCK) return "rex";
	if (process.env.TERM_PROGRAM?.toLowerCase() === "ghostty") return "ghostty";
	return "rex";
}

export async function launch(config: Config, options: { terminal: TerminalKind; here: boolean; select: boolean }): Promise<{ created: boolean }> {
	if (options.terminal === "ghostty") {
		await launchInGhostty(config, (...args) => selfCommand(config, ...args));
		return { created: true };
	}
	return launchInRex(config, options);
}
