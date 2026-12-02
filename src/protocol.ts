// Messages between the hub (which talks to the models) and the panes (one per Rex tab), as JSON lines over a Unix socket.

import { createConnection, type Socket } from "node:net";
import type { MessageNode } from "./conversation.ts";

export type ModelInfo = { index: number; label: string; harness: string; model: string };

export type ModelStatus = { state: "starting" | "ready" | "error"; message?: string; busy?: boolean };

export type HubMessage =
	| { type: "init"; name: string; cwd: string; models: ModelInfo[]; thread: MessageNode[]; statuses: ModelStatus[] }
	/** The pane's whole thread, after it changed shape (a message was sent or the conversation was reset). */
	| { type: "thread"; thread: MessageNode[] }
	/** A node changed (streamed text, a new status). Panes ignore nodes that aren't in their thread. */
	| { type: "node"; node: MessageNode }
	| { type: "statuses"; statuses: ModelStatus[] }
	| { type: "notice"; level: "info" | "error"; text: string };

export type PaneMessage =
	| { type: "hello"; index: number }
	| { type: "send"; text: string }
	| { type: "stop" }
	| { type: "new" };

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

export function write(socket: Socket, message: HubMessage | PaneMessage): void {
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
