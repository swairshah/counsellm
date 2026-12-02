// The coding-agent harnesses counsellm can run, and how each one's ACP adapter is started.
// counsellm holds no API keys: each harness must already be installed and signed in on this machine.
// Same definitions as Chorus's src/core/chorus/harness/Harnesses.ts (ported from agent0).

export const HARNESS_IDS = ["claude-code", "codex", "pi", "antigravity"] as const;

export type HarnessId = (typeof HARNESS_IDS)[number];

export type HarnessDefinition = {
	id: HarnessId;
	label: string;
	/** The CLI that must be installed (and signed in). */
	requiredProgram: string;
	/** Variables set to the full path of `requiredProgram`, so the adapter uses the installed CLI and its login. */
	programEnvVars: string[];
	/** Variables removed, so the harness uses its own login rather than an API key. */
	unsetEnvVars: string[];
	/** Adapter commands tried in order; the first whose program is on PATH wins. */
	candidates: string[][];
	/** Used when no candidate is on PATH (npm adapters are fetched by `npx` on first use). */
	fallback: string[];
	/** Steers a running turn when sent another `session/prompt` (instead of supporting `_session/steering`). */
	steerByPrompt?: boolean;
	/** The default command that sends to this harness from the input box, as in `/codex fix the tests`. */
	command: string;
	install: string;
	signIn: string;
};

export const HARNESSES: Record<HarnessId, HarnessDefinition> = {
	"claude-code": {
		id: "claude-code",
		command: "claude",
		label: "Claude Code",
		requiredProgram: "claude",
		programEnvVars: ["CLAUDE_CODE_EXECUTABLE"],
		unsetEnvVars: ["ANTHROPIC_API_KEY"],
		candidates: [["claude-agent-acp"], ["claude-code-acp"]],
		fallback: ["npx", "-y", "@agentclientprotocol/claude-agent-acp"],
		install: "Install Claude Code. Optionally: npm i -g @agentclientprotocol/claude-agent-acp",
		signIn: "Run `claude` once in a terminal and sign in.",
	},
	codex: {
		id: "codex",
		command: "codex",
		label: "Codex",
		requiredProgram: "codex",
		programEnvVars: ["CODEX_PATH"],
		unsetEnvVars: [],
		candidates: [["codex-acp"]],
		fallback: ["npx", "-y", "@agentclientprotocol/codex-acp"],
		install: "Install the Codex CLI. Optionally: npm i -g @agentclientprotocol/codex-acp",
		signIn: "Run `codex login` in a terminal.",
	},
	pi: {
		id: "pi",
		command: "pi",
		label: "Pi",
		requiredProgram: "pi",
		programEnvVars: [],
		unsetEnvVars: [],
		candidates: [["pi-acp"]],
		fallback: ["npx", "-y", "pi-acp"],
		install: "Install pi. Optionally: npm i -g pi-acp",
		signIn: "Run `pi` once in a terminal and log in (/login).",
	},
	antigravity: {
		id: "antigravity",
		command: "agy",
		steerByPrompt: true,
		label: "Antigravity",
		requiredProgram: "agy",
		programEnvVars: [],
		unsetEnvVars: [],
		candidates: [["agy", "acp"]],
		fallback: ["agy", "acp"],
		install: "Install Antigravity's `agy` CLI; version 1.5 or newer has `agy acp` built in.",
		signIn: "Run `agy` once in a terminal and sign in with your Google account.",
	},
};

export function isHarnessId(value: string): value is HarnessId {
	return (HARNESS_IDS as readonly string[]).includes(value);
}

/** Exit code of the launch script when the harness CLI is not installed. */
export const HARNESS_MISSING_EXIT_CODE = 127;

function shellQuote(arg: string): string {
	return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/** A POSIX sh script that checks the harness is installed, prepares its environment, and execs its ACP adapter. */
export function harnessLaunchScript(harness: HarnessDefinition): string {
	const lines: string[] = [];
	for (const name of harness.unsetEnvVars) lines.push(`unset ${name}`);
	lines.push(
		`if ! command -v ${harness.requiredProgram} >/dev/null 2>&1; then`,
		`  echo ${shellQuote(`counsellm: ${harness.requiredProgram} was not found on PATH. ${harness.install}`)} >&2`,
		`  exit ${HARNESS_MISSING_EXIT_CODE}`,
		`fi`,
	);
	for (const name of harness.programEnvVars) {
		lines.push(`if [ -z "$${name}" ]; then export ${name}="$(command -v ${harness.requiredProgram})"; fi`);
	}
	for (const candidate of harness.candidates) {
		lines.push(`if command -v ${candidate[0]} >/dev/null 2>&1; then exec ${candidate.map(shellQuote).join(" ")}; fi`);
	}
	lines.push(`exec ${harness.fallback.map(shellQuote).join(" ")}`);
	return lines.join("\n");
}

/** Thinking levels from least to most effort, used to pick the closest one a harness offers. */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** The offered level closest to `wanted`, or undefined when the harness offers none. */
export function closestThinkingLevel(offered: { id: string }[], wanted: string): string | undefined {
	if (offered.some((choice) => choice.id === wanted)) return wanted;
	const rank = (id: string) => THINKING_LEVELS.findIndex((level) => level === id);
	const wantedRank = rank(wanted);
	if (wantedRank < 0) return undefined;
	let best: { id: string; distance: number } | undefined;
	for (const choice of offered) {
		const r = rank(choice.id);
		if (r < 0) continue;
		const distance = Math.abs(r - wantedRank);
		if (!best || distance < best.distance) best = { id: choice.id, distance };
	}
	return best?.id;
}
