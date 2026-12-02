// What each agent has said: one transcript per agent, saved so panes can show it again after a restart.

import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type Segment = { kind: "text" | "thought" | "tool"; text: string };

export type Entry = {
	id: string;
	role: "user" | "assistant" | "notice";
	segments: Segment[];
	/** `queued`: a message waiting for the agent to finish its current turn. */
	status: "queued" | "streaming" | "done" | "error" | "cancelled";
	error?: string;
	/** For a user message: whether it went to every agent (/all) or just this one. */
	toAll?: boolean;
	/** For a user message: sent into a running turn (`steer`), or after stopping it (`interrupt`). */
	via?: "steer" | "interrupt";
	at: number;
	/** Bumped on every change, so panes can cache what they rendered. */
	rev: number;
};

export type AgentTranscript = {
	/** The harness's session, resumed on restart when the harness supports it. */
	sessionId?: string;
	entries: Entry[];
};

type Saved = { version: 2; agents: Record<string, AgentTranscript> };

/** Agents are keyed by position and harness, so reordering the config doesn't mix transcripts up. */
export function agentKey(index: number, harness: string): string {
	return `${index}:${harness}`;
}

export function loadTranscripts(path: string): Record<string, AgentTranscript> {
	try {
		const saved = JSON.parse(readFileSync(path, "utf8")) as Saved;
		if (saved.version !== 2) return {};
		for (const transcript of Object.values(saved.agents)) {
			for (const entry of transcript.entries) {
				// whatever was running or waiting when counsellm stopped won't finish
				if (entry.status === "streaming" || entry.status === "queued") entry.status = "cancelled";
			}
		}
		return saved.agents;
	} catch {
		return {};
	}
}

export function saveTranscripts(path: string, agents: Record<string, AgentTranscript>): void {
	const saved: Saved = { version: 2, agents };
	mkdirSync(dirname(path), { recursive: true });
	const temporary = `${path}.${process.pid}.tmp`;
	writeFileSync(temporary, JSON.stringify(saved));
	renameSync(temporary, path);
}

export function newEntry(fields: Omit<Entry, "id" | "at" | "rev">): Entry {
	return { ...fields, id: randomUUID(), at: Date.now(), rev: 0 };
}

export function appendSegment(entry: Entry, kind: Segment["kind"], text: string): void {
	if (!text) return;
	const last = entry.segments.at(-1);
	if (last && last.kind === kind && kind !== "tool") last.text += text;
	else entry.segments.push({ kind, text });
	entry.rev++;
}

export function entryText(entry: Entry): string {
	return entry.segments
		.filter((segment) => segment.kind === "text")
		.map((segment) => segment.text)
		.join("")
		.trim();
}
