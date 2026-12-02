// The conversation as a tree, like Chorus: every user message gets one reply per model, and each tab follows one path
// through the tree. Sending from a tab continues that tab's path, so its history is what every model sees.

import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { PiMessage } from "./models.ts";

export type Segment = { kind: "text" | "thought" | "tool"; text: string };

export type MessageNode = {
	id: string;
	/** The node this one follows: a user message follows a reply, a reply follows a user message. */
	parent: string | null;
	role: "user" | "assistant";
	segments: Segment[];
	status: "streaming" | "done" | "error" | "cancelled";
	error?: string;
	/** For a reply: which model (its index in the config) wrote it, and that model's label. */
	model?: number;
	modelLabel?: string;
	/** For a reply: what the model produced (assistant messages, tool calls and results), sent as history later. */
	messages?: PiMessage[];
	/** For a reply: the model that wrote it, as pi names it. */
	by?: { api: string; provider: string; model: string };
	/** For a user message: the tab it was sent from. */
	sentFrom?: number;
	at: number;
	/** Bumped on every change, so panes can cache what they rendered. */
	rev: number;
};

type Saved = { version: 1; nodes: Record<string, MessageNode>; heads: (string | null)[] };

export class Conversation {
	readonly nodes = new Map<string, MessageNode>();
	/** Each model's tab follows the path ending at its head: its latest reply, or null for an empty conversation. */
	heads: (string | null)[];

	constructor(modelCount: number) {
		this.heads = Array.from({ length: modelCount }, () => null);
	}

	static load(path: string, modelCount: number): Conversation {
		const conversation = new Conversation(modelCount);
		let saved: Saved;
		try {
			saved = JSON.parse(readFileSync(path, "utf8"));
		} catch {
			return conversation;
		}
		if (saved.version !== 1) return conversation;
		for (const node of Object.values(saved.nodes)) {
			// a reply that was being written when paralrex stopped will never finish
			if (node.status === "streaming") node.status = "cancelled";
			conversation.nodes.set(node.id, node);
		}
		conversation.heads = Array.from({ length: modelCount }, (_, i) => {
			const head = saved.heads[i];
			return head && conversation.nodes.has(head) ? head : null;
		});
		return conversation;
	}

	save(path: string): void {
		const saved: Saved = { version: 1, nodes: Object.fromEntries(this.nodes), heads: this.heads };
		mkdirSync(dirname(path), { recursive: true });
		const temporary = `${path}.${process.pid}.tmp`;
		writeFileSync(temporary, JSON.stringify(saved));
		renameSync(temporary, path);
	}

	/** The nodes from the root to `id`, inclusive. */
	path(id: string | null): MessageNode[] {
		const out: MessageNode[] = [];
		for (let node = id ? this.nodes.get(id) : undefined; node; node = node.parent ? this.nodes.get(node.parent) : undefined) out.push(node);
		return out.reverse();
	}

	/** What tab `index` shows. */
	thread(index: number): MessageNode[] {
		return this.path(this.heads[index] ?? null);
	}

	add(node: Omit<MessageNode, "id" | "at" | "rev">): MessageNode {
		const full: MessageNode = { ...node, id: randomUUID(), at: Date.now(), rev: 0 };
		this.nodes.set(full.id, full);
		return full;
	}

	/** Start a new conversation in every tab. Old messages stay saved but are no longer shown. */
	reset(): void {
		this.heads = this.heads.map(() => null);
	}
}

/** Append streamed text to a node's last segment, or start a new segment when the kind changes. */
export function appendSegment(node: MessageNode, kind: Segment["kind"], text: string): void {
	if (!text) return;
	const last = node.segments.at(-1);
	if (last && last.kind === kind && kind !== "tool") last.text += text;
	else node.segments.push({ kind, text });
	node.rev++;
}

export function nodeText(node: MessageNode): string {
	return node.segments
		.filter((segment) => segment.kind === "text")
		.map((segment) => segment.text)
		.join("")
		.trim();
}
