// Ghostty support (macOS): open the agents' panes and the input box as splits in a new Ghostty tab, through Ghostty's
// AppleScript dictionary, and keep the input box a few rows tall.

import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import type { Config } from "./config.ts";

const run = promisify(execFile);

function shellQuote(value: string): string {
	return /^[A-Za-z0-9_./=:@%+-]+$/.test(value) ? value : `'${value.replace(/'/g, `'"'"'`)}'`;
}

/** A new tab: the first agent's pane, the input box below it, the other agents to its right; then even out the columns. */
const LAYOUT_SCRIPT = `on run argv
	set projectDir to item 1 of argv
	set tabName to item 2 of argv
	set inputCommand to item 3 of argv
	set outputCommands to items 4 thru -1 of argv
	tell application "Ghostty"
		set firstConfig to new surface configuration
		set initial working directory of firstConfig to projectDir
		set command of firstConfig to item 1 of outputCommands
		if (count of windows) > 0 then
			set newTab to new tab in front window with configuration firstConfig
		else
			set newTab to selected tab of (new window with configuration firstConfig)
		end if
		set firstTerminal to focused terminal of newTab
		set inputConfig to new surface configuration
		set initial working directory of inputConfig to projectDir
		set command of inputConfig to inputCommand
		set inputTerminal to split firstTerminal direction down with configuration inputConfig
		set previous to firstTerminal
		repeat with i from 2 to count of outputCommands
			set outputConfig to new surface configuration
			set initial working directory of outputConfig to projectDir
			set command of outputConfig to item i of outputCommands
			set previous to split previous direction right with configuration outputConfig
		end repeat
		perform action "equalize_splits" on firstTerminal
		set name override of newTab to tabName
		focus inputTerminal
		activate
	end tell
end run`;

export async function launchInGhostty(config: Config, command: (...args: string[]) => string[]): Promise<void> {
	if (process.platform !== "darwin") throw new Error("the Ghostty layout needs macOS (it uses Ghostty's AppleScript)");
	const line = (args: string[]) => args.map(shellQuote).join(" ");
	const outputs = config.agents.map((agent) => line(command("output", "--agent", String(agent.index))));
	try {
		await run("osascript", ["-e", LAYOUT_SCRIPT, config.cwd, config.name, line(command("input")), ...outputs]);
	} catch (error) {
		const detail = (error as { stderr?: string }).stderr?.trim() || (error as Error).message;
		throw new Error(`could not open the Ghostty splits: ${detail}`);
	}
}

/** This process's terminal device, such as /dev/ttys012 (`tty` reports on the standard input it inherits). */
function ownTty(): Promise<string | undefined> {
	return new Promise((resolve) => {
		const child = spawn("tty", [], { stdio: ["inherit", "pipe", "ignore"] });
		let out = "";
		child.stdout.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
		child.on("error", () => resolve(undefined));
		child.on("close", () => resolve(out.trim().startsWith("/dev/") ? out.trim() : undefined));
	});
}

const RESIZE_SCRIPT = `on run argv
	set ttyPath to item 1 of argv
	set pixelCount to (item 2 of argv) as integer
	tell application "Ghostty"
		set matches to (every terminal whose tty is ttyPath)
		if (count of matches) is 0 then return "none"
		set theTerminal to item 1 of matches
		if pixelCount > 0 then
			perform action ("resize_split:down," & pixelCount) on theTerminal
		else
			perform action ("resize_split:up," & (-pixelCount)) on theTerminal
		end if
		return "ok"
	end tell
end run`;

/**
 * Move the border above this pane by `pixels` (positive shrinks the pane). Ghostty resizes splits in pixels, so the
 * caller converts rows to pixels and corrects on the next resize event.
 */
export async function ghosttyResizeBelow(pixels: number): Promise<boolean> {
	if (process.platform !== "darwin" || pixels === 0) return false;
	const tty = await ownTty();
	if (!tty) return false;
	try {
		const { stdout } = await run("osascript", ["-e", RESIZE_SCRIPT, tty, String(Math.round(pixels))]);
		return stdout.trim() === "ok";
	} catch {
		return false;
	}
}

const CLOSE_TAB_SCRIPT = `on run argv
	set ttyPath to item 1 of argv
	tell application "Ghostty"
		repeat with theWindow in windows
			repeat with theTab in tabs of theWindow
				if (tty of every terminal of theTab) contains ttyPath then
					close tab theTab
					return "ok"
				end if
			end repeat
		end repeat
	end tell
	return "none"
end run`;

/** Close the Ghostty tab this pane is in (Ghostty keeps a split open after its command exits). */
export async function ghosttyCloseOwnTab(): Promise<void> {
	if (process.platform !== "darwin") return;
	const tty = await ownTty();
	if (tty) await run("osascript", ["-e", CLOSE_TAB_SCRIPT, tty]).catch(() => {});
}
