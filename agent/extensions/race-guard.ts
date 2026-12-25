/**
 * race-guard.ts — reliability layer for Pi and every extension loaded into it.
 *
 * Pi extensions and the agent loop share one process, one event bus and often one
 * file system. When handlers run concurrently (parallel tool calls, async event
 * listeners, timers that outlive a session) the usual failure modes are:
 *
 *   1. Duplicate / conflicting tool calls in the same batch (bash, write, MCP ...).
 *      Pi executes sibling calls in parallel; two identical mutations race.
 *   2. Corrupted transcripts: orphaned toolResult messages, duplicate results
 *      for one toolCallId, or duplicate tool-call ids. Providers then reject the
 *      whole conversation, usually minutes after the offending extension ran.
 *   3. Lifecycle races: overlapping agent runs/turns, tool executions that never
 *      report an end, tool calls arriving after session_shutdown, stale events.
 *   4. Hung tools: an extension tool that never settles blocks the entire run.
 *   5. Extension bugs: timers/listeners never cleaned up on session_shutdown,
 *      handlers that throw and block tool calls, duplicate command names.
 *
 * race-guard observes the Pi extension lifecycle and mitigates these failures:
 *
 *   - Suppresses exact duplicate concurrent calls to non-read-only tools, and
 *     conflicting concurrent mutations of the same file path by custom tools
 *     (Pi's built-in edit/write already share a file queue).
 *   - Blocks stale tool calls that arrive after session_shutdown or from a
 *     mismatched session context, preventing cross-session side effects.
 *   - Repairs the request transcript before every model call: drops orphaned and
 *     duplicate toolResult messages (Pi core already synthesises missing results,
 *     but does not remove orphan results injected by broken state/extensions).
 *   - Detects lifecycle anomalies (overlapping runs, missing tool ends, stale
 *     post-shutdown events) and self-heals its tracking state.
 *   - Optional per-tool watchdog: records/warns about slow tools and, when
 *     explicitly configured, aborts a run stuck on an overly long tool.
 *   - `/race-guard status|report|doctor|selftest|...` command with diagnostics.
 *     `doctor` audits local extension files and reports duplicate tool/command
 *     registrations as well as common timer/listener cleanup hazards.
 *   - Fail-open: every handler is wrapped so race-guard itself never breaks Pi.
 *
 * Configuration (environment variables, read at extension load):
 *   RACE_GUARD_DISABLED=1          disable all active guards
 *   RACE_GUARD_MODE=warn|enforce   default enforce; warn only records incidents
 *   RACE_GUARD_DEDUPE=0            disable duplicate tool-call suppression
 *   RACE_GUARD_CONFLICT_PATHS=0    disable same-path custom-tool conflict guard
 *   RACE_GUARD_REPAIR=0            disable transcript repair
 *   RACE_GUARD_NOTIFY=0            disable in-TUI warning notifications
 *   RACE_GUARD_TOOL_WARN_MS=300000 warn when a tool has run longer than this (0 = off)
 *   RACE_GUARD_TOOL_ABORT_MS=0     abort the run when a tool exceeds this (0 = off)
 *   RACE_GUARD_LOG_FILE=<path>     append incidents as JSONL to this file
 *
 * Command: /race-guard [status|report [n]|doctor|selftest|on|off|mode <m>|reset|help]
 *          plus: dedupe on|off, conflict on|off, repair on|off, notify on|off
 *
 * The guard is intentionally dependency-free (Node built-ins only) and uses
 * type-only imports from Pi so extension loading stays fast.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export interface RaceGuardConfig {
	enabled: boolean;
	mode: "enforce" | "warn";
	dedupe: boolean;
	conflictPaths: boolean;
	repair: boolean;
	notify: boolean;
	toolWarnMs: number;
	toolAbortMs: number;
	logFile: string;
}

type EnvLike = Record<string, string | undefined>;

function envBool(env: EnvLike, name: string, fallback: boolean): boolean {
	const raw = env[name];
	if (raw === undefined || raw.trim() === "") return fallback;
	return !/^(0|false|off|no)$/i.test(raw.trim());
}

function envMs(env: EnvLike, name: string, fallback: number): number {
	const raw = env[name];
	if (raw === undefined || raw.trim() === "") return fallback;
	const n = Number(raw);
	return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

export function readConfig(env: EnvLike = process.env): RaceGuardConfig {
	return {
		enabled: !envBool(env, "RACE_GUARD_DISABLED", false),
		mode: /^warn$/i.test((env.RACE_GUARD_MODE ?? "").trim()) ? "warn" : "enforce",
		dedupe: envBool(env, "RACE_GUARD_DEDUPE", true),
		conflictPaths: envBool(env, "RACE_GUARD_CONFLICT_PATHS", true),
		repair: envBool(env, "RACE_GUARD_REPAIR", true),
		notify: envBool(env, "RACE_GUARD_NOTIFY", true),
		toolWarnMs: envMs(env, "RACE_GUARD_TOOL_WARN_MS", 5 * 60_000),
		toolAbortMs: envMs(env, "RACE_GUARD_TOOL_ABORT_MS", 0),
		logFile: (env.RACE_GUARD_LOG_FILE ?? "").trim(),
	};
}

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests and the selftest command)
// ---------------------------------------------------------------------------

/**
 * Deterministic, bounded fingerprint of a JSON-like value: object keys are sorted,
 * strings are hashed in place (no huge intermediate JSON), cycles are detected.
 */
export function fingerprintToolCall(toolName: string, args: unknown): string {
	let h1 = 0x811c9dc5;
	let h2 = 0x9e3779b9;
	let bytes = 0;
	const seen = new Set<object>();

	const mix = (s: string): void => {
		bytes += s.length;
		for (let i = 0; i < s.length; i++) {
			const c = s.charCodeAt(i);
			h1 ^= c;
			h1 = Math.imul(h1, 16777619);
			h2 ^= c;
			h2 = Math.imul(h2, 2246822519);
			h2 = (h2 << 13) | (h2 >>> 19);
		}
	};

	const walk = (v: unknown, depth: number): void => {
		if (depth > 24) {
			mix("<depth>");
			return;
		}
		if (v === null) {
			mix("null");
			return;
		}
		switch (typeof v) {
			case "string":
				mix(`s${v.length}:`);
				mix(v);
				return;
			case "number":
				mix(`n${Object.is(v, -0) ? "-0" : String(v)}`);
				return;
			case "boolean":
				mix(v ? "t" : "f");
				return;
			case "undefined":
				mix("u");
				return;
			case "bigint":
				mix(`b${v.toString()}`);
				return;
			case "function":
			case "symbol":
				mix(`x${String(v)}`);
				return;
			default: {
				const obj = v as object;
				if (seen.has(obj)) {
					mix("cycle");
					return;
				}
				seen.add(obj);
				if (Array.isArray(obj)) {
					mix(`[${obj.length}:`);
					for (let i = 0; i < obj.length; i++) {
						walk(obj[i], depth + 1);
						mix(",");
					}
					mix("]");
				} else {
					const keys = Object.keys(obj).sort();
					mix(`{${keys.length}:`);
					for (const key of keys) {
						mix(key);
						mix(":");
						walk((obj as Record<string, unknown>)[key], depth + 1);
						mix(";");
					}
					mix("}");
				}
				seen.delete(obj);
			}
		}
	};

	walk(args, 0);
	return `${toolName}\u0000${bytes.toString(36)}-${(h1 >>> 0).toString(36)}-${(h2 >>> 0).toString(36)}`;
}

export interface TranscriptRepairDetail {
	index: number;
	toolCallId?: string;
	toolName?: string;
	reason: string;
}

export interface TranscriptRepairResult {
	messages: any[];
	changed: boolean;
	orphanToolResults: number;
	duplicateToolResults: number;
	duplicateToolCallIds: number;
	details: TranscriptRepairDetail[];
}

/**
 * Remove toolResult messages that no provider can accept:
 *   - results with no preceding assistant tool call (including results for an
 *     assistant message Pi skips because its stopReason is error/aborted)
 *   - results after a user message or after another assistant message
 *   - duplicate results for the same toolCallId
 * Also counts duplicate toolCall ids inside one assistant message (reported,
 * not modified: rewriting assistant content changes model-visible history).
 *
 * Mirrors the pairing rules of Pi's provider transform: system/custom/summary
 * messages are transparent; user and assistant messages close pending results.
 */
export function repairTranscript(input: unknown): TranscriptRepairResult {
	const source = Array.isArray(input) ? input : [];
	const out: any[] = [];
	const details: TranscriptRepairDetail[] = [];
	let orphanToolResults = 0;
	let duplicateToolResults = 0;
	let duplicateToolCallIds = 0;
	let openCalls: Set<string> | null = null;
	let answered = new Set<string>();

	for (let i = 0; i < source.length; i++) {
		const msg: any = source[i];
		const role = msg && typeof msg === "object" ? msg.role : undefined;

		if (role === "assistant") {
			const ids = new Set<string>();
			const skipped = msg.stopReason === "error" || msg.stopReason === "aborted";
			const content = Array.isArray(msg.content) ? msg.content : [];
			const seenInMessage = new Set<string>();
			for (const block of content) {
				if (!block || block.type !== "toolCall" || typeof block.id !== "string") continue;
				if (seenInMessage.has(block.id)) {
					duplicateToolCallIds++;
				} else {
					seenInMessage.add(block.id);
				}
				if (!skipped) ids.add(block.id);
			}
			openCalls = ids;
			answered = new Set();
			out.push(msg);
			continue;
		}

		if (role === "user") {
			openCalls = null;
			answered = new Set();
			out.push(msg);
			continue;
		}

		if (role === "toolResult") {
			const id = typeof msg.toolCallId === "string" ? msg.toolCallId : undefined;
			const toolName = typeof msg.toolName === "string" ? msg.toolName : undefined;
			let reason: string | undefined;
			let duplicate = false;
			if (!id) {
				reason = "missing toolCallId";
			} else if (!openCalls || !openCalls.has(id)) {
				reason = "no matching preceding tool call";
			} else if (answered.has(id)) {
				reason = "duplicate result for the same tool call";
				duplicate = true;
			}
			if (reason) {
				if (duplicate) duplicateToolResults++;
				else orphanToolResults++;
				details.push({ index: i, toolCallId: id, toolName, reason });
				continue;
			}
			answered.add(id!);
			out.push(msg);
			continue;
		}

		// system / custom / bashExecution / branchSummary / compactionSummary: transparent.
		out.push(msg);
	}

	return {
		messages: out,
		changed: out.length !== source.length,
		orphanToolResults,
		duplicateToolResults,
		duplicateToolCallIds,
		details,
	};
}

export interface AuditFinding {
	rule: string;
	severity: "warning";
	message: string;
	line?: number;
}

function lineForMatch(source: string, re: RegExp): number | undefined {
	const match = re.exec(source);
	if (!match) return undefined;
	let line = 1;
	for (let i = 0; i < match.index; i++) {
		if (source.charCodeAt(i) === 10) line++;
	}
	return line;
}

/**
 * Advisory static audit of extension source for common race/bug hazards.
 * Heuristics only: it is meant to guide maintenance, never to block loading.
 */
export function auditExtensionSource(source: string, _filePath = "<memory>"): AuditFinding[] {
	const findings: AuditFinding[] = [];
	const timerRe = /\b(?:setTimeout|setInterval)\s*\(/;
	const hasTimers = timerRe.test(source);
	const hasShutdown = /["']session_shutdown["']/.test(source);
	const hasClear = /\b(?:clearTimeout|clearInterval)\s*\(/.test(source);

	if (hasTimers && !hasShutdown) {
		findings.push({
			rule: "timer-no-shutdown",
			severity: "warning",
			message: "creates timers but has no session_shutdown handler; timers can fire against a replaced session",
			line: lineForMatch(source, timerRe),
		});
	}
	if (hasTimers && !hasClear) {
		findings.push({
			rule: "timer-not-cleared",
			severity: "warning",
			message: "creates timers but never calls clearTimeout/clearInterval",
			line: lineForMatch(source, timerRe),
		});
	}
	const busRe = /\bpi\.events\.on\s*\(/;
	if (busRe.test(source) && !hasShutdown) {
		findings.push({
			rule: "bus-subscription-no-shutdown",
			severity: "warning",
			message: "subscribes to pi.events but has no session_shutdown cleanup; listeners can leak into a replaced session",
			line: lineForMatch(source, busRe),
		});
	}
	const toolCallRe = /pi\.on\s*\(\s*["']tool_call["']/;
	if (toolCallRe.test(source) && !/\btry\s*\{/.test(source)) {
		findings.push({
			rule: "tool-call-handler-no-try",
			severity: "warning",
			message: "registers a tool_call handler without any try/catch; a thrown error blocks the tool call",
			line: lineForMatch(source, toolCallRe),
		});
	}
	return findings;
}

export interface StaticRegistrations {
	tools: string[];
	commands: string[];
}

/** Approximate extraction of literal tool/command names registered by an extension file. */
export function extractStaticRegistrations(source: string): StaticRegistrations {
	const tools = new Set<string>();
	const commands = new Set<string>();
	const toolRe = /\.registerTool\s*\(\s*\{[\s\S]{0,600}?\bname\s*:\s*["'`]([^"'`]+)["'`]/g;
	const commandRe = /\.registerCommand\s*\(\s*["'`]([^"'`]+)["'`]/g;
	for (const match of source.matchAll(toolRe)) {
		if (match[1]) tools.add(match[1]);
	}
	for (const match of source.matchAll(commandRe)) {
		if (match[1]) commands.add(match[1]);
	}
	return { tools: [...tools], commands: [...commands] };
}

// Known read-only tools (in addition to MCP/extension annotations.readOnlyHint).
const READ_ONLY_TOOL_NAMES = new Set([
	"read",
	"ls",
	"grep",
	"find",
	"glob",
	"web_search",
	"fetch_content",
	"get_search_content",
	"source_check",
	"get_subagent_result",
	"get_goal",
	"list_directory",
	"search_files",
]);

export function isReadOnlyTool(toolName: string, info?: any): boolean {
	if (READ_ONLY_TOOL_NAMES.has(toolName)) return true;
	return info?.annotations?.readOnlyHint === true;
}

// Custom mutating tools whose args name a file path can race each other.
// Built-in write/edit already use Pi's withFileMutationQueue, so they are excluded
// from the path-conflict guard (they still get exact-duplicate suppression).
const CORE_FILE_MUTATORS = new Set(["write", "edit"]);
const FILE_MUTATOR_NAME = /(write|edit|patch|append|save|delete|remove|move|rename|create|update|replace|insert|put|upload|copy|chmod|truncate)/i;

function isPathConflictEligible(toolName: string, info?: any): boolean {
	if (CORE_FILE_MUTATORS.has(toolName)) return false;
	if (isReadOnlyTool(toolName, info)) return false;
	return FILE_MUTATOR_NAME.test(toolName);
}

const PATH_KEYS = ["path", "file_path", "filePath", "file", "target_file", "targetFile", "filename", "file_name", "destination", "dest"];

function extractPathTarget(cwd: string | undefined, args: unknown): string | undefined {
	if (!args || typeof args !== "object") return undefined;
	const record = args as Record<string, unknown>;
	for (const key of PATH_KEYS) {
		const value = record[key];
		if (typeof value !== "string") continue;
		const trimmed = value.trim();
		if (!trimmed || trimmed.length > 1024) continue;
		try {
			return path.resolve(cwd || process.cwd(), trimmed);
		} catch {
			return undefined;
		}
	}
	return undefined;
}

function sanitizeInline(value: unknown, max = 140): string {
	const text = String(value ?? "")
		// eslint-disable-next-line no-control-regex
		.replace(/[\x00-\x1f\x7f-\x9f]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text;
}

function summarizeToolCall(toolName: string, args: unknown): string {
	if (!args || typeof args !== "object") return toolName;
	const record = args as Record<string, unknown>;
	if (toolName === "bash" || toolName === "powershell") {
		const command = typeof record.command === "string" ? sanitizeInline(record.command, 100) : "";
		return command ? `${toolName}(${command})` : toolName;
	}
	for (const key of PATH_KEYS) {
		const value = record[key];
		if (typeof value === "string" && value.trim()) {
			return `${toolName}(${sanitizeInline(value, 100)})`;
		}
	}
	return toolName;
}

function shortId(id: unknown): string {
	const text = String(id ?? "");
	if (text.length <= 12) return text;
	return `${text.slice(0, 6)}…${text.slice(-4)}`;
}

function errorMessage(err: unknown): string {
	if (err instanceof Error) return err.message;
	return typeof err === "string" ? err : String(err);
}

function formatDuration(ms: number): string {
	const s = Math.max(0, Math.round(ms / 1000));
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	return `${m}m${s % 60 ? `${s % 60}s` : ""}`;
}

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

interface Incident {
	at: number;
	kind: string;
	message: string;
	toolName?: string;
	toolCallId?: string;
	details?: Record<string, unknown>;
}

interface ToolRecord {
	seq: number;
	toolCallId: string;
	toolName: string;
	startedAt: number;
	parentToolCallId?: string;
	preflighted: boolean;
	blockedByGuard?: boolean;
	fingerprint?: string;
	pathMutating?: boolean;
	pathTarget?: string;
	summary?: string;
	slowTimer?: ReturnType<typeof setTimeout>;
	abortTimer?: ReturnType<typeof setTimeout>;
	slowReported?: boolean;
	aborted?: boolean;
}

interface UiRef {
	ui: any;
	hasUI: boolean;
}

const MAX_INCIDENTS = 200;
const MAX_REPAIR_SIGNATURES = 200;
const MAX_ACTIVE_TOOL_RECORDS = 512;

function uiRefFromCtx(ctx: any): UiRef | undefined {
	if (!ctx || typeof ctx !== "object") return undefined;
	return { ui: ctx.ui, hasUI: ctx.hasUI === true };
}

function resolveAgentDir(): string {
	const envDir = process.env.PI_CODING_AGENT_DIR;
	if (envDir && envDir.trim()) return envDir.trim();
	const argv = process.argv;
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--agent-dir" && argv[i + 1]) return argv[i + 1];
		if (arg.startsWith("--agent-dir=")) return arg.slice("--agent-dir=".length);
	}
	return path.join(os.homedir(), ".pi", "agent");
}

function isExtensionFilename(name: string): boolean {
	if (name.endsWith(".d.ts")) return false;
	return name.endsWith(".ts") || name.endsWith(".js");
}

function scanExtensionsDir(
	dir: string,
	selfSkippedBaseNames: Set<string>,
): {
	files: number;
	findings: Array<AuditFinding & { file: string }>;
	toolRegistrations: Map<string, string[]>;
	commandRegistrations: Map<string, string[]>;
} {
	const result = {
		files: 0,
		findings: [] as Array<AuditFinding & { file: string }>,
		toolRegistrations: new Map<string, string[]>(),
		commandRegistrations: new Map<string, string[]>(),
	};
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return result;
	}
	const candidates: string[] = [];
	for (const entry of entries) {
		const full = path.join(dir, entry.name);
		try {
			if ((entry.isFile() || entry.isSymbolicLink()) && isExtensionFilename(entry.name)) {
				candidates.push(full);
			} else if (entry.isDirectory() || entry.isSymbolicLink()) {
				const tsIndex = path.join(full, "index.ts");
				const jsIndex = path.join(full, "index.js");
				if (fs.existsSync(tsIndex)) candidates.push(tsIndex);
				else if (fs.existsSync(jsIndex)) candidates.push(jsIndex);
			}
		} catch {
			// ignore unreadable entries
		}
	}
	for (const file of candidates) {
		if (selfSkippedBaseNames.has(path.basename(file))) continue;
		try {
			const stat = fs.statSync(file);
			if (!stat.isFile() || stat.size > 1024 * 1024) continue;
			const source = fs.readFileSync(file, "utf8");
			result.files++;
			for (const finding of auditExtensionSource(source, file)) {
				result.findings.push({ ...finding, file });
			}
			const registrations = extractStaticRegistrations(source);
			for (const name of registrations.tools) {
				const list = result.toolRegistrations.get(name) ?? [];
				list.push(file);
				result.toolRegistrations.set(name, list);
			}
			for (const name of registrations.commands) {
				const list = result.commandRegistrations.get(name) ?? [];
				list.push(file);
				result.commandRegistrations.set(name, list);
			}
		} catch {
			// ignore unreadable files
		}
	}
	return result;
}

function shortenPath(file: string): string {
	const home = os.homedir();
	if (home && file.startsWith(`${home}/`)) return `~/${file.slice(home.length + 1)}`;
	return file;
}

export default function raceGuard(pi: ExtensionAPI): void {
	const cfg = readConfig();

	let epoch = 0;
	let sessionLive = false;
	let implicitSession = false;
	let shutDown = false;
	let currentSessionId: string | undefined;
	let sessionUiRef: UiRef | undefined;

	let runActive = false;
	let runId = 0;
	let turnActive = false;
	let turnIndex = -1;

	let nextToolSeq = 0;
	const activeTools: ToolRecord[] = [];

	const incidents: Incident[] = [];
	const incidentCounts = new Map<string, number>();
	const lastNotifyAt = new Map<string, number>();
	const seenRepairSignatures = new Set<string>();
	const counters = {
		toolCallsSeen: 0,
		duplicatesDetected: 0,
		duplicatesBlocked: 0,
		conflictsDetected: 0,
		conflictsBlocked: 0,
		staleToolCallsBlocked: 0,
		transcriptRepairs: 0,
		orphanToolResultsRemoved: 0,
		duplicateToolResultsRemoved: 0,
		internalErrors: 0,
	};

	// tool info cache for annotation-aware dedupe decisions
	let toolInfoByName = new Map<string, any>();
	let lastToolInfoRefresh = 0;

	function refreshToolInfo(): void {
		lastToolInfoRefresh = Date.now();
		try {
			const all = pi.getAllTools();
			const next = new Map<string, any>();
			if (Array.isArray(all)) {
				for (const tool of all) {
					if (tool && typeof (tool as any).name === "string") next.set((tool as any).name, tool);
				}
			}
			toolInfoByName = next;
		} catch {
			// keep previous cache
		}
	}

	function getToolInfo(toolName: string): any {
		let info = toolInfoByName.get(toolName);
		if (info !== undefined) return info;
		if (Date.now() - lastToolInfoRefresh > 1000) refreshToolInfo();
		info = toolInfoByName.get(toolName);
		return info;
	}

	function enforcing(): boolean {
		return cfg.enabled && cfg.mode === "enforce";
	}

	function activeEnforce(): boolean {
		return enforcing() && sessionLive && !shutDown;
	}

	function notifyRateLimited(kind: string, message: string, ref: UiRef | undefined): void {
		if (!cfg.notify || !ref || !ref.hasUI || !ref.ui) return;
		const now = Date.now();
		const last = lastNotifyAt.get(kind) ?? 0;
		if (now - last < 1200) return;
		lastNotifyAt.set(kind, now);
		try {
			ref.ui.notify(`race-guard: ${message}`, "warning");
		} catch {
			// UI may be gone or replaced; notifications are best-effort
		}
	}

	function recordIncident(
		kind: string,
		message: string,
		opts: { toolName?: string; toolCallId?: string; details?: Record<string, unknown>; notify?: UiRef } = {},
	): void {
		const incident: Incident = {
			at: Date.now(),
			kind,
			message: sanitizeInline(message, 400),
			toolName: opts.toolName ? sanitizeInline(opts.toolName, 80) : undefined,
			toolCallId: opts.toolCallId ? String(opts.toolCallId) : undefined,
			details: opts.details,
		};
		incidentCounts.set(kind, (incidentCounts.get(kind) ?? 0) + 1);
		incidents.push(incident);
		if (incidents.length > MAX_INCIDENTS) incidents.splice(0, incidents.length - MAX_INCIDENTS);
		if (cfg.logFile) {
			try {
				const dir = path.dirname(cfg.logFile);
				if (dir && dir !== ".") fs.mkdirSync(dir, { recursive: true });
				fs.appendFileSync(cfg.logFile, `${JSON.stringify(incident)}\n`, "utf8");
			} catch {
				// logging is best-effort
			}
		}
		notifyRateLimited(kind, incident.message, opts.notify);
	}

	function safe<T>(label: string, fn: () => T): T | undefined {
		try {
			return fn();
		} catch (err) {
			try {
				counters.internalErrors++;
				recordIncident("guard-internal-error", `${label}: ${errorMessage(err)}`);
			} catch {
				// never let the guard's own error escape
			}
			return undefined;
		}
	}

	function getSessionId(ctx: any): string | undefined {
		try {
			const id = ctx?.sessionManager?.getSessionId?.();
			return typeof id === "string" ? id : undefined;
		} catch {
			return undefined;
		}
	}

	function clearRecordTimers(rec: ToolRecord): void {
		if (rec.slowTimer) {
			clearTimeout(rec.slowTimer);
			rec.slowTimer = undefined;
		}
		if (rec.abortTimer) {
			clearTimeout(rec.abortTimer);
			rec.abortTimer = undefined;
		}
	}

	function clearAllToolRecords(): ToolRecord[] {
		const removed = activeTools.splice(0, activeTools.length);
		for (const rec of removed) clearRecordTimers(rec);
		return removed;
	}

	function scheduleWatchdog(rec: ToolRecord, startEpoch: number, ctx: any): void {
		const warnMs = cfg.toolWarnMs;
		const abortMs = cfg.toolAbortMs;
		const recordStillActive = (): boolean => {
			if (!sessionLive || shutDown || epoch !== startEpoch) return false;
			return activeTools.includes(rec);
		};

		if (warnMs > 0) {
			rec.slowTimer = setTimeout(() => {
				rec.slowTimer = undefined;
				if (!cfg.enabled || rec.slowReported || !recordStillActive()) return;
				rec.slowReported = true;
				const elapsed = Date.now() - rec.startedAt;
				const msg = `${rec.toolName} has been running for ${formatDuration(elapsed)}${rec.summary ? ` (${rec.summary})` : ""}`;
				recordIncident("tool-slow", msg, {
					toolName: rec.toolName,
					toolCallId: rec.toolCallId,
					details: { elapsedMs: elapsed },
					notify: sessionUiRef,
				});
			}, warnMs);
			rec.slowTimer.unref?.();
		}

		if (abortMs > 0) {
			rec.abortTimer = setTimeout(() => {
				rec.abortTimer = undefined;
				if (!cfg.enabled || rec.aborted || !recordStillActive()) return;
				rec.aborted = true;
				const elapsed = Date.now() - rec.startedAt;
				const msg = `aborting stuck run: ${rec.toolName} ran longer than ${formatDuration(abortMs)}`;
				recordIncident("tool-abort", msg, {
					toolName: rec.toolName,
					toolCallId: rec.toolCallId,
					details: { elapsedMs: elapsed, abortMs },
					notify: sessionUiRef,
				});
				try {
					ctx?.abort?.();
				} catch {
					// context may have gone stale between the epoch check and the call
				}
			}, abortMs);
			rec.abortTimer.unref?.();
		}
	}

	function clearRepairSignatures(): void {
		seenRepairSignatures.clear();
	}

	function rememberRepairSignature(signature: string): boolean {
		if (seenRepairSignatures.has(signature)) return false;
		if (seenRepairSignatures.size >= MAX_REPAIR_SIGNATURES) {
			const first = seenRepairSignatures.values().next();
			if (!first.done) seenRepairSignatures.delete(first.value);
		}
		seenRepairSignatures.add(signature);
		return true;
	}

	function repairSignature(result: TranscriptRepairResult): string {
		// Indices shift when the same transcript is seen with/without leading system
		// messages; the repaired issue itself is what identifies a repeated repair.
		const parts = result.details
			.map((d) => `${d.reason}:${d.toolCallId ?? ""}:${d.toolName ?? ""}`)
			.sort();
		if (result.duplicateToolCallIds > 0) parts.push(`duplicate-call-ids:${result.duplicateToolCallIds}`);
		return parts.join("|");
	}

	function beginSession(ctx: any, implicit: boolean): void {
		epoch++;
		sessionLive = true;
		implicitSession = implicit;
		shutDown = false;
		currentSessionId = getSessionId(ctx);
		sessionUiRef = uiRefFromCtx(ctx);
		runActive = false;
		turnActive = false;
		turnIndex = -1;
		lastNotifyAt.clear();
		clearAllToolRecords();
		clearRepairSignatures();
		refreshToolInfo();
	}

	/**
	 * Some SDK hosts deliver events before session_start (or never bind extensions,
	 * so session_start never fires). Bind lazily on the first real event instead of
	 * silently disabling the guard. Events after session_shutdown stay fenced.
	 */
	function ensureLiveSession(ctx: any): boolean {
		if (shutDown) return false;
		if (!sessionLive) beginSession(ctx, true);
		return true;
	}

	// -----------------------------------------------------------------------
	// Session lifecycle
	// -----------------------------------------------------------------------

	pi.on("session_start", (_event, ctx) => {
		safe("session_start", () => {
			if (sessionLive && !implicitSession && cfg.enabled) {
				recordIncident("session-start-overlap", "session_start fired while a previous session was still active", {
					notify: uiRefFromCtx(ctx),
				});
			}
			beginSession(ctx, false);
		});
	});

	pi.on("session_shutdown", () => {
		safe("session_shutdown", () => {
			const interrupted = activeTools.length > 0;
			clearAllToolRecords();
			if (interrupted && cfg.enabled) {
				recordIncident("shutdown-with-inflight-tools", "session shut down while tool calls were still in flight");
			}
			runActive = false;
			turnActive = false;
			turnIndex = -1;
			sessionLive = false;
			implicitSession = false;
			shutDown = true;
			epoch++;
			sessionUiRef = undefined;
			clearRepairSignatures();
		});
	});

	pi.on("session_tree", () => {
		safe("session_tree", () => clearRepairSignatures());
	});

	pi.on("session_compact", () => {
		safe("session_compact", () => clearRepairSignatures());
	});

	// -----------------------------------------------------------------------
	// Agent / turn lifecycle anomaly detection
	// -----------------------------------------------------------------------

	pi.on("agent_start", (_event, ctx) => {
		safe("agent_start", () => {
			if (!ensureLiveSession(ctx)) {
				if (cfg.enabled) recordIncident("event-after-shutdown", "agent_start arrived after session_shutdown", { notify: uiRefFromCtx(ctx) });
				return;
			}
			if (runActive && cfg.enabled) {
				recordIncident("agent-start-overlap", `agent_start arrived while run #${runId} was still active`, {
					notify: uiRefFromCtx(ctx),
				});
			}
			const stale = clearAllToolRecords();
			if (stale.length > 0 && cfg.enabled) {
				recordIncident("stale-tool-records", `cleared ${stale.length} stale tool record(s) at agent_start`, {
					notify: uiRefFromCtx(ctx),
				});
			}
			runId++;
			runActive = true;
			turnActive = false;
		});
	});

	pi.on("turn_start", (event, ctx) => {
		safe("turn_start", () => {
			if (!ensureLiveSession(ctx)) {
				if (cfg.enabled) recordIncident("event-after-shutdown", "turn_start arrived after session_shutdown", { notify: uiRefFromCtx(ctx) });
				return;
			}
			if (turnActive && cfg.enabled) {
				recordIncident("turn-start-overlap", `turn_start arrived while turn ${turnIndex} was still open`, {
					notify: uiRefFromCtx(ctx),
				});
			}
			turnActive = true;
			turnIndex = typeof (event as any).turnIndex === "number" ? (event as any).turnIndex : turnIndex + 1;
		});
	});

	pi.on("turn_end", (event, ctx) => {
		safe("turn_end", () => {
			if (!ensureLiveSession(ctx)) {
				if (cfg.enabled) recordIncident("event-after-shutdown", "turn_end arrived after session_shutdown", { notify: uiRefFromCtx(ctx) });
				return;
			}
			if (!turnActive && cfg.enabled) {
				recordIncident("turn-end-without-start", "turn_end arrived without a matching turn_start", {
					notify: uiRefFromCtx(ctx),
				});
			}
			turnActive = false;
			const stale = clearAllToolRecords();
			if (stale.length > 0 && cfg.enabled) {
				recordIncident("tool-end-missing", `${stale.length} tool call(s) never emitted tool_execution_end before turn_end`, {
					notify: uiRefFromCtx(ctx),
				});
			}
		});
	});

	pi.on("agent_end", (_event, ctx) => {
		safe("agent_end", () => {
			if (!ensureLiveSession(ctx)) {
				if (cfg.enabled) recordIncident("event-after-shutdown", "agent_end arrived after session_shutdown", { notify: uiRefFromCtx(ctx) });
				return;
			}
			if (!runActive && cfg.enabled) {
				recordIncident("agent-end-without-start", "agent_end arrived without a matching agent_start", {
					notify: uiRefFromCtx(ctx),
				});
			}
			runActive = false;
			turnActive = false;
			const stale = clearAllToolRecords();
			if (stale.length > 0 && cfg.enabled) {
				recordIncident("tool-end-missing", `${stale.length} tool call(s) never emitted tool_execution_end before agent_end`, {
					notify: uiRefFromCtx(ctx),
				});
			}
		});
	});

	pi.on("agent_settled", (_event, ctx) => {
		safe("agent_settled", () => {
			if (!ensureLiveSession(ctx)) {
				if (cfg.enabled) recordIncident("event-after-shutdown", "agent_settled arrived after session_shutdown", { notify: uiRefFromCtx(ctx) });
				return;
			}
			if (runActive && cfg.enabled) {
				recordIncident("agent-settled-while-running", `agent_settled arrived while run #${runId} was still marked active`, {
					notify: uiRefFromCtx(ctx),
				});
			}
			runActive = false;
			turnActive = false;
			const stale = clearAllToolRecords();
			if (stale.length > 0 && cfg.enabled) {
				recordIncident("tool-end-missing", `${stale.length} tool call(s) never emitted tool_execution_end before agent_settled`, {
					notify: uiRefFromCtx(ctx),
				});
			}
		});
	});

	// -----------------------------------------------------------------------
	// Tool execution tracking + duplicate/conflict guard
	// -----------------------------------------------------------------------

	pi.on("tool_execution_start", (event, ctx) => {
		safe("tool_execution_start", () => {
			if (!ensureLiveSession(ctx)) {
				if (cfg.enabled) recordIncident("event-after-shutdown", "tool_execution_start arrived after session_shutdown", { notify: uiRefFromCtx(ctx) });
				return;
			}
			const id = String((event as any).toolCallId ?? "");
			const name = String((event as any).toolName ?? "unknown");
			if (activeTools.some((r) => r.toolCallId === id) && cfg.enabled) {
				recordIncident("duplicate-tool-call-id", `tool_execution_start reused active toolCallId ${shortId(id)} (${name})`, {
					toolName: name,
					toolCallId: id || undefined,
					notify: uiRefFromCtx(ctx),
				});
			}
			if (activeTools.length >= MAX_ACTIVE_TOOL_RECORDS) {
				const dropped = activeTools.shift();
				if (dropped) clearRecordTimers(dropped);
				if (cfg.enabled) {
					recordIncident("tool-record-overflow", `more than ${MAX_ACTIVE_TOOL_RECORDS} concurrent tool records; dropped oldest record`, {
						notify: uiRefFromCtx(ctx),
					});
				}
			}
			const rec: ToolRecord = {
				seq: ++nextToolSeq,
				toolCallId: id,
				toolName: name,
				startedAt: Date.now(),
				parentToolCallId: typeof (event as any).parentToolCallId === "string" ? (event as any).parentToolCallId : undefined,
				preflighted: false,
				summary: name,
			};
			activeTools.push(rec);
			if (cfg.enabled && (cfg.toolWarnMs > 0 || cfg.toolAbortMs > 0)) {
				scheduleWatchdog(rec, epoch, ctx);
			}
		});
	});

	pi.on("tool_call", (event, ctx) => {
		return safe("tool_call", () => {
			if (!ensureLiveSession(ctx)) {
				const staleName = String((event as any).toolName ?? "unknown");
				const staleId = String((event as any).toolCallId ?? "");
				if (cfg.enabled) {
					recordIncident("event-after-shutdown", "tool_call arrived after session_shutdown", {
						toolName: staleName,
						toolCallId: staleId || undefined,
						notify: uiRefFromCtx(ctx),
					});
					if (enforcing()) {
						counters.staleToolCallsBlocked++;
						return {
							block: true,
							reason:
								"race-guard blocked a tool call that arrived after session_shutdown " +
								"(stale session context). Do not retry it in the old session.",
						};
					}
				}
				return undefined;
			}

			const name = String((event as any).toolName ?? "unknown");
			const id = String((event as any).toolCallId ?? "");
			const args = (event as any).input;
			const ctxSession = getSessionId(ctx);
			const sessionMismatch = Boolean(cfg.enabled && ctxSession && currentSessionId && ctxSession !== currentSessionId);
			if (sessionMismatch) {
				recordIncident(
					"session-mismatch",
					`tool_call reported session ${shortId(ctxSession)} while race-guard is bound to ${shortId(currentSessionId)}`,
					{ toolName: name, toolCallId: id || undefined, notify: uiRefFromCtx(ctx) },
				);
			}

			// Find the record created by tool_execution_start for this call; create one
			// if the event arrived without a start (nested/synthetic calls).
			let rec = activeTools.find((r) => r.toolCallId === id && !r.preflighted && !r.blockedByGuard);
			if (!rec) {
				if (activeTools.some((r) => r.toolCallId === id) && cfg.enabled) {
					recordIncident("duplicate-tool-call-id", `tool_call reused active toolCallId ${shortId(id)} (${name})`, {
						toolName: name,
						toolCallId: id || undefined,
						notify: uiRefFromCtx(ctx),
					});
				}
				rec = {
					seq: ++nextToolSeq,
					toolCallId: id,
					toolName: name,
					startedAt: Date.now(),
					parentToolCallId: typeof (event as any).parentToolCallId === "string" ? (event as any).parentToolCallId : undefined,
					preflighted: false,
					summary: name,
				};
				activeTools.push(rec);
			}

			counters.toolCallsSeen++;
			rec.toolName = name;
			rec.summary = summarizeToolCall(name, args);
			rec.fingerprint = fingerprintToolCall(name, args);

			const info = getToolInfo(name);
			const dedupeEligible = !isReadOnlyTool(name, info);
			const pathEligible = cfg.conflictPaths && isPathConflictEligible(name, info);
			rec.pathMutating = pathEligible;
			rec.pathTarget = pathEligible ? extractPathTarget(ctx?.cwd, args) : undefined;

			if (!cfg.enabled) {
				rec.preflighted = true;
				return undefined;
			}

			if (sessionMismatch && enforcing() && !isReadOnlyTool(name, info)) {
				counters.staleToolCallsBlocked++;
				rec.blockedByGuard = true;
				return {
					block: true,
					reason:
						`race-guard blocked ${name}: the tool call arrived from stale session ` +
						`${shortId(ctxSession)} while the active session is ${shortId(currentSessionId)}.`,
				};
			}

			if (cfg.dedupe && dedupeEligible && rec.fingerprint) {
				const duplicate = activeTools.find(
					(r) => r !== rec && r.preflighted && !r.blockedByGuard && r.fingerprint === rec.fingerprint,
				);
				if (duplicate) {
					counters.duplicatesDetected++;
					const message = `duplicate concurrent ${rec.summary ?? name} call (already queued as ${shortId(duplicate.toolCallId)})`;
					recordIncident("duplicate-tool-call", message, {
						toolName: name,
						toolCallId: id || undefined,
						details: { otherToolCallId: duplicate.toolCallId, summary: rec.summary },
						notify: uiRefFromCtx(ctx),
					});
					if (activeEnforce()) {
						counters.duplicatesBlocked++;
						rec.blockedByGuard = true;
						return {
							block: true,
							reason:
								`race-guard suppressed a duplicate concurrent call to ${name} with identical arguments ` +
								`(already queued as ${duplicate.toolCallId}). Do not re-issue the call; wait for the first call's result instead.`,
						};
					}
				}
			}

			if (cfg.conflictPaths && rec.pathMutating && rec.pathTarget && rec.fingerprint) {
				const conflict = activeTools.find(
					(r) =>
						r !== rec &&
						r.preflighted &&
						!r.blockedByGuard &&
						r.pathMutating &&
						r.pathTarget === rec.pathTarget &&
						r.fingerprint !== rec.fingerprint,
				);
				if (conflict) {
					counters.conflictsDetected++;
					const relPath = (() => {
						try {
							return path.relative(ctx?.cwd || process.cwd(), rec.pathTarget!) || rec.pathTarget!;
						} catch {
							return rec.pathTarget!;
						}
					})();
					const message = `conflicting concurrent mutation of ${shortenPath(relPath)} by ${conflict.toolName} and ${name}`;
					recordIncident("conflicting-tool-call", message, {
						toolName: name,
						toolCallId: id || undefined,
						details: { otherToolCallId: conflict.toolCallId, otherToolName: conflict.toolName, path: rec.pathTarget },
						notify: uiRefFromCtx(ctx),
					});
					if (activeEnforce()) {
						counters.conflictsBlocked++;
						rec.blockedByGuard = true;
						return {
							block: true,
							reason:
								`race-guard blocked a concurrent ${name} call on ${relPath}: ${conflict.toolName} ` +
								`(tool call ${conflict.toolCallId}) is already mutating the same path with different arguments. ` +
								`Retry after that call finishes.`,
						};
					}
				}
			}

			rec.preflighted = true;
			return undefined;
		});
	});

	pi.on("tool_execution_end", (event, ctx) => {
		safe("tool_execution_end", () => {
			const id = String((event as any).toolCallId ?? "");
			const name = String((event as any).toolName ?? "");
			// Prefer a same-name record; fall back to the first id match (duplicate ids).
			let index = activeTools.findIndex((r) => r.toolCallId === id && (!name || r.toolName === name));
			if (index < 0) index = activeTools.findIndex((r) => r.toolCallId === id);
			if (index < 0) {
				if (cfg.enabled && ensureLiveSession(ctx)) {
					recordIncident(
						"tool-end-without-start",
						`tool_execution_end for unknown tool call ${shortId(id) || "(no id)"}${name ? ` (${name})` : ""}`,
						{ toolName: name || undefined, toolCallId: id || undefined, notify: uiRefFromCtx(ctx) },
					);
				}
				return;
			}
			const [rec] = activeTools.splice(index, 1);
			if (rec) clearRecordTimers(rec);
		});
	});

	// -----------------------------------------------------------------------
	// Message / transcript integrity
	// -----------------------------------------------------------------------

	pi.on("message_end", (event, ctx) => {
		safe("message_end", () => {
			if (!cfg.enabled || !ensureLiveSession(ctx)) return;
			const msg: any = (event as any).message;
			if (!msg || msg.role !== "assistant" || !Array.isArray(msg.content)) return;
			const seen = new Set<string>();
			let duplicates = 0;
			for (const block of msg.content) {
				if (!block || block.type !== "toolCall" || typeof block.id !== "string") continue;
				if (seen.has(block.id)) duplicates++;
				else seen.add(block.id);
			}
			if (duplicates > 0) {
				recordIncident("duplicate-tool-call-id", `assistant message contains ${duplicates} duplicate toolCall id(s)`, {
					notify: uiRefFromCtx(ctx),
				});
			}
		});
	});

	const handleContext = (event: any, ctx: any): { messages: any[] } | undefined => {
		if (!cfg.enabled || !ensureLiveSession(ctx)) return undefined;
		const messages = Array.isArray(event?.messages) ? event.messages : [];
		const result = repairTranscript(messages);
		const issues = result.orphanToolResults + result.duplicateToolResults + result.duplicateToolCallIds;
		if (issues > 0) {
			const sig = repairSignature(result);
			if (rememberRepairSignature(sig)) {
				counters.transcriptRepairs++;
				counters.orphanToolResultsRemoved += result.orphanToolResults;
				counters.duplicateToolResultsRemoved += result.duplicateToolResults;
				const bits: string[] = [];
				if (result.orphanToolResults) bits.push(`${result.orphanToolResults} orphaned tool result(s)`);
				if (result.duplicateToolResults) bits.push(`${result.duplicateToolResults} duplicate tool result(s)`);
				if (result.duplicateToolCallIds) bits.push(`${result.duplicateToolCallIds} duplicate tool-call id(s)`);
				const enforced = activeEnforce() && cfg.repair && (result.orphanToolResults + result.duplicateToolResults) > 0;
				recordIncident(
					"transcript-repair",
					`transcript check found ${bits.join(", ")}; ${enforced ? "filtered for this request" : "left unchanged (warn / repair off)"}`,
					{
						notify: uiRefFromCtx(ctx),
						details: {
							orphanToolResults: result.orphanToolResults,
							duplicateToolResults: result.duplicateToolResults,
							duplicateToolCallIds: result.duplicateToolCallIds,
						},
					},
				);
			}
		}
		if (activeEnforce() && cfg.repair && result.changed && (result.orphanToolResults + result.duplicateToolResults) > 0) {
			return { messages: result.messages };
		}
		return undefined;
	};

	pi.on("context", (event, ctx) => safe("context", () => handleContext(event, ctx)));
	pi.on("context_with_system", (event, ctx) => safe("context_with_system", () => handleContext(event, ctx)));

	// -----------------------------------------------------------------------
	// Diagnostics / command
	// -----------------------------------------------------------------------

	function formatIncident(incident: Incident): string {
		const time = new Date(incident.at).toISOString().slice(11, 19);
		const target = incident.toolName
			? ` [${incident.toolName}${incident.toolCallId ? `#${shortId(incident.toolCallId)}` : ""}]`
			: "";
		return `${time} ${incident.kind}${target}: ${incident.message}`;
	}

	function statusLines(): string[] {
		const state = runActive ? (turnActive ? `running turn ${turnIndex}` : "running") : "idle";
		const lines: string[] = [];
		lines.push(`race-guard: ${cfg.enabled ? "on" : "off"} (${cfg.mode}) | session ${currentSessionId ? shortId(currentSessionId) : "none"} | ${state} | epoch ${epoch}`);
		lines.push(
			`guards: dedupe=${cfg.dedupe ? "on" : "off"} conflict-paths=${cfg.conflictPaths ? "on" : "off"} repair=${cfg.repair ? "on" : "off"} ` +
				`notify=${cfg.notify ? "on" : "off"} tool-warn=${cfg.toolWarnMs > 0 ? `${formatDuration(cfg.toolWarnMs)}` : "off"} ` +
				`tool-abort=${cfg.toolAbortMs > 0 ? `${formatDuration(cfg.toolAbortMs)}` : "off"}`,
		);
		lines.push(
			`counters: tool_calls=${counters.toolCallsSeen} duplicates=${counters.duplicatesDetected}/${counters.duplicatesBlocked} blocked ` +
				`conflicts=${counters.conflictsDetected}/${counters.conflictsBlocked} blocked stale_blocked=${counters.staleToolCallsBlocked}`,
		);
		lines.push(
			`integrity: transcript_repairs=${counters.transcriptRepairs} ` +
				`(orphans=${counters.orphanToolResultsRemoved}, duplicate_results=${counters.duplicateToolResultsRemoved}) ` +
				`internal_errors=${counters.internalErrors}`,
		);
		if (activeTools.length === 0) {
			lines.push("in-flight tools: none");
		} else {
			lines.push(`in-flight tools: ${activeTools.length}`);
			for (const rec of activeTools.slice(0, 8)) {
				lines.push(
					`  - ${rec.toolName}${rec.summary && rec.summary !== rec.toolName ? ` ${rec.summary}` : ""} (${shortId(rec.toolCallId) || "no id"}, ${formatDuration(Date.now() - rec.startedAt)})${rec.blockedByGuard ? " [blocked]" : ""}`,
				);
			}
			if (activeTools.length > 8) lines.push(`  … ${activeTools.length - 8} more`);
		}
		const counts = [...incidentCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12);
		lines.push(`incident kinds: ${counts.length ? counts.map(([k, n]) => `${k}=${n}`).join(", ") : "none"}`);
		const recent = incidents.slice(-8);
		if (recent.length > 0) {
			lines.push("recent incidents:");
			for (const incident of recent) lines.push(`  ${formatIncident(incident)}`);
		}
		return lines;
	}

	function reportLines(limit: number): string[] {
		const lines = statusLines();
		const selected = incidents.slice(-Math.max(1, Math.min(limit, MAX_INCIDENTS)));
		lines.push(`incidents (last ${selected.length} of ${incidents.length}):`);
		if (selected.length === 0) lines.push("  none");
		for (const incident of selected) lines.push(`  ${formatIncident(incident)}`);
		return lines;
	}

	function runSelfTest(): string[] {
		const lines = ["race-guard selftest:"];
		let passed = 0;
		let failed = 0;
		const check = (name: string, condition: boolean): void => {
			if (condition) {
				passed++;
				lines.push(`  ok   ${name}`);
			} else {
				failed++;
				lines.push(`  FAIL ${name}`);
			}
		};

		check("fingerprint is key-order independent", fingerprintToolCall("x", { a: 1, b: 2 }) === fingerprintToolCall("x", { b: 2, a: 1 }));
		check("fingerprint distinguishes different arguments", fingerprintToolCall("x", { a: 1 }) !== fingerprintToolCall("x", { a: 2 }));
		check("fingerprint distinguishes tool names", fingerprintToolCall("x", {}) !== fingerprintToolCall("y", {}));
		check("read-only tools are recognised", isReadOnlyTool("read", undefined) && !isReadOnlyTool("bash", undefined));
		check(
			"annotation readOnlyHint is honoured",
			isReadOnlyTool("custom_reader", { annotations: { readOnlyHint: true } }) &&
				!isReadOnlyTool("custom_writer", { annotations: { readOnlyHint: false } }),
		);

		const sample = [
			{ role: "user", content: "hi" },
			{ role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "a", name: "read", arguments: {} }] },
			{ role: "toolResult", toolCallId: "a", toolName: "read", content: [], isError: false },
			{ role: "toolResult", toolCallId: "ghost", toolName: "read", content: [], isError: false },
			{ role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "b", name: "read", arguments: {} }] },
			{ role: "toolResult", toolCallId: "b", toolName: "read", content: [], isError: false },
			{ role: "toolResult", toolCallId: "b", toolName: "read", content: [], isError: false },
		];
		const repaired = repairTranscript(sample);
		check("repair drops orphaned tool results", repaired.orphanToolResults === 1);
		check("repair drops duplicate tool results", repaired.duplicateToolResults === 1);
		check("repair keeps valid messages", repaired.messages.length === 5 && repaired.changed);

		check("static audit flags unguarded timers", auditExtensionSource("setTimeout(() => {}, 0);").some((f) => f.rule === "timer-no-shutdown"));
		check(
			"static audit accepts cleaned timers",
			auditExtensionSource('setTimeout(fn, 0); clearTimeout(t); pi.on("session_shutdown", () => {});').length === 0,
		);

		lines.push(`${passed} passed, ${failed} failed`);
		return lines;
	}

	function runDoctor(ctx: any): string[] {
		const lines = ["race-guard doctor:"];
		let toolCount = 0;
		try {
			const all = pi.getAllTools();
			toolCount = Array.isArray(all) ? all.length : 0;
		} catch (err) {
			lines.push(`runtime: getAllTools failed: ${errorMessage(err)}`);
		}
		let commandCount = 0;
		const duplicateCommands: string[] = [];
		try {
			const commands = pi.getCommands();
			commandCount = Array.isArray(commands) ? commands.length : 0;
			const counts = new Map<string, number>();
			for (const command of commands as any[]) {
				const name = String(command?.name ?? "").trim().toLowerCase();
				if (!name) continue;
				counts.set(name, (counts.get(name) ?? 0) + 1);
			}
			for (const [name, count] of counts) {
				if (count > 1) duplicateCommands.push(`${name}×${count}`);
			}
		} catch (err) {
			lines.push(`runtime: getCommands failed: ${errorMessage(err)}`);
		}
		lines.push(
			`runtime: ${toolCount} tool(s), ${commandCount} command(s), ` +
				(duplicateCommands.length ? `duplicate command names: ${duplicateCommands.join(", ")}` : "no duplicate command names"),
		);

		const selfNames = new Set(["race-guard.ts", "race-guard.js"]);
		const roots: Array<{ dir: string; label: string }> = [
			{ dir: path.join(resolveAgentDir(), "extensions"), label: "global" },
			{ dir: path.resolve(ctx?.cwd || process.cwd(), ".pi", "extensions"), label: "project" },
		];
		let filesScanned = 0;
		const findings: Array<AuditFinding & { file: string }> = [];
		const toolRegistrations = new Map<string, string[]>();
		const commandRegistrations = new Map<string, string[]>();
		const seenDirs = new Set<string>();
		for (const root of roots) {
			const resolved = path.resolve(root.dir);
			if (seenDirs.has(resolved)) continue;
			seenDirs.add(resolved);
			const scanned = scanExtensionsDir(resolved, selfNames);
			filesScanned += scanned.files;
			findings.push(...scanned.findings);
			for (const [name, files] of scanned.toolRegistrations) {
				const list = toolRegistrations.get(name) ?? [];
				list.push(...files);
				toolRegistrations.set(name, list);
			}
			for (const [name, files] of scanned.commandRegistrations) {
				const list = commandRegistrations.get(name) ?? [];
				list.push(...files);
				commandRegistrations.set(name, list);
			}
		}
		if (filesScanned === 0) {
			lines.push("static audit: no local extension files found in global/project extension directories");
		} else if (findings.length === 0) {
			lines.push(`static audit: ${filesScanned} local extension file(s) scanned; no common race/bug hazards found`);
		} else {
			lines.push(`static audit: ${filesScanned} local extension file(s) scanned; ${findings.length} advisory finding(s):`);
			for (const finding of findings.slice(0, 40)) {
				lines.push(`  - ${shortenPath(finding.file)}${finding.line ? `:${finding.line}` : ""} [${finding.rule}] ${finding.message}`);
			}
			if (findings.length > 40) lines.push(`  … ${findings.length - 40} more`);
		}
		const collisions = (map: Map<string, string[]>): string[] =>
			[...map.entries()]
				.filter(([, files]) => new Set(files).size > 1)
				.map(([name, files]) => `${name} (${[...new Set(files)].map(shortenPath).join(", ")})`);
		const toolCollisions = collisions(toolRegistrations);
		const commandCollisions = collisions(commandRegistrations);
		if (toolCollisions.length > 0) lines.push(`local tool name collisions: ${toolCollisions.join("; ")}`);
		if (commandCollisions.length > 0) lines.push(`local command name collisions: ${commandCollisions.join("; ")}`);
		lines.push("note: static checks are advisory heuristics; runtime guards are active for this session.");
		return lines;
	}

	function emitReport(ctx: any, text: string): void {
		try {
			if (ctx?.mode === "print") {
				process.stdout.write(`${text}\n`);
				return;
			}
			if (ctx?.mode === "json") {
				// Keep stdout a pure JSON event stream; diagnostics go to stderr.
				process.stderr.write(`${text}\n`);
				return;
			}
			if (ctx?.hasUI && ctx.ui?.notify) {
				ctx.ui.notify(text, "info");
				return;
			}
			process.stderr.write(`${text}\n`);
		} catch {
			// output must never break the command
		}
	}

	const HELP = [
		"usage: /race-guard [status|report [n]|doctor|selftest|help]",
		"       /race-guard on|off",
		"       /race-guard mode enforce|warn",
		"       /race-guard dedupe on|off | conflict on|off | repair on|off | notify on|off",
		"       /race-guard reset",
	].join("\n");

	pi.registerCommand("race-guard", {
		description: "Inspect or control the race-guard reliability layer",
		handler: async (args: string, ctx) => {
			const tokens = String(args ?? "").trim().split(/\s+/).filter(Boolean);
			const verb = (tokens[0] ?? "status").toLowerCase();
			const toggle = (value: string | undefined): boolean | undefined => {
				if (value === "on" || value === "true" || value === "1") return true;
				if (value === "off" || value === "false" || value === "0") return false;
				return undefined;
			};

			try {
				switch (verb) {
					case "status":
						emitReport(ctx, statusLines().join("\n"));
						return;
					case "report": {
						const n = Math.max(1, Math.min(Number(tokens[1] ?? 20) || 20, MAX_INCIDENTS));
						emitReport(ctx, reportLines(n).join("\n"));
						return;
					}
					case "doctor":
						emitReport(ctx, runDoctor(ctx).join("\n"));
						return;
					case "selftest":
						emitReport(ctx, runSelfTest().join("\n"));
						return;
					case "on":
					case "off": {
						cfg.enabled = verb === "on";
						emitReport(ctx, `race-guard is now ${cfg.enabled ? "on" : "off"}`);
						return;
					}
					case "mode": {
						const value = (tokens[1] ?? "").toLowerCase();
						if (value !== "enforce" && value !== "warn") {
							emitReport(ctx, `usage: /race-guard mode enforce|warn\n${HELP}`);
							return;
						}
						cfg.mode = value;
						emitReport(ctx, `race-guard mode is now ${cfg.mode}`);
						return;
					}
					case "dedupe":
					case "conflict":
					case "repair":
					case "notify": {
						const value = toggle(tokens[1]);
						if (value === undefined) {
							emitReport(ctx, `usage: /race-guard ${verb} on|off\n${HELP}`);
							return;
						}
						if (verb === "dedupe") cfg.dedupe = value;
						else if (verb === "conflict") cfg.conflictPaths = value;
						else if (verb === "repair") cfg.repair = value;
						else cfg.notify = value;
						emitReport(ctx, `race-guard ${verb} is now ${value ? "on" : "off"}`);
						return;
					}
					case "reset": {
						incidents.length = 0;
						incidentCounts.clear();
						lastNotifyAt.clear();
						seenRepairSignatures.clear();
						counters.toolCallsSeen = 0;
						counters.duplicatesDetected = 0;
						counters.duplicatesBlocked = 0;
						counters.conflictsDetected = 0;
						counters.conflictsBlocked = 0;
						counters.staleToolCallsBlocked = 0;
						counters.transcriptRepairs = 0;
						counters.orphanToolResultsRemoved = 0;
						counters.duplicateToolResultsRemoved = 0;
						counters.internalErrors = 0;
						emitReport(ctx, "race-guard diagnostics reset");
						return;
					}
					case "help":
						emitReport(ctx, HELP);
						return;
					default:
						emitReport(ctx, `unknown race-guard subcommand: ${verb}\n${HELP}`);
						return;
				}
			} catch (err) {
				emitReport(ctx, `race-guard command error: ${errorMessage(err)}`);
			}
		},
	});
}
