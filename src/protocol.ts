// Messages between the hub (which runs the harnesses) and the panes (one output pane per agent, one input box), as
// JSON lines over a Unix socket.

import { createConnection, type Socket } from "node:net";
import type { Entry } from "./transcript.ts";

export type AgentInfo = { index: number; label: string; command: string; harness: string };

export type AgentStatus = {
	state: "starting" | "ready" | "error";
	message?: string;
	busy?: boolean;
	queued?: number;
	/** The model the harness is using now, and the ones it offers (for /model). */
	model?: string;
	models?: string[];
};

export type HubMessage =
	| { type: "init"; name: string; cwd: string; agents: AgentInfo[]; statuses: AgentStatus[] }
	/** An agent's whole transcript (sent to its output pane on connect and after /new). */
	| { type: "entries"; agent: number; entries: Entry[] }
	/** One entry changed or was added. */
	| { type: "entry"; agent: number; entry: Entry }
	| { type: "statuses"; statuses: AgentStatus[] }
	| { type: "notice"; level: "info" | "error"; text: string }
	/** The hub is shutting down for /exit: panes should close too. */
	| { type: "exit" };

export type ClientMessage =
	| { type: "hello"; role: "output"; agent: number }
	| { type: "hello"; role: "input" }
	/** `interrupt`: stop what the targets are doing first, instead of steering them. */
	| { type: "send"; targets: number[]; text: string; interrupt?: boolean }
	| { type: "stop"; targets: number[] }
	| { type: "new"; targets: number[] }
	| { type: "model"; agent: number; model: string }
	/** Stop every agent and end the hub. */
	| { type: "shutdown" };

/** Read JSON lines from a socket. */
export function onLines(socket: Socket, handle: (message: unknown) => void): void {
	let buffer = "";
	socket.setEncoding("utf8");
	socket.on("data", (chunk: string) => {
		buffer += chunk;
		let newline: number;
		while ((newline = buffer.indexOf("\n")) >= 0) {
			const line = buffer.slice(0, newline);
			buffer = buffer.slice(newline + 1);
			if (!line.trim()) continue;
			try {
				handle(JSON.parse(line));
			} catch {}
		}
	});
}

export function write(socket: Socket, message: HubMessage | ClientMessage): void {
	if (!socket.destroyed) socket.write(`${JSON.stringify(message)}\n`);
}

/** Connect to a Unix socket, or reject if nothing is listening. */
export function connect(path: string): Promise<Socket> {
	return new Promise((resolve, reject) => {
		const socket = createConnection(path);
		socket.once("connect", () => {
			socket.removeAllListeners("error");
			resolve(socket);
		});
		socket.once("error", reject);
	});
}
