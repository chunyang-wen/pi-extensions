import { existsSync } from "node:fs";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";

type DivergenceStrategy = "prompt" | "rebase" | "merge" | "ff-only";

interface ParsedMainArguments {
	requestedBranch: string;
	strategy: DivergenceStrategy;
	error?: string;
}

interface UpstreamResolution {
	remoteName: string;
	upstreamRef: string;
	remoteBranch: string;
}

interface DivergenceCounts {
	ahead: number;
	behind: number;
}

interface AutostashRestoreOutcome {
	restored: boolean;
	conflictError?: string;
}

async function runGit(
	pi: ExtensionAPI,
	argumentsList: string[],
	workingDirectory: string,
	timeoutMilliseconds = 15_000,
) {
	return pi.exec("git", argumentsList, {
		cwd: workingDirectory,
		timeout: timeoutMilliseconds,
	});
}

function parseMainArguments(rawArguments: string): ParsedMainArguments {
	const tokens = rawArguments
		.trim()
		.split(/\s+/)
		.filter((token) => token.length > 0);

	let requestedBranch = "";
	let strategy: DivergenceStrategy = "prompt";

	for (const token of tokens) {
		if (token === "--rebase") {
			strategy = "rebase";
			continue;
		}
		if (token === "--merge") {
			strategy = "merge";
			continue;
		}
		if (token === "--ff-only") {
			strategy = "ff-only";
			continue;
		}
		if (token.startsWith("-")) {
			return {
				requestedBranch: "",
				strategy,
				error: `Unknown option: ${token} (supported: --rebase, --merge, --ff-only)`,
			};
		}
		if (requestedBranch) {
			return {
				requestedBranch: "",
				strategy,
				error: `Unexpected extra argument: ${token}`,
			};
		}
		requestedBranch = token;
	}

	return { requestedBranch, strategy };
}

function summarizeGitError(stderr: string, stdout: string, fallbackMessage: string): string {
	const rawMessage = (stderr || stdout).trim();
	if (!rawMessage) {
		return fallbackMessage;
	}
	const lines = rawMessage
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.length > 0);

	const highSignalLines = lines.filter(
		(line) =>
			line.startsWith("fatal:") ||
			line.startsWith("error:") ||
			line.startsWith("CONFLICT ") ||
			line.includes("would be overwritten"),
	);
	if (highSignalLines.length > 0) {
		return highSignalLines.slice(0, 3).join(" | ");
	}

	const filteredLines = lines.filter(
		(line) => !line.startsWith("From ") && !line.startsWith("hint:") && !line.includes("-> origin/"),
	);
	const chosenLines = filteredLines.length > 0 ? filteredLines : lines;
	return chosenLines.slice(0, 3).join(" | ");
}

function isUntrackedOverwriteError(stderr: string, stdout: string): boolean {
	const combined = `${stderr}\n${stdout}`.toLowerCase();
	return combined.includes("untracked working tree files would be overwritten");
}

function isDirtyTreeConflictError(stderr: string, stdout: string): boolean {
	if (isUntrackedOverwriteError(stderr, stdout)) {
		return false;
	}
	const combined = `${stderr}\n${stdout}`.toLowerCase();
	return (
		combined.includes("would be overwritten by") ||
		combined.includes("your local changes to the following files") ||
		combined.includes("you have unstaged changes") ||
		combined.includes("uncommitted changes") ||
		combined.includes("please commit or stash")
	);
}

function isMissingBranchError(stderr: string, stdout: string): boolean {
	const combined = `${stderr}\n${stdout}`.toLowerCase();
	return (
		combined.includes("did not match any file(s) known to git") ||
		combined.includes("invalid reference:") ||
		combined.includes("not a commit and a branch")
	);
}

async function resolveDefaultBranch(pi: ExtensionAPI, workingDirectory: string): Promise<string> {
	const originHead = await runGit(
		pi,
		["symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
		workingDirectory,
	);
	if (originHead.code === 0) {
		const fullReference = originHead.stdout.trim();
		const slashIndex = fullReference.indexOf("/");
		const branchName = slashIndex >= 0 ? fullReference.slice(slashIndex + 1) : fullReference;
		if (branchName) {
			return branchName;
		}
	}

	for (const candidateBranch of ["main", "master"]) {
		const refCheck = await runGit(
			pi,
			["show-ref", "--verify", "--quiet", `refs/heads/${candidateBranch}`],
			workingDirectory,
		);
		if (refCheck.code === 0) {
			return candidateBranch;
		}
	}

	return "main";
}

async function detectInProgressGitOperation(
	pi: ExtensionAPI,
	workingDirectory: string,
): Promise<string | null> {
	const operationMarkers: Array<{ marker: string; label: string }> = [
		{ marker: "MERGE_HEAD", label: "merge" },
		{ marker: "rebase-merge", label: "rebase" },
		{ marker: "rebase-apply", label: "rebase/am" },
		{ marker: "CHERRY_PICK_HEAD", label: "cherry-pick" },
		{ marker: "REVERT_HEAD", label: "revert" },
		{ marker: "BISECT_LOG", label: "bisect" },
	];

	for (const { marker, label } of operationMarkers) {
		const pathResult = await runGit(pi, ["rev-parse", "--git-path", marker], workingDirectory, 5_000);
		if (pathResult.code !== 0) {
			continue;
		}
		const resolvedPath = pathResult.stdout.trim();
		if (resolvedPath && existsSync(resolvedPath)) {
			return label;
		}
	}
	return null;
}

async function findOtherWorktreeHoldingBranch(
	pi: ExtensionAPI,
	workingDirectory: string,
	targetBranch: string,
): Promise<string | null> {
	const currentTopLevelResult = await runGit(pi, ["rev-parse", "--show-toplevel"], workingDirectory, 5_000);
	const currentTopLevel = currentTopLevelResult.code === 0 ? currentTopLevelResult.stdout.trim() : "";

	const listResult = await runGit(pi, ["worktree", "list", "--porcelain"], workingDirectory, 5_000);
	if (listResult.code !== 0) {
		return null;
	}

	const expectedRef = `refs/heads/${targetBranch}`;
	let activeWorktreePath = "";
	for (const rawLine of listResult.stdout.split("\n")) {
		const line = rawLine.trim();
		if (line.startsWith("worktree ")) {
			activeWorktreePath = line.slice("worktree ".length).trim();
		} else if (line === `branch ${expectedRef}` && activeWorktreePath && activeWorktreePath !== currentTopLevel) {
			return activeWorktreePath;
		} else if (line === "") {
			activeWorktreePath = "";
		}
	}
	return null;
}

async function hasTrackedDirtyChanges(pi: ExtensionAPI, workingDirectory: string): Promise<boolean> {
	const statusResult = await runGit(
		pi,
		["status", "--porcelain", "--untracked-files=no"],
		workingDirectory,
		5_000,
	);
	return statusResult.code === 0 && statusResult.stdout.trim().length > 0;
}

async function getTopStashSha(pi: ExtensionAPI, workingDirectory: string): Promise<string> {
	const stashRefResult = await runGit(pi, ["rev-parse", "--verify", "-q", "refs/stash"], workingDirectory, 5_000);
	return stashRefResult.code === 0 ? stashRefResult.stdout.trim() : "";
}

async function resolveUpstreamForBranch(
	pi: ExtensionAPI,
	workingDirectory: string,
	targetBranch: string,
): Promise<UpstreamResolution | null> {
	const upstreamResult = await runGit(
		pi,
		["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"],
		workingDirectory,
	);
	if (upstreamResult.code === 0 && upstreamResult.stdout.trim()) {
		const upstreamRef = upstreamResult.stdout.trim();
		const slashIndex = upstreamRef.indexOf("/");
		const remoteName = slashIndex > 0 ? upstreamRef.slice(0, slashIndex) : "origin";
		const remoteBranch = slashIndex > 0 ? upstreamRef.slice(slashIndex + 1) : targetBranch;
		return { remoteName, upstreamRef, remoteBranch };
	}

	const originCheck = await runGit(pi, ["remote", "get-url", "origin"], workingDirectory);
	if (originCheck.code !== 0) {
		return null;
	}
	return {
		remoteName: "origin",
		upstreamRef: `origin/${targetBranch}`,
		remoteBranch: targetBranch,
	};
}

async function getDivergenceCounts(
	pi: ExtensionAPI,
	workingDirectory: string,
	upstreamRef: string,
): Promise<DivergenceCounts | null> {
	const countResult = await runGit(
		pi,
		["rev-list", "--left-right", "--count", `HEAD...${upstreamRef}`],
		workingDirectory,
		5_000,
	);
	if (countResult.code !== 0) {
		return null;
	}
	const parts = countResult.stdout.trim().split(/\s+/);
	if (parts.length !== 2) {
		return null;
	}
	const ahead = Number.parseInt(parts[0], 10);
	const behind = Number.parseInt(parts[1], 10);
	if (Number.isNaN(ahead) || Number.isNaN(behind)) {
		return null;
	}
	return { ahead, behind };
}

async function areAllLocalCommitsUpstream(
	pi: ExtensionAPI,
	workingDirectory: string,
	upstreamRef: string,
): Promise<boolean> {
	const cherryResult = await runGit(pi, ["cherry", upstreamRef, "HEAD"], workingDirectory, 10_000);
	if (cherryResult.code !== 0) {
		return false;
	}
	const lines = cherryResult.stdout
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
	return lines.length > 0 && lines.every((line) => line.startsWith("-"));
}

async function getLocalAheadCommitPreview(
	pi: ExtensionAPI,
	workingDirectory: string,
	upstreamRef: string,
): Promise<string[]> {
	const logResult = await runGit(
		pi,
		["log", "--oneline", "--max-count=3", `${upstreamRef}..HEAD`],
		workingDirectory,
		5_000,
	);
	if (logResult.code !== 0) {
		return [];
	}
	return logResult.stdout
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
}

function buildBackupBranchName(targetBranch: string): string {
	const sanitized = targetBranch.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "branch";
	const compactTimestamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..+$/, "").replace("T", "-");
	return `backup/${sanitized}-${compactTimestamp}`;
}

function formatRestoreNote(outcome: AutostashRestoreOutcome): string {
	if (outcome.conflictError) {
		return ` · autostash preserved in git stash (${outcome.conflictError})`;
	}
	if (outcome.restored) {
		return " · restored stashed changes";
	}
	return "";
}

export default function gitMainExtension(pi: ExtensionAPI) {
	let currentWorkingDirectory = process.cwd();

	pi.on("session_start", (_event, context) => {
		currentWorkingDirectory = context.cwd;
	});

	pi.registerCommand("main", {
		description: "Switch to main (or a specified branch) and sync safely with upstream",
		getArgumentCompletions: async (argumentPrefix: string): Promise<AutocompleteItem[] | null> => {
			const branchListResult = await runGit(
				pi,
				["for-each-ref", "--format=%(refname:short)", "refs/heads"],
				currentWorkingDirectory,
				2_000,
			);
			const branches =
				branchListResult.code === 0
					? branchListResult.stdout
							.split("\n")
							.map((line) => line.trim())
							.filter((line) => line.length > 0)
					: [];

			const trimmedPrefix = argumentPrefix.trim();
			const items: AutocompleteItem[] = [
				...branches.map((branch) => ({ value: branch, label: branch })),
				{ value: ".", label: ". (current branch)" },
				{ value: "--rebase", label: "--rebase (rebase local commits if diverged)" },
				{ value: "--merge", label: "--merge (merge upstream if diverged)" },
				{ value: "--ff-only", label: "--ff-only (abort without prompt if diverged)" },
			].filter((item) => item.value.startsWith(trimmedPrefix));

			return items.length > 0 ? items : null;
		},
		handler: async (rawArguments: string, context: ExtensionCommandContext) => {
			const workingDirectory = context.cwd;
			currentWorkingDirectory = workingDirectory;

			const notify = (message: string, level: "info" | "warning" | "error") => {
				if (context.hasUI) {
					context.ui.notify(message, level);
				}
			};

			const setStatus = (statusText: string | undefined) => {
				if (context.hasUI) {
					context.ui.setStatus("git-main", statusText);
				}
			};

			const parsedArguments = parseMainArguments(rawArguments);
			if (parsedArguments.error) {
				notify(parsedArguments.error, "error");
				return;
			}

			const insideWorkTree = await runGit(pi, ["rev-parse", "--is-inside-work-tree"], workingDirectory);
			if (insideWorkTree.code !== 0 || insideWorkTree.stdout.trim() !== "true") {
				notify("Not inside a git repository", "error");
				return;
			}

			const inProgressOperation = await detectInProgressGitOperation(pi, workingDirectory);
			if (inProgressOperation) {
				notify(
					`Cannot run /main while a git ${inProgressOperation} is in progress; finish or abort it first`,
					"error",
				);
				return;
			}

			const currentBranchResult = await runGit(pi, ["rev-parse", "--abbrev-ref", "HEAD"], workingDirectory);
			if (currentBranchResult.code !== 0) {
				notify(
					summarizeGitError(
						currentBranchResult.stderr,
						currentBranchResult.stdout,
						"Failed to determine current git branch",
					),
					"error",
				);
				return;
			}
			const currentBranch = currentBranchResult.stdout.trim();

			let targetBranch: string;
			if (parsedArguments.requestedBranch === ".") {
				if (currentBranch === "HEAD") {
					notify("HEAD is detached; pass a branch name or run /main", "error");
					return;
				}
				targetBranch = currentBranch;
			} else if (parsedArguments.requestedBranch.length > 0) {
				targetBranch = parsedArguments.requestedBranch;
			} else {
				targetBranch = await resolveDefaultBranch(pi, workingDirectory);
			}

			let switchedBranch = false;
			let didCreateAutostash = false;

			const ensureAutostash = async (): Promise<boolean> => {
				if (didCreateAutostash) {
					return true;
				}
				if (!(await hasTrackedDirtyChanges(pi, workingDirectory))) {
					return false;
				}
				setStatus("Stashing local tracked changes…");
				const beforeStashSha = await getTopStashSha(pi, workingDirectory);
				const timestamp = new Date().toISOString();
				const stashResult = await runGit(
					pi,
					["stash", "push", "-m", `pi /main autostash (${timestamp})`],
					workingDirectory,
					30_000,
				);
				if (stashResult.code !== 0) {
					notify(
						`Failed to autostash local changes: ${summarizeGitError(
							stashResult.stderr,
							stashResult.stdout,
							"git stash push failed",
						)}`,
						"error",
					);
					return false;
				}
				const afterStashSha = await getTopStashSha(pi, workingDirectory);
				if (afterStashSha && afterStashSha !== beforeStashSha) {
					didCreateAutostash = true;
					return true;
				}
				return false;
			};

			const restoreAutostash = async (): Promise<AutostashRestoreOutcome> => {
				if (!didCreateAutostash) {
					return { restored: false };
				}
				setStatus("Restoring stashed changes…");
				const popResult = await runGit(pi, ["stash", "pop"], workingDirectory, 30_000);
				didCreateAutostash = false;
				if (popResult.code !== 0) {
					return {
						restored: false,
						conflictError: summarizeGitError(
							popResult.stderr,
							popResult.stdout,
							"git stash pop had conflicts",
						),
					};
				}
				return { restored: true };
			};

			try {
				if (currentBranch !== targetBranch) {
					const conflictingWorktree = await findOtherWorktreeHoldingBranch(pi, workingDirectory, targetBranch);
					if (conflictingWorktree) {
						notify(
							`Branch '${targetBranch}' is already checked out in worktree ${conflictingWorktree} — run /worktree-done to return there, or run /main . to sync this branch`,
							"error",
						);
						return;
					}

					setStatus(`git checkout ${targetBranch}…`);
					let checkoutResult = await runGit(pi, ["checkout", targetBranch], workingDirectory);

					if (checkoutResult.code !== 0 && isDirtyTreeConflictError(checkoutResult.stderr, checkoutResult.stdout)) {
						if (await ensureAutostash()) {
							setStatus(`git checkout ${targetBranch}…`);
							checkoutResult = await runGit(pi, ["checkout", targetBranch], workingDirectory);
						}
					}

					if (checkoutResult.code !== 0 && isMissingBranchError(checkoutResult.stderr, checkoutResult.stdout)) {
						setStatus(`git fetch origin (${targetBranch})…`);
						const fetchResult = await runGit(pi, ["fetch", "--prune", "origin"], workingDirectory, 60_000);
						if (fetchResult.code === 0) {
							const remoteRefCheck = await runGit(
								pi,
								["show-ref", "--verify", "--quiet", `refs/remotes/origin/${targetBranch}`],
								workingDirectory,
							);
							if (remoteRefCheck.code === 0) {
								setStatus(`git checkout --track origin/${targetBranch}…`);
								checkoutResult = await runGit(
									pi,
									["checkout", "--track", `origin/${targetBranch}`],
									workingDirectory,
								);
								if (
									checkoutResult.code !== 0 &&
									isDirtyTreeConflictError(checkoutResult.stderr, checkoutResult.stdout) &&
									(await ensureAutostash())
								) {
									setStatus(`git checkout --track origin/${targetBranch}…`);
									checkoutResult = await runGit(
										pi,
										["checkout", "--track", `origin/${targetBranch}`],
										workingDirectory,
									);
								}
							}
						}
					}

					if (checkoutResult.code !== 0) {
						const restoreOutcome = await restoreAutostash();
						const untrackedHint = isUntrackedOverwriteError(checkoutResult.stderr, checkoutResult.stdout)
							? " (move or remove the conflicting untracked files first)"
							: "";
						notify(
							`Failed to switch to ${targetBranch}: ${summarizeGitError(
								checkoutResult.stderr,
								checkoutResult.stdout,
								"git checkout failed",
							)}${untrackedHint}${formatRestoreNote(restoreOutcome)}`,
							"error",
						);
						return;
					}
					switchedBranch = true;
				}

				const switchPrefix = switchedBranch ? `Switched to ${targetBranch} · ` : "";
				const beforeShaResult = await runGit(pi, ["rev-parse", "--short", "HEAD"], workingDirectory);
				const beforeSha = beforeShaResult.code === 0 ? beforeShaResult.stdout.trim() : "";

				const upstream = await resolveUpstreamForBranch(pi, workingDirectory, targetBranch);
				if (!upstream) {
					const restoreOutcome = await restoreAutostash();
					const branchPrefix = switchedBranch ? `Switched to ${targetBranch}` : `On ${targetBranch}`;
					notify(
						`${branchPrefix}, but no upstream or origin remote is configured to pull${formatRestoreNote(restoreOutcome)}`,
						"warning",
					);
					return;
				}

				setStatus(`git fetch --prune ${upstream.remoteName}…`);
				const fetchResult = await runGit(
					pi,
					["fetch", "--prune", upstream.remoteName],
					workingDirectory,
					60_000,
				);
				if (fetchResult.code !== 0) {
					const restoreOutcome = await restoreAutostash();
					notify(
						`${switchPrefix}git fetch ${upstream.remoteName} failed: ${summarizeGitError(
							fetchResult.stderr,
							fetchResult.stdout,
							"git fetch failed",
						)}${formatRestoreNote(restoreOutcome)}`,
						"error",
					);
					return;
				}

				const upstreamExists = await runGit(
					pi,
					["rev-parse", "--verify", "--quiet", upstream.upstreamRef],
					workingDirectory,
				);
				if (upstreamExists.code !== 0) {
					const restoreOutcome = await restoreAutostash();
					notify(
						`${switchPrefix}Remote ref ${upstream.upstreamRef} does not exist (branch may not be pushed or was deleted on ${upstream.remoteName})${formatRestoreNote(restoreOutcome)}`,
						"warning",
					);
					return;
				}

				const divergence = await getDivergenceCounts(pi, workingDirectory, upstream.upstreamRef);
				if (!divergence) {
					const restoreOutcome = await restoreAutostash();
					notify(
						`${switchPrefix}Failed to compare ${targetBranch} with ${upstream.upstreamRef}${formatRestoreNote(restoreOutcome)}`,
						"error",
					);
					return;
				}

				// Case 1: Already up to date (or strictly ahead of upstream).
				if (divergence.behind === 0) {
					const restoreOutcome = await restoreAutostash();
					if (divergence.ahead > 0) {
						notify(
							`${switchPrefix}${targetBranch} has all commits from ${upstream.upstreamRef} (${divergence.ahead} local commit(s) ahead${beforeSha ? ` at ${beforeSha}` : ""})${formatRestoreNote(restoreOutcome)}`,
							restoreOutcome.conflictError ? "warning" : "info",
						);
						return;
					}
					notify(
						`${switchPrefix}${targetBranch} is already up to date${beforeSha ? ` (${beforeSha})` : ""}${formatRestoreNote(restoreOutcome)}`,
						restoreOutcome.conflictError ? "warning" : "info",
					);
					return;
				}

				// Case 2: Clean fast-forward possible (ahead === 0, behind > 0).
				if (divergence.ahead === 0) {
					setStatus(`git merge --ff-only ${upstream.upstreamRef}…`);
					let mergeResult = await runGit(
						pi,
						["merge", "--ff-only", upstream.upstreamRef],
						workingDirectory,
						60_000,
					);
					if (mergeResult.code !== 0 && isDirtyTreeConflictError(mergeResult.stderr, mergeResult.stdout)) {
						if (await ensureAutostash()) {
							setStatus(`git merge --ff-only ${upstream.upstreamRef}…`);
							mergeResult = await runGit(
								pi,
								["merge", "--ff-only", upstream.upstreamRef],
								workingDirectory,
								60_000,
							);
						}
					}
					if (mergeResult.code !== 0) {
						const restoreOutcome = await restoreAutostash();
						const untrackedHint = isUntrackedOverwriteError(mergeResult.stderr, mergeResult.stdout)
							? " (move or remove the conflicting untracked files first)"
							: "";
						notify(
							`${switchPrefix}git merge --ff-only ${upstream.upstreamRef} failed: ${summarizeGitError(
								mergeResult.stderr,
								mergeResult.stdout,
								"fast-forward failed",
							)}${untrackedHint}${formatRestoreNote(restoreOutcome)}`,
							"error",
						);
						return;
					}

					const afterShaResult = await runGit(pi, ["rev-parse", "--short", "HEAD"], workingDirectory);
					const afterSha = afterShaResult.code === 0 ? afterShaResult.stdout.trim() : "";
					const restoreOutcome = await restoreAutostash();
					const updateSummary =
						beforeSha && afterSha && beforeSha !== afterSha
							? `Updated ${targetBranch} (${beforeSha} → ${afterSha}, +${divergence.behind})`
							: `Updated ${targetBranch}${afterSha ? ` (${afterSha})` : ""}`;
					notify(
						`${switchPrefix}${updateSummary}${formatRestoreNote(restoreOutcome)}`,
						restoreOutcome.conflictError ? "warning" : "info",
					);
					return;
				}

				// Case 3: Branch diverged (ahead > 0 && behind > 0).
				const allUpstream = await areAllLocalCommitsUpstream(pi, workingDirectory, upstream.upstreamRef);
				const localPreview = await getLocalAheadCommitPreview(pi, workingDirectory, upstream.upstreamRef);

				let chosenAction: "rebase" | "merge" | "reset-with-backup" | "cancel" = "cancel";
				if (parsedArguments.strategy === "rebase") {
					chosenAction = "rebase";
				} else if (parsedArguments.strategy === "merge") {
					chosenAction = "merge";
				} else if (parsedArguments.strategy === "ff-only") {
					const restoreOutcome = await restoreAutostash();
					const previewNote = localPreview.length > 0 ? ` · local: ${localPreview.join("; ")}` : "";
					notify(
						`${switchPrefix}${targetBranch} diverged from ${upstream.upstreamRef} (${divergence.ahead} ahead, ${divergence.behind} behind)${previewNote} · run /main --rebase or /main --merge${formatRestoreNote(restoreOutcome)}`,
						"error",
					);
					return;
				} else if (context.hasUI) {
					const rebaseOption = `Rebase ${divergence.ahead} local commit(s) onto ${upstream.upstreamRef} (recommended)`;
					const mergeOption = `Merge ${upstream.upstreamRef} into ${targetBranch}`;
					const resetOption = allUpstream
						? `Reset ${targetBranch} to ${upstream.upstreamRef} (local commits appear already upstream; saves backup branch)`
						: `Reset ${targetBranch} to ${upstream.upstreamRef} (saves backup branch first)`;
					const cancelOption = "Cancel (keep diverged)";

					const upstreamHint = allUpstream ? " · local patches appear already upstream" : "";
					const selectedChoice = await context.ui.select(
						`${targetBranch} diverged from ${upstream.upstreamRef} (${divergence.ahead} ahead, ${divergence.behind} behind${upstreamHint}):`,
						allUpstream
							? [resetOption, rebaseOption, mergeOption, cancelOption]
							: [rebaseOption, mergeOption, resetOption, cancelOption],
					);

					if (selectedChoice === rebaseOption) {
						chosenAction = "rebase";
					} else if (selectedChoice === mergeOption) {
						chosenAction = "merge";
					} else if (selectedChoice === resetOption) {
						chosenAction = "reset-with-backup";
					} else {
						chosenAction = "cancel";
					}
				} else {
					const restoreOutcome = await restoreAutostash();
					notify(
						`${switchPrefix}${targetBranch} diverged from ${upstream.upstreamRef} (${divergence.ahead} ahead, ${divergence.behind} behind) · run /main --rebase or /main --merge${formatRestoreNote(restoreOutcome)}`,
						"error",
					);
					return;
				}

				if (chosenAction === "cancel") {
					const restoreOutcome = await restoreAutostash();
					notify(
						`${switchPrefix}Kept ${targetBranch} diverged (${divergence.ahead} ahead, ${divergence.behind} behind ${upstream.upstreamRef})${formatRestoreNote(restoreOutcome)}`,
						"warning",
					);
					return;
				}

				// Stash tracked dirty changes before rebase/merge/reset so operations never fail mid-flight.
				await ensureAutostash();

				if (chosenAction === "rebase") {
					setStatus(`git rebase ${upstream.upstreamRef}…`);
					const rebaseResult = await runGit(pi, ["rebase", upstream.upstreamRef], workingDirectory, 60_000);
					if (rebaseResult.code !== 0) {
						setStatus("Aborting conflicted rebase…");
						await runGit(pi, ["rebase", "--abort"], workingDirectory, 15_000);
						const restoreOutcome = await restoreAutostash();
						notify(
							`${switchPrefix}Rebase onto ${upstream.upstreamRef} conflicted and was aborted cleanly: ${summarizeGitError(
								rebaseResult.stderr,
								rebaseResult.stdout,
								"git rebase failed",
							)}${formatRestoreNote(restoreOutcome)}`,
							"error",
						);
						return;
					}

					const afterShaResult = await runGit(pi, ["rev-parse", "--short", "HEAD"], workingDirectory);
					const afterSha = afterShaResult.code === 0 ? afterShaResult.stdout.trim() : "";
					const restoreOutcome = await restoreAutostash();
					notify(
						`${switchPrefix}Rebased ${targetBranch} onto ${upstream.upstreamRef} (${beforeSha} → ${afterSha})${formatRestoreNote(restoreOutcome)}`,
						restoreOutcome.conflictError ? "warning" : "info",
					);
					return;
				}

				if (chosenAction === "merge") {
					setStatus(`git merge --no-edit ${upstream.upstreamRef}…`);
					const mergeResult = await runGit(
						pi,
						["merge", "--no-edit", upstream.upstreamRef],
						workingDirectory,
						60_000,
					);
					if (mergeResult.code !== 0) {
						setStatus("Aborting conflicted merge…");
						await runGit(pi, ["merge", "--abort"], workingDirectory, 15_000);
						const restoreOutcome = await restoreAutostash();
						notify(
							`${switchPrefix}Merge from ${upstream.upstreamRef} conflicted and was aborted cleanly: ${summarizeGitError(
								mergeResult.stderr,
								mergeResult.stdout,
								"git merge failed",
							)}${formatRestoreNote(restoreOutcome)}`,
							"error",
						);
						return;
					}

					const afterShaResult = await runGit(pi, ["rev-parse", "--short", "HEAD"], workingDirectory);
					const afterSha = afterShaResult.code === 0 ? afterShaResult.stdout.trim() : "";
					const restoreOutcome = await restoreAutostash();
					notify(
						`${switchPrefix}Merged ${upstream.upstreamRef} into ${targetBranch} (${beforeSha} → ${afterSha})${formatRestoreNote(restoreOutcome)}`,
						restoreOutcome.conflictError ? "warning" : "info",
					);
					return;
				}

				if (chosenAction === "reset-with-backup") {
					const backupBranch = buildBackupBranchName(targetBranch);
					setStatus(`Creating backup branch ${backupBranch}…`);
					const backupResult = await runGit(pi, ["branch", backupBranch, "HEAD"], workingDirectory, 10_000);
					if (backupResult.code !== 0) {
						const restoreOutcome = await restoreAutostash();
						notify(
							`${switchPrefix}Aborted reset because creating backup branch ${backupBranch} failed: ${summarizeGitError(
								backupResult.stderr,
								backupResult.stdout,
								"git branch failed",
							)}${formatRestoreNote(restoreOutcome)}`,
							"error",
						);
						return;
					}

					setStatus(`git reset --hard ${upstream.upstreamRef}…`);
					const resetResult = await runGit(
						pi,
						["reset", "--hard", upstream.upstreamRef],
						workingDirectory,
						30_000,
					);
					if (resetResult.code !== 0) {
						const restoreOutcome = await restoreAutostash();
						notify(
							`${switchPrefix}git reset --hard ${upstream.upstreamRef} failed (backup kept at ${backupBranch}): ${summarizeGitError(
								resetResult.stderr,
								resetResult.stdout,
								"git reset failed",
							)}${formatRestoreNote(restoreOutcome)}`,
							"error",
						);
						return;
					}

					const afterShaResult = await runGit(pi, ["rev-parse", "--short", "HEAD"], workingDirectory);
					const afterSha = afterShaResult.code === 0 ? afterShaResult.stdout.trim() : "";
					const restoreOutcome = await restoreAutostash();
					notify(
						`${switchPrefix}Reset ${targetBranch} to ${upstream.upstreamRef} (${afterSha}) · saved previous commits to ${backupBranch} (${beforeSha})${formatRestoreNote(restoreOutcome)}`,
						restoreOutcome.conflictError ? "warning" : "info",
					);
					return;
				}
			} finally {
				setStatus(undefined);
			}
		},
	});
}
