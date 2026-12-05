import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CustomEditor } from "@earendil-works/pi-coding-agent";
import path from "node:path";
import os from "node:os";
import fs from "node:fs/promises";
import type { Dirent } from "node:fs";

/**
 * Extension that seeds the prompt editor history with recent prompts from the
 * current session and other sessions started in the same working directory.
 */
const MAX_HISTORY_ENTRIES = 100;
const MAX_RECENT_PROMPTS = 30;

interface PromptEntry {
	text: string;
	timestamp: number;
}

class HistoryEditor extends CustomEditor {
	private lockedBorder = false;
	private _borderColor?: (text: string) => string;

	constructor(
		tui: ConstructorParameters<typeof CustomEditor>[0],
		theme: ConstructorParameters<typeof CustomEditor>[1],
		keybindings: ConstructorParameters<typeof CustomEditor>[2],
	) {
		super(tui, theme, keybindings);
		delete (this as { borderColor?: (text: string) => string }).borderColor;
		Object.defineProperty(this, "borderColor", {
			get: () => this._borderColor ?? ((text: string) => text),
			set: (value: (text: string) => string) => {
				if (this.lockedBorder) return;
				this._borderColor = value;
			},
			configurable: true,
			enumerable: true,
		});
	}

	lockBorderColor() {
		this.lockedBorder = true;
	}
}

function extractText(content: Array<{ type: string; text?: string }>): string {
	return content
		.filter((item) => item.type === "text" && typeof item.text === "string")
		.map((item) => item.text ?? "")
		.join("")
		.trim();
}

function collectUserPromptsFromEntries(entries: Array<any>): PromptEntry[] {
	const prompts: PromptEntry[] = [];

	for (const entry of entries) {
		if (entry?.type !== "message") continue;
		const message = entry?.message;
		if (!message || message.role !== "user" || !Array.isArray(message.content)) continue;
		const text = extractText(message.content);
		if (!text) continue;
		const timestamp = Number(message.timestamp ?? entry.timestamp ?? Date.now());
		prompts.push({ text, timestamp });
	}

	return prompts;
}

function getSessionDirForCwd(cwd: string): string {
	const safePath = `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
	return path.join(os.homedir(), ".pi", "agent", "sessions", safePath);
}

async function readTail(filePath: string, maxBytes = 256 * 1024): Promise<string> {
	let fileHandle: fs.FileHandle | undefined;
	try {
		const stats = await fs.stat(filePath);
		const size = stats.size;
		const start = Math.max(0, size - maxBytes);
		const length = size - start;
		if (length <= 0) return "";

		const buffer = Buffer.alloc(length);
		fileHandle = await fs.open(filePath, "r");
		const { bytesRead } = await fileHandle.read(buffer, 0, length, start);
		if (bytesRead === 0) return "";
		let chunk = buffer.subarray(0, bytesRead).toString("utf8");
		if (start > 0) {
			const firstNewline = chunk.indexOf("\n");
			if (firstNewline !== -1) {
				chunk = chunk.slice(firstNewline + 1);
			}
		}
		return chunk;
	} catch {
		return "";
	} finally {
		await fileHandle?.close();
	}
}

async function loadPromptHistoryForCwd(cwd: string, excludeSessionFile?: string): Promise<PromptEntry[]> {
	const sessionDir = getSessionDirForCwd(path.resolve(cwd));
	const resolvedExclude = excludeSessionFile ? path.resolve(excludeSessionFile) : undefined;
	const prompts: PromptEntry[] = [];

	let entries: Dirent[] = [];
	try {
		entries = await fs.readdir(sessionDir, { withFileTypes: true });
	} catch {
		return prompts;
	}

	const files = await Promise.all(
		entries
			.filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
			.map(async (entry) => {
				const filePath = path.join(sessionDir, entry.name);
				try {
					const stats = await fs.stat(filePath);
					return { filePath, mtimeMs: stats.mtimeMs };
				} catch {
					return undefined;
				}
			})
	);

	const sortedFiles = files
		.filter((file): file is { filePath: string; mtimeMs: number } => Boolean(file))
		.sort((a, b) => b.mtimeMs - a.mtimeMs);

	for (const file of sortedFiles) {
		if (resolvedExclude && path.resolve(file.filePath) === resolvedExclude) continue;

		const tail = await readTail(file.filePath);
		if (!tail) continue;
		const lines = tail.split("\n").filter(Boolean);
		for (const line of lines) {
			let entry: any;
			try {
				entry = JSON.parse(line);
			} catch {
				continue;
			}
			if (entry?.type !== "message") continue;
			const message = entry?.message;
			if (!message || message.role !== "user" || !Array.isArray(message.content)) continue;
			const text = extractText(message.content);
			if (!text) continue;
			const timestamp = Number(message.timestamp ?? entry.timestamp ?? Date.now());
			prompts.push({ text, timestamp });
			if (prompts.length >= MAX_RECENT_PROMPTS) break;
		}
		if (prompts.length >= MAX_RECENT_PROMPTS) break;
	}

	return prompts;
}

function buildHistoryList(currentSession: PromptEntry[], previousSessions: PromptEntry[]): PromptEntry[] {
	const all = [...currentSession, ...previousSessions];
	all.sort((a, b) => a.timestamp - b.timestamp);

	const seen = new Set<string>();
	const deduped: PromptEntry[] = [];
	for (const prompt of all) {
		const key = `${prompt.timestamp}:${prompt.text}`;
		if (seen.has(key)) continue;
		seen.add(key);
		deduped.push(prompt);
	}

	return deduped.slice(-MAX_HISTORY_ENTRIES);
}

let loadCounter = 0;

function historiesMatch(a: PromptEntry[], b: PromptEntry[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i += 1) {
		if (a[i]?.text !== b[i]?.text || a[i]?.timestamp !== b[i]?.timestamp) return false;
	}
	return true;
}

type EditorFactory = NonNullable<Parameters<ExtensionContext["ui"]["setEditorComponent"]>[0]>;

/** Mutable per-session seeding state shared by every factory of one session. */
interface SessionSeedState {
	loadId: number;
	history: PromptEntry[];
}

/** Our factory -> the factory it composes, so a later install unwraps instead of nesting. */
const baseByFactory = new WeakMap<EditorFactory, EditorFactory | undefined>();
/** One synchronous frame per nested factory invocation; seeding once marks the whole chain. */
const seedFrames: boolean[] = [];
/** Singleton editors already seeded with a given history list are not seeded again. */
const lastSeededHistory = new WeakMap<object, PromptEntry[]>();

function createOwnedEditor(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	tui: Parameters<EditorFactory>[0],
	theme: Parameters<EditorFactory>[1],
	keybindings: Parameters<EditorFactory>[2],
) {
	const editor = new HistoryEditor(tui, theme, keybindings);
	const borderColor = (text: string) => {
		const isBashMode = editor.getText().trimStart().startsWith("!");
		const colorFn = isBashMode
			? ctx.ui.theme.getBashModeBorderColor()
			: ctx.ui.theme.getThinkingBorderColor(pi.getThinkingLevel());
		return colorFn(text);
	};

	editor.borderColor = borderColor;
	editor.lockBorderColor();
	return editor;
}

/**
 * Compose with the editor factory installed before us: seed its editor's history
 * and return it unchanged, so its key handling and styling stay mounted. Pi wires
 * submit, shortcuts, and autocomplete onto the returned instance, so wrapping or
 * subclassing the foreign editor would break it.
 */
function createSeedingFactory(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	base: EditorFactory | undefined,
	state: SessionSeedState,
): EditorFactory {
	const factory: EditorFactory = (tui, theme, keybindings) => {
		seedFrames.push(false);
		try {
			const editor = base
				? base(tui, theme, keybindings)
				: createOwnedEditor(pi, ctx, tui, theme, keybindings);
			const frameIndex = seedFrames.length - 1;
			if (state.loadId === loadCounter && !seedFrames[frameIndex]) {
				// A composing extension can nest several of our factories in one chain;
				// whichever runs innermost seeds once for all of them.
				if (lastSeededHistory.get(editor) !== state.history) {
					for (const prompt of state.history) {
						(editor as { addToHistory?: (text: string) => void }).addToHistory?.(prompt.text);
					}
					lastSeededHistory.set(editor, state.history);
				}
				for (let i = 0; i < seedFrames.length; i += 1) seedFrames[i] = true;
			}
			return editor;
		} finally {
			seedFrames.pop();
		}
	};
	baseByFactory.set(factory, base);
	return factory;
}

function installEditorFactory(pi: ExtensionAPI, ctx: ExtensionContext, state: SessionSeedState) {
	const installed = typeof ctx.ui.getEditorComponent === "function" ? ctx.ui.getEditorComponent() : undefined;
	// After the first install Pi hands back our own factory. Unwrap it to the original
	// base so the replacement composes the same editor instead of nesting ours in ours.
	const base = installed && baseByFactory.has(installed) ? baseByFactory.get(installed) : installed;
	const factory = createSeedingFactory(pi, ctx, base, state);
	ctx.ui.setEditorComponent(factory);
}

function applyEditorWithHistory(pi: ExtensionAPI, ctx: ExtensionContext) {
	// RPC has UI support, but cannot install custom terminal editors.
	if (ctx.mode !== "tui") return;

	const sessionFile = ctx.sessionManager.getSessionFile();
	const currentEntries = ctx.sessionManager.getBranch();
	const currentPrompts = collectUserPromptsFromEntries(currentEntries);
	const immediateHistory = buildHistoryList(currentPrompts, []);

	const currentLoad = ++loadCounter;
	const initialText = ctx.ui.getEditorText();
	const state: SessionSeedState = { loadId: currentLoad, history: immediateHistory };
	// A fresh session has no prompts to seed yet; skip the install and leave the
	// editor untouched unless the asynchronous load finds previous prompts.
	if (immediateHistory.length > 0) {
		installEditorFactory(pi, ctx, state);
	}

	// Keep plain data, not a context lookup, across the asynchronous load.
	const cwd = ctx.cwd;
	void (async () => {
		try {
			const previousPrompts = await loadPromptHistoryForCwd(cwd, sessionFile ?? undefined);
			if (currentLoad !== loadCounter) return;
			if (ctx.ui.getEditorText() !== initialText) return;
			const history = buildHistoryList(currentPrompts, previousPrompts);
			if (historiesMatch(history, immediateHistory)) return;
			// Update the shared state before reinstalling so factories already trapped
			// inside a composing extension seed the full history, not the initial one.
			state.history = history;
			installEditorFactory(pi, ctx, state);
		} catch {
			// A late history update must not terminate Pi if its context was replaced.
		}
	})();
}

export default function (pi: ExtensionAPI) {
	pi.on("session_start", (_event, ctx) => {
		applyEditorWithHistory(pi, ctx);
	});
	// Drop any in-flight history load so it never touches a replaced session's ctx.
	pi.on("session_shutdown", () => {
		loadCounter++;
	});
}
