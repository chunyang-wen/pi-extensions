import { execFile } from "node:child_process";
import { lstat, mkdir, open, readdir, readFile, realpath, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import {
	getAgentDir,
	SessionManager,
	type ExtensionAPI,
	type ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";

const execFileAsync = promisify(execFile);

const WORKTREE_STATUS_KEY = "pi-worktree";
const WORKTREE_DONE_STATUS_KEY = "pi-worktree-done";
const WORKTREE_TRANSITION_TYPE = "pi-worktree-transition";
const ACTIVE_LEASE_STATE_SYMBOL = Symbol.for("pi-worktree-extension.active-lease");
const WORKTREE_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/;

interface ManagedWorktreeRecord {
	version: 1;
	name: string;
	primaryRoot: string;
	path: string;
	branch: string;
	baseOid: string;
	createdAt: string;
}

interface ResolvedWorktreeTarget {
	managed: boolean;
	commonDirectory: string;
	primaryRoot: string;
	worktreePath: string;
	worktreeName: string;
	worktreeBranch: string | null;
}

interface WorktreePorcelainEntry {
	path: string;
	bare: boolean;
	branch?: string;
}

interface DirtySummary {
	clean: boolean;
	trackedCount: number;
	untrackedCount: number;
	samplePaths: string[];
}

interface CapturedSessionSource {
	file: string;
	unflushed?: { entries: unknown[] };
	sessionDirectory?: string;
	leafId: string | null;
	workingDirectory: string;
}

interface LeaseRecord {
	version: 1;
	name: string;
	pid: number;
	createdAt: string;
}

interface LiveLease {
	pid?: number;
	path: string;
	detail?: string;
}

interface ActiveLeaseState {
	commonDir: string;
	name: string;
}

interface ExecFileError extends Error {
	code?: number | string;
	stderr?: string;
	stdout?: string;
	killed?: boolean;
}

function formatErrorMessage(error: unknown): string {
	if (error instanceof Error) {
		const execError = error as ExecFileError;
		const stderrText = typeof execError.stderr === "string" ? execError.stderr.trim() : "";
		if (stderrText) {
			return stderrText
				.split("\n")
				.map((line) => line.trim())
				.filter((line) => line.length > 0)
				.slice(0, 3)
				.join(" | ");
		}
		return error.message;
	}
	return String(error);
}

function isPathContained(parentPath: string, childPath: string): boolean {
	const relativePath = relative(parentPath, childPath);
	return relativePath !== "" && !relativePath.startsWith("..") && !isAbsolute(relativePath);
}

async function assertPathNotSymlink(targetPath: string, label: string): Promise<void> {
	try {
		const metadata = await lstat(targetPath);
		if (metadata.isSymbolicLink()) {
			throw new Error(`${label} must not be a symlink: ${targetPath}`);
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			throw error;
		}
	}
}

async function ensureRealDirectory(directoryPath: string, label: string): Promise<void> {
	await assertPathNotSymlink(directoryPath, label);
	await mkdir(directoryPath, { recursive: true });
	const metadata = await lstat(directoryPath);
	if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
		throw new Error(`${label} is not a real directory: ${directoryPath}`);
	}
}

async function runGitCommand(
	argumentsList: string[],
	workingDirectory: string,
	timeoutMilliseconds = 30_000,
): Promise<{ stdout: string; stderr: string }> {
	const result = await execFileAsync("git", argumentsList, {
		cwd: workingDirectory,
		timeout: timeoutMilliseconds,
		maxBuffer: 16 * 1024 * 1024,
	});
	return { stdout: result.stdout, stderr: result.stderr };
}

function parseWorktreePorcelain(rawOutput: string, nulDelimited: boolean): WorktreePorcelainEntry[] {
	const entries: WorktreePorcelainEntry[] = [];
	const tokens = nulDelimited ? rawOutput.split("\0") : rawOutput.split(/\r?\n/);
	let current: Partial<WorktreePorcelainEntry> | undefined;

	const flushCurrent = () => {
		if (current?.path) {
			entries.push({
				path: current.path,
				bare: Boolean(current.bare),
				...(current.branch ? { branch: current.branch } : {}),
			});
		}
		current = undefined;
	};

	for (const token of tokens) {
		if (token === "") {
			flushCurrent();
			continue;
		}
		if (token.startsWith("worktree ")) {
			flushCurrent();
			current = { path: token.slice("worktree ".length), bare: false };
		} else if (current && token === "bare") {
			current.bare = true;
		} else if (current && token.startsWith("branch ")) {
			current.branch = token.slice("branch ".length);
		}
	}
	flushCurrent();
	return entries;
}

async function listGitWorktrees(repositoryRoot: string): Promise<WorktreePorcelainEntry[]> {
	try {
		const result = await runGitCommand(["worktree", "list", "--porcelain", "-z"], repositoryRoot);
		return parseWorktreePorcelain(result.stdout, true);
	} catch (error) {
		const execError = error as ExecFileError;
		if (execError.code === 129) {
			const fallbackResult = await runGitCommand(["worktree", "list", "--porcelain"], repositoryRoot);
			return parseWorktreePorcelain(fallbackResult.stdout, false);
		}
		throw error;
	}
}

async function resolveCurrentWorktree(workingDirectory: string): Promise<ResolvedWorktreeTarget> {
	let isBare: string;
	try {
		isBare = (await runGitCommand(["rev-parse", "--is-bare-repository"], workingDirectory)).stdout.trim();
	} catch (error) {
		throw new Error(`Not inside a Git repository: ${formatErrorMessage(error)}`);
	}
	if (isBare === "true") {
		throw new Error("Bare repositories are not supported");
	}

	const sourceRootRaw = (await runGitCommand(["rev-parse", "--show-toplevel"], workingDirectory)).stdout.trim();
	const sourceRoot = await realpath(sourceRootRaw);
	const commonDirectoryRaw = (await runGitCommand(["rev-parse", "--git-common-dir"], sourceRoot)).stdout.trim();
	const commonDirectory = await realpath(resolve(sourceRoot, commonDirectoryRaw));

	const worktreeEntries = await listGitWorktrees(sourceRoot);
	const primaryEntry = worktreeEntries[0];
	if (!primaryEntry || primaryEntry.bare) {
		throw new Error("Could not resolve the primary non-bare checkout");
	}
	const primaryRoot = await realpath(primaryEntry.path);
	const primaryMetadata = await stat(primaryRoot).catch(() => undefined);
	if (!primaryMetadata || !primaryMetadata.isDirectory()) {
		throw new Error(`Primary checkout directory does not exist: ${primaryRoot}`);
	}

	if (sourceRoot === primaryRoot) {
		throw new Error("Already in the primary checkout; not inside a linked worktree");
	}

	// First try to match a validated pi-worktree-extension managed record.
	const recordsDirectory = join(commonDirectory, "pi-worktree", "records");
	const managedRoot = join(primaryRoot, ".pi", "worktrees");
	let recordFiles: string[] = [];
	try {
		await assertPathNotSymlink(join(commonDirectory, "pi-worktree"), "Worktree metadata root");
		await assertPathNotSymlink(recordsDirectory, "Worktree metadata records directory");
		recordFiles = await readdir(recordsDirectory);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			throw error;
		}
	}

	for (const fileName of recordFiles.sort()) {
		if (!fileName.endsWith(".json")) {
			continue;
		}
		const expectedName = fileName.slice(0, -5);
		if (!WORKTREE_SLUG_PATTERN.test(expectedName)) {
			continue;
		}
		const recordFilePath = join(recordsDirectory, fileName);
		try {
			const fileMetadata = await lstat(recordFilePath);
			if (fileMetadata.isSymbolicLink() || !fileMetadata.isFile()) {
				continue;
			}
			const parsed = JSON.parse(await readFile(recordFilePath, "utf8")) as Partial<ManagedWorktreeRecord>;
			if (
				parsed.version !== 1 ||
				parsed.name !== expectedName ||
				typeof parsed.primaryRoot !== "string" ||
				typeof parsed.path !== "string" ||
				typeof parsed.branch !== "string" ||
				typeof parsed.baseOid !== "string" ||
				typeof parsed.createdAt !== "string"
			) {
				continue;
			}
			const canonicalRecordPath = await realpath(parsed.path).catch(() => undefined);
			const canonicalRecordPrimaryRoot = await realpath(parsed.primaryRoot).catch(() => undefined);
			const canonicalManagedRoot = await realpath(managedRoot).catch(() => undefined);
			if (
				canonicalRecordPath === sourceRoot &&
				canonicalRecordPrimaryRoot === primaryRoot &&
				canonicalManagedRoot !== undefined &&
				isPathContained(canonicalManagedRoot, canonicalRecordPath)
			) {
				return {
					managed: true,
					commonDirectory,
					primaryRoot,
					worktreePath: canonicalRecordPath,
					worktreeName: parsed.name,
					worktreeBranch: parsed.branch,
				};
			}
		} catch {
			continue;
		}
	}

	// Fallback: support linked Git worktrees created outside pi-worktree-extension.
	const matchingPorcelainEntry = await (async () => {
		for (const entry of worktreeEntries.slice(1)) {
			const canonicalEntryPath = await realpath(entry.path).catch(() => undefined);
			if (canonicalEntryPath === sourceRoot) {
				return entry;
			}
		}
		return undefined;
	})();

	if (!matchingPorcelainEntry) {
		throw new Error("The current checkout is not listed as a linked Git worktree");
	}

	const fallbackBranch = matchingPorcelainEntry.branch?.startsWith("refs/heads/")
		? matchingPorcelainEntry.branch.slice("refs/heads/".length)
		: null;
	const fallbackName = sourceRoot.split("/").at(-1) || sourceRoot;

	return {
		managed: false,
		commonDirectory,
		primaryRoot,
		worktreePath: sourceRoot,
		worktreeName: fallbackName,
		worktreeBranch: fallbackBranch,
	};
}

async function inspectWorktreeDirtyState(worktreePath: string): Promise<DirtySummary> {
	const statusResult = await runGitCommand(
		["status", "--porcelain=v1", "-z", "--untracked-files=all"],
		worktreePath,
	);
	if (statusResult.stdout.length === 0) {
		return { clean: true, trackedCount: 0, untrackedCount: 0, samplePaths: [] };
	}

	const entries = statusResult.stdout.split("\0");
	let trackedCount = 0;
	let untrackedCount = 0;
	const samplePaths: string[] = [];

	for (let index = 0; index < entries.length; index++) {
		const entry = entries[index];
		if (!entry) {
			continue;
		}
		const statusCode = entry.slice(0, 2);
		const filePath = entry.slice(3);
		if (statusCode === "??") {
			untrackedCount++;
		} else {
			trackedCount++;
			// Renames/copies emit a second NUL-terminated path token; skip the source path token.
			if (statusCode.includes("R") || statusCode.includes("C")) {
				index++;
			}
		}
		if (samplePaths.length < 5 && filePath) {
			samplePaths.push(filePath);
		}
	}

	return {
		clean: false,
		trackedCount,
		untrackedCount,
		samplePaths,
	};
}

function formatDirtySummary(dirtyState: DirtySummary): string {
	const countParts: string[] = [];
	if (dirtyState.trackedCount > 0) {
		countParts.push(`${dirtyState.trackedCount} modified/staged`);
	}
	if (dirtyState.untrackedCount > 0) {
		countParts.push(`${dirtyState.untrackedCount} untracked`);
	}
	const countsLabel = countParts.join(", ") || "uncommitted changes";
	const totalFiles = dirtyState.trackedCount + dirtyState.untrackedCount;
	if (dirtyState.samplePaths.length === 0) {
		return countsLabel;
	}
	const overflowCount = totalFiles - dirtyState.samplePaths.length;
	const overflowSuffix = overflowCount > 0 ? `, +${overflowCount} more` : "";
	return `${countsLabel} (${dirtyState.samplePaths.join(", ")}${overflowSuffix})`;
}

function getCustomSessionDirectory(context: ExtensionCommandContext): string | undefined {
	const sessionDirectory = context.sessionManager.getSessionDir();
	return dirname(resolve(sessionDirectory)) === resolve(getAgentDir(), "sessions") ? undefined : sessionDirectory;
}

async function captureSessionSource(context: ExtensionCommandContext): Promise<CapturedSessionSource> {
	await context.waitForIdle();
	const sessionFile = context.sessionManager.getSessionFile();
	if (!sessionFile) {
		throw new Error("A persisted session is required; save or start a persistent Pi session first");
	}
	const sessionManager = context.sessionManager;
	const sessionDirectory = getCustomSessionDirectory(context);
	const fileMetadata = await stat(sessionFile).catch(() => undefined);
	const unflushed = fileMetadata === undefined ? { entries: sessionManager.getEntries() } : undefined;
	if (fileMetadata && !fileMetadata.isFile()) {
		throw new Error(`The current session file is not a regular file: ${sessionFile}`);
	}
	return {
		file: sessionFile,
		...(unflushed ? { unflushed } : {}),
		...(sessionDirectory ? { sessionDirectory } : {}),
		leafId: sessionManager.getLeafId(),
		workingDirectory: context.cwd,
	};
}

async function forkSessionToDirectory(
	source: CapturedSessionSource,
	targetWorkingDirectory: string,
): Promise<SessionManager> {
	if (!source.unflushed) {
		return SessionManager.forkFrom(source.file, targetWorkingDirectory, source.sessionDirectory);
	}
	const allocated = SessionManager.create(targetWorkingDirectory, source.sessionDirectory);
	const targetSessionFile = allocated.getSessionFile();
	if (!targetSessionFile) {
		throw new Error("Pi did not allocate a target session file");
	}
	const header = allocated.getHeader();
	const serializedEntries = [header, ...source.unflushed.entries]
		.map((entry) => `${JSON.stringify(entry)}\n`)
		.join("");
	await writeFile(targetSessionFile, serializedEntries, { flag: "wx" });
	return SessionManager.open(targetSessionFile, allocated.getSessionDir(), targetWorkingDirectory);
}

function isProcessAlive(processId: number): boolean {
	try {
		process.kill(processId, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

function clearMatchingActiveLeaseState(commonDirectory: string, worktreeName: string): void {
	const globalRegistry = globalThis as Record<symbol, unknown>;
	const currentState = globalRegistry[ACTIVE_LEASE_STATE_SYMBOL] as ActiveLeaseState | undefined;
	if (currentState && currentState.commonDir === commonDirectory && currentState.name === worktreeName) {
		delete globalRegistry[ACTIVE_LEASE_STATE_SYMBOL];
	}
}

async function withWorktreeOperationLock<T>(
	commonDirectory: string,
	worktreeName: string,
	action: () => Promise<T>,
): Promise<T> {
	if (!WORKTREE_SLUG_PATTERN.test(worktreeName)) {
		throw new Error(`Invalid worktree name: ${JSON.stringify(worktreeName)}`);
	}
	const ownerRoot = join(commonDirectory, "pi-worktree");
	await ensureRealDirectory(ownerRoot, "Worktree metadata root");
	const locksDirectory = join(ownerRoot, "locks");
	await ensureRealDirectory(locksDirectory, "Worktree operation locks directory");
	const lockFilePath = join(locksDirectory, `${worktreeName}.lock`);
	const deadline = Date.now() + 5_000;
	let fileHandle;
	while (true) {
		try {
			fileHandle = await open(lockFilePath, "wx", 0o600);
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST" || Date.now() >= deadline) {
				throw new Error(
					`Could not acquire worktree lock ${lockFilePath}: ${formatErrorMessage(error)}`,
				);
			}
			await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
		}
	}
	try {
		return await action();
	} finally {
		await fileHandle.close();
		await rm(lockFilePath, { force: true });
	}
}

async function releaseOwnLeaseAndListOtherLiveLeasesUnlocked(
	commonDirectory: string,
	worktreeName: string,
): Promise<LiveLease[]> {
	const leaseDirectory = join(commonDirectory, "pi-worktree", "leases", worktreeName);
	await assertPathNotSymlink(join(commonDirectory, "pi-worktree", "leases"), "Worktree leases root");
	await assertPathNotSymlink(leaseDirectory, `Lease directory for ${worktreeName}`);

	// Remove our own PID's lease now that this Pi process has switched back to primaryRoot.
	const ownLeasePath = join(leaseDirectory, `${process.pid}.json`);
	await rm(ownLeasePath, { force: true });
	clearMatchingActiveLeaseState(commonDirectory, worktreeName);

	let leaseFiles: string[];
	try {
		leaseFiles = await readdir(leaseDirectory);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return [];
		}
		throw error;
	}

	const liveLeases: LiveLease[] = [];
	for (const fileName of leaseFiles) {
		const leasePath = join(leaseDirectory, fileName);
		if (!fileName.endsWith(".json")) {
			liveLeases.push({ path: leasePath, detail: "unrecognized lease file" });
			continue;
		}
		let leaseProcessId: number | undefined;
		try {
			const fileMetadata = await lstat(leasePath);
			if (fileMetadata.isSymbolicLink() || !fileMetadata.isFile()) {
				throw new Error("not a regular file");
			}
			const parsed = JSON.parse(await readFile(leasePath, "utf8")) as Partial<LeaseRecord>;
			if (
				parsed.version !== 1 ||
				parsed.name !== worktreeName ||
				typeof parsed.pid !== "number" ||
				!Number.isSafeInteger(parsed.pid) ||
				parsed.pid <= 0
			) {
				throw new Error("malformed lease record");
			}
			leaseProcessId = parsed.pid;
		} catch (error) {
			liveLeases.push({ path: leasePath, detail: formatErrorMessage(error) });
			continue;
		}

		if (leaseProcessId === process.pid) {
			await rm(leasePath, { force: true });
			continue;
		}

		if (isProcessAlive(leaseProcessId)) {
			liveLeases.push({ pid: leaseProcessId, path: leasePath });
		} else {
			await rm(leasePath, { force: true });
		}
	}

	if (liveLeases.length === 0) {
		await rmdir(leaseDirectory).catch(() => undefined);
	}
	return liveLeases;
}

async function removeWorktreeAfterExit(options: {
	managed: boolean;
	commonDirectory: string;
	primaryRoot: string;
	activeWorkingDirectory: string;
	worktreeName: string;
	worktreePath: string;
	forceDiscard: boolean;
}): Promise<void> {
	const {
		managed,
		commonDirectory,
		primaryRoot,
		activeWorkingDirectory,
		worktreeName,
		worktreePath,
		forceDiscard,
	} = options;

	const canonicalActiveDirectory = await realpath(activeWorkingDirectory);
	const canonicalWorktreePath = await realpath(worktreePath).catch(() => worktreePath);
	if (
		canonicalActiveDirectory === canonicalWorktreePath ||
		isPathContained(canonicalWorktreePath, canonicalActiveDirectory)
	) {
		throw new Error("Refusing to remove worktree while the active session cwd is still inside it");
	}

	const performGitRemoval = async () => {
		// Re-check cleanliness inside the lock/removal phase to prevent TOCTOU races.
		if (!forceDiscard) {
			const latestDirtyState = await inspectWorktreeDirtyState(canonicalWorktreePath);
			if (!latestDirtyState.clean) {
				throw new Error(
					`Worktree ${worktreeName} became dirty during transition (${formatDirtySummary(latestDirtyState)}); refusing removal without --force`,
				);
			}
		}

		const gitArguments = forceDiscard
			? ["worktree", "remove", "--force", canonicalWorktreePath]
			: ["worktree", "remove", canonicalWorktreePath];
		await runGitCommand(gitArguments, primaryRoot, 60_000);
	};

	if (!managed) {
		await performGitRemoval();
		return;
	}

	await withWorktreeOperationLock(commonDirectory, worktreeName, async () => {
		const otherLiveLeases = await releaseOwnLeaseAndListOtherLiveLeasesUnlocked(
			commonDirectory,
			worktreeName,
		);
		if (otherLiveLeases.length > 0) {
			const owners = otherLiveLeases
				.map((lease) =>
					lease.pid === undefined
						? `${lease.path} (${lease.detail ?? "ambiguous owner"})`
						: `PID ${lease.pid}`,
				)
				.join(", ");
			throw new Error(`Worktree ${worktreeName} is leased by another live or ambiguous Pi process: ${owners}`);
		}

		await performGitRemoval();

		const recordFilePath = join(commonDirectory, "pi-worktree", "records", `${worktreeName}.json`);
		await assertPathNotSymlink(recordFilePath, `Metadata record for ${worktreeName}`);
		await rm(recordFilePath, { force: true });
	});
}

export default function worktreeDoneExtension(pi: ExtensionAPI) {
	let isRunning = false;

	pi.registerCommand("worktree-done", {
		description: "Exit the current Git worktree and remove it automatically",
		getArgumentCompletions: (argumentPrefix: string): AutocompleteItem[] | null => {
			const trimmedPrefix = argumentPrefix.trim();
			const options: AutocompleteItem[] = [
				{ value: "--force", label: "--force (discard uncommitted changes without prompting)" },
			].filter((item) => item.value.startsWith(trimmedPrefix));
			return options.length > 0 ? options : null;
		},
		handler: async (rawArguments: string, context: ExtensionCommandContext) => {
			const notify = (message: string, level: "info" | "warning" | "error") => {
				if (context.hasUI) {
					context.ui.notify(message, level);
				}
			};
			const setStatus = (statusText: string | undefined) => {
				if (context.hasUI) {
					context.ui.setStatus(WORKTREE_DONE_STATUS_KEY, statusText);
				}
			};

			if (isRunning) {
				notify("/worktree-done is already running", "warning");
				return;
			}
			isRunning = true;

			let allocatedSessionFile: string | undefined;
			let transitionCompleted = false;

			try {
				const trimmedArguments = rawArguments.trim();
				let forceRequested = false;
				if (trimmedArguments === "--force" || trimmedArguments === "-f") {
					forceRequested = true;
				} else if (trimmedArguments.length > 0) {
					notify("Usage: /worktree-done [--force]", "error");
					return;
				}

				setStatus("worktree-done: inspecting worktree…");
				const source = await captureSessionSource(context);
				const target = await resolveCurrentWorktree(source.workingDirectory);

				const dirtyState = await inspectWorktreeDirtyState(target.worktreePath);
				let forceDiscard = false;
				if (!dirtyState.clean) {
					const summaryText = formatDirtySummary(dirtyState);
					if (forceRequested) {
						forceDiscard = true;
					} else {
						if (!context.hasUI) {
							notify(
								`Worktree "${target.worktreeName}" has ${summaryText}. Re-run with /worktree-done --force to discard.`,
								"error",
							);
							return;
						}
						const branchNote = target.worktreeBranch
							? ` Branch "${target.worktreeBranch}" will be retained.`
							: "";
						const confirmed = await context.ui.confirm(
							"Discard uncommitted changes?",
							`Worktree "${target.worktreeName}" has ${summaryText}.\nExit and force-remove this worktree?${branchNote}`,
						);
						if (!confirmed) {
							notify("Cancelled /worktree-done", "info");
							return;
						}
						forceDiscard = true;
					}
				}

				setStatus(`worktree-done: exiting ${target.worktreeName}…`);
				const targetSessionManager = await forkSessionToDirectory(source, target.primaryRoot);
				const persistedSessionFile = targetSessionManager.getSessionFile();
				if (!persistedSessionFile) {
					throw new Error("Pi did not persist the forked target session");
				}
				allocatedSessionFile = persistedSessionFile;

				if (source.leafId === null) {
					targetSessionManager.resetLeaf();
				} else {
					targetSessionManager.branch(source.leafId);
				}
				targetSessionManager.appendCustomEntry(WORKTREE_TRANSITION_TYPE, {
					kind: "exit",
					from: source.workingDirectory,
					to: target.primaryRoot,
					sourceLeafId: source.leafId,
					transitionedAt: new Date().toISOString(),
				});

				// Capture only plain immutable values before session replacement.
				const oldWorkingDirectory = source.workingDirectory;
				const primaryRoot = target.primaryRoot;
				const commonDirectory = target.commonDirectory;
				const worktreeName = target.worktreeName;
				const worktreePath = target.worktreePath;
				const worktreeBranch = target.worktreeBranch;
				const isManaged = target.managed;
				const shouldForceDiscard = forceDiscard;

				const switchResult = await context.switchSession(allocatedSessionFile, {
					withSession: async (replacement) => {
						const setReplacementStatus = (statusText: string | undefined) => {
							if (replacement.hasUI) {
								replacement.ui.setStatus(WORKTREE_DONE_STATUS_KEY, statusText);
							}
						};

						if (replacement.hasUI) {
							replacement.ui.setStatus(WORKTREE_STATUS_KEY, undefined);
						}

						await replacement.sendMessage(
							{
								customType: WORKTREE_TRANSITION_TYPE,
								content: `Pi worktree transition: cwd changed from ${oldWorkingDirectory} to ${primaryRoot}. Revalidate all filesystem paths, repository state, and cwd-dependent assumptions before continuing.`,
								display: true,
								details: { kind: "exit", from: oldWorkingDirectory, to: primaryRoot },
							},
							{ triggerTurn: false },
						);

						try {
							setReplacementStatus(`worktree-done: removing ${worktreeName}…`);
							await removeWorktreeAfterExit({
								managed: isManaged,
								commonDirectory,
								primaryRoot,
								activeWorkingDirectory: replacement.cwd,
								worktreeName,
								worktreePath,
								forceDiscard: shouldForceDiscard,
							});
							if (replacement.hasUI) {
								const branchPart = worktreeBranch ? `, branch: ${worktreeBranch}` : "";
								const discardNote = shouldForceDiscard ? " (uncommitted changes discarded)" : "";
								const retainedNote = worktreeBranch ? " Branch was retained." : "";
								replacement.ui.notify(
									`Removed worktree: ${worktreeName}${branchPart}${discardNote}.${retainedNote}`,
									"info",
								);
							}
						} catch (error) {
							if (replacement.hasUI) {
								replacement.ui.notify(
									`Exited to primary checkout, but failed to remove worktree "${worktreeName}": ${formatErrorMessage(error)}`,
									"error",
								);
							}
						} finally {
							setReplacementStatus(undefined);
						}
					},
				});

				if (switchResult.cancelled) {
					await rm(allocatedSessionFile, { force: true }).catch(() => undefined);
					notify("Session switch was cancelled; worktree was not removed.", "info");
					return;
				}

				transitionCompleted = true;
			} catch (error) {
				if (allocatedSessionFile) {
					await rm(allocatedSessionFile, { force: true }).catch(() => undefined);
				}
				notify(formatErrorMessage(error), "error");
			} finally {
				isRunning = false;
				if (!transitionCompleted) {
					setStatus(undefined);
				}
			}
		},
	});
}
