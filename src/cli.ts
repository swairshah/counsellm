// counsellm: drive several coding agents (Claude Code, Codex, Antigravity, Pi) on one project from one input box, with
// each agent's output in its own Rex pane.
//
//   counsellm [--config FILE] [--here]   open the panes
//   counsellm models [HARNESS...]        list the models each installed harness offers
//   counsellm input | output --agent N   (run by Rex) the input box and the output panes
//   counsellm hub                        (started automatically) the background process that runs the harnesses

import { parseArgs } from "node:util";
import { AcpConnection } from "./acp.ts";
import { loadConfig } from "./config.ts";
import { HARNESS_IDS, HARNESSES, isHarnessId } from "./harnesses.ts";
import { runHub } from "./hub.ts";
import { InputBox } from "./input.ts";
import { detectTerminal, ensureHub, launch } from "./launch.ts";
import { OutputPane } from "./output.ts";

const USAGE = `counsellm: drive several coding agents on one project from one input box, side by side in Rex or Ghostty.

Usage:
  counsellm [--config FILE] [--cwd DIR] [--terminal rex|ghostty] [--here] [--no-select]
      Open the agents' panes and the input box. The agents work in DIR, by default the folder you run
      counsellm in. In Rex: a session named after that folder (or a new tab here with --here). In Ghostty
      (macOS): a new tab with splits. Picks the terminal you run it in; --terminal overrides.
  counsellm models [${HARNESS_IDS.join("|")}...]
      List the models each harness offers.

In the input box: plain text or /all goes to every agent; /claude, /codex, /agy, /pi go to one
(combine them: /codex /agy …). /stop, /new, /model /agent <model>, /help, /quit.

The config is ./counsellm.toml or ~/.config/counsellm/config.toml. See counsellm.example.toml.`;

async function listModels(harnesses: string[]): Promise<void> {
	for (const id of harnesses.length ? harnesses : [...HARNESS_IDS]) {
		if (!isHarnessId(id)) {
			console.log(`${id}: unknown harness (known: ${HARNESS_IDS.join(", ")})\n`);
			continue;
		}
		const harness = HARNESSES[id];
		console.log(`${harness.label} (harness = "${id}")`);
		let connection: AcpConnection | undefined;
		try {
			connection = await AcpConnection.start(harness, process.cwd(), () => {});
			const session = await connection.newSession();
			for (const model of session.models) console.log(`  model = "${model.id}"${model.name !== model.id ? `   # ${model.name}` : ""}`);
			if (session.thinking.length) console.log(`  thinking levels: ${session.thinking.map((level) => level.id).join(", ")}`);
		} catch (error) {
			console.log(`  unavailable: ${(error as Error).message}`);
		} finally {
			connection?.close();
		}
		console.log();
	}
}

async function main(): Promise<void> {
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: {
			config: { type: "string", short: "c" },
			cwd: { type: "string" },
			agent: { type: "string" },
			above: { type: "string" },
			here: { type: "boolean" },
			terminal: { type: "string" },
			"no-select": { type: "boolean" },
			help: { type: "boolean", short: "h" },
		},
	});
	const command = positionals[0] ?? "open";
	if (values.help || command === "help") {
		console.log(USAGE);
		return;
	}
	switch (command) {
		case "models":
			await listModels(positionals.slice(1));
			process.exit(0);
		case "hub":
			await runHub(loadConfig(values.config, values.cwd));
			return;
		case "input":
			await new InputBox(loadConfig(values.config, values.cwd), values.above).start();
			return;
		case "output": {
			const config = loadConfig(values.config, values.cwd);
			const index = Number(values.agent ?? 0);
			if (!Number.isInteger(index) || index < 0 || index >= config.agents.length) throw new Error(`--agent must be between 0 and ${config.agents.length - 1}`);
			await new OutputPane(config, index).start();
			return;
		}
		case "open": {
			const config = loadConfig(values.config, values.cwd);
			(await ensureHub(config)).destroy();
			const terminal = detectTerminal(values.terminal);
			const { created } = await launch(config, { terminal, here: values.here === true, select: values["no-select"] !== true });
			console.log(
				created
					? `Opened ${config.agents.map((agent) => agent.label).join(" | ")} with an input box in ${terminal === "ghostty" ? "Ghostty" : "Rex"}, working in ${config.cwd}.`
					: `Rex session "${config.name}" is already open; switched to it. Close it with: rex kill ${config.name}`,
			);
			return;
		}
		default:
			console.error(USAGE);
			process.exit(2);
	}
}

main().catch((error: unknown) => {
	console.error(`counsellm: ${error instanceof Error ? error.message : String(error)}`);
	process.exit(1);
});
