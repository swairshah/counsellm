// paralrex: Chorus-style multi-model chat in Rex.
//
//   paralrex [--config FILE] [--here]   open one Rex tab per configured model
//   paralrex models [HARNESS...]        list the models each installed harness offers
//   paralrex pane --index N             (run by Rex) the chat UI for one model's tab
//   paralrex hub                        (started automatically) the background process that talks to the models

import { parseArgs } from "node:util";
import { AcpConnection } from "./acp.ts";
import { loadConfig } from "./config.ts";
import { HARNESS_IDS, HARNESSES, isHarnessId } from "./harnesses.ts";
import { runHub } from "./hub.ts";
import { ensureHub, launchInRex } from "./launch.ts";
import { Pane } from "./pane.ts";

const USAGE = `paralrex: send every message to up to three models at once, side by side in one Rex tab.

Usage:
  paralrex [--config FILE] [--here]   open the models (in a session named after the config, or a new tab --here)
           [--no-select]              don't switch the Rex app to the new session
  paralrex models [HARNESS...]        list models offered by ${HARNESS_IDS.join(", ")}
  paralrex help

The config is ./paralrex.toml or ~/.config/paralrex/config.toml. See paralrex.example.toml.`;

async function listModels(harnesses: string[]): Promise<void> {
	const ids = harnesses.length ? harnesses : [...HARNESS_IDS];
	for (const id of ids) {
		if (!isHarnessId(id)) {
			console.log(`${id}: unknown harness (known: ${HARNESS_IDS.join(", ")})\n`);
			continue;
		}
		const harness = HARNESSES[id];
		process.stdout.write(`${harness.label} (harness = "${id}")\n`);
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
			index: { type: "string" },
			here: { type: "boolean" },
			"no-select": { type: "boolean" },
			help: { type: "boolean", short: "h" },
		},
	});
	const command = positionals[0] ?? "open";

	switch (command) {
		case "help":
			console.log(USAGE);
			return;
		case "models":
			await listModels(positionals.slice(1));
			process.exit(0);
		case "hub":
			await runHub(loadConfig(values.config));
			return;
		case "pane": {
			const config = loadConfig(values.config);
			const index = Number(values.index ?? 0);
			if (!Number.isInteger(index) || index < 0 || index >= config.models.length) throw new Error(`--index must be between 0 and ${config.models.length - 1}`);
			await new Pane(config, index).start();
			return;
		}
		case "open": {
			if (values.help) {
				console.log(USAGE);
				return;
			}
			const config = loadConfig(values.config);
			(await ensureHub(config)).destroy();
			const { created } = await launchInRex(config, { here: values.here === true, select: values["no-select"] !== true });
			console.log(
				created
					? `Opened ${config.models.map((model) => model.label).join(" | ")} side by side in Rex${values.here ? "" : ` session "${config.name}"`}.`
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
	console.error(`paralrex: ${error instanceof Error ? error.message : String(error)}`);
	process.exit(1);
});
