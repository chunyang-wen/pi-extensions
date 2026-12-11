import { existsSync } from "node:fs";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";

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

	const hasMain = await runGit(pi, ["show-ref", "--verify", "--quiet", "refs/heads/main"], workingDirectory);
	if (hasMain.code === 0) {
		return "main";
	}

	const hasMaster = await runGit(pi, ["show-ref", "--verify", "--quiet", "refs/heads/master"], workingDirectory);
	if (hasMaster.code === 0) {
		return "master";
	}

	return "main";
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
	return lines.slice(0, 3).join(" | ");
}

function isDirtyTreeConflictError(stderr: string, stdout: string): boolean {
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

function isDivergedFastForwardError(stderr: string, stdout: string): boolean {
	const combined = `${stderr}\n${stdout}`.toLowerCase();
	return (
		combined.includes("not possible to fast-forward") ||
		combined.includes("need to specify how to reconcile divergent branches") ||
		combined.includes("cannot fast-forward")
	);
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

async function resolveDivergenceSummary(
	pi: ExtensionAPI,
	workingDirectory: string,
	upstreamRef: string,
): Promise<string> {
	if (!upstreamRef) {
		return "";
	}
	const countResult = await runGit(
		pi,
		["rev-list", "--left-right", "--count", `HEAD...${upstreamRef}`],
		workingDirectory,
		5_000,
	);
	if (countResult.code !== 0) {
		return "";
	}
	const parts = countResult.stdout.trim().split(/\s+/);
	if (parts.length !== 2) {
		return "";
	}
	return ` (${parts[0]} ahead, ${parts[1]} behind ${upstreamRef})`;
}

export default function gitMainExtension(pi: ExtensionAPI) {
	let currentWorkingDirectory = process.cwd();

	pi.on("session_start", (_event, context) => {
		currentWorkingDirectory = context.cwd;
	});

	pi.registerCommand("main", {
		description: "Switch to main (or a specified branch) and fast-forward pull safely",
		getArgumentCompletions: async (argumentPrefix: string): Promise<AutocompleteItem[] | null> => {
			const branchListResult = await runGit(
				pi,
				["for-each-ref", "--format=%(refname:short)", "refs/heads"],
				currentWorkingDirectory,
				2_000,
			);
			if (branchListResult.code !== 0) {
				return null;
			}

			const trimmedPrefix = argumentPrefix.trim();
			const branches = branchListResult.stdout
				.split("\n")
				.map((line) => line.trim())
				.filter((line) => line.length > 0);

			const items: AutocompleteItem[] = [
				...branches.map((branch) => ({ value: branch, label: branch })),
				{ value: ".", label: ". (current branch)" },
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

			const requestedBranch = rawArguments.trim();
			if (requestedBranch.startsWith("-")) {
				notify(`Invalid branch name: ${requestedBranch}`, "error");
				return;
			}

			let targetBranch: string;
			if (requestedBranch === ".") {
				if (currentBranch === "HEAD") {
					notify("HEAD is detached; pass a branch name or run /main", "error");
					return;
				}
				targetBranch = currentBranch;
			} else if (requestedBranch.length > 0) {
				targetBranch = requestedBranch;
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

			const restoreAutostash = async (): Promise<{ restored: boolean; conflictError?: string }> => {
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
						const restoreNote = restoreOutcome.conflictError
							? ` (stash restore also failed: ${restoreOutcome.conflictError})`
							: "";
						notify(
							`Failed to switch to ${targetBranch}: ${summarizeGitError(
								checkoutResult.stderr,
								checkoutResult.stdout,
								"git checkout failed",
							)}${restoreNote}`,
							"error",
						);
						return;
					}
					switchedBranch = true;
				}

				const beforeShaResult = await runGit(pi, ["rev-parse", "--short", "HEAD"], workingDirectory);
				const beforeSha = beforeShaResult.code === 0 ? beforeShaResult.stdout.trim() : "";

				const upstreamResult = await runGit(
					pi,
					["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"],
					workingDirectory,
				);
				let pullArguments: string[];
				let upstreamRef = "";
				if (upstreamResult.code === 0 && upstreamResult.stdout.trim()) {
					upstreamRef = upstreamResult.stdout.trim();
					pullArguments = ["pull", "--no-rebase", "--ff-only"];
				} else {
					const originCheck = await runGit(pi, ["remote", "get-url", "origin"], workingDirectory);
					if (originCheck.code !== 0) {
						const restoreOutcome = await restoreAutostash();
						const switchPrefix = switchedBranch ? `Switched to ${targetBranch}` : `On ${targetBranch}`;
						const stashSuffix = restoreOutcome.restored ? " · restored stashed changes" : "";
						notify(
							`${switchPrefix}, but no upstream or origin remote is configured to pull${stashSuffix}`,
							"warning",
						);
						return;
					}
					upstreamRef = `origin/${targetBranch}`;
					pullArguments = ["pull", "--no-rebase", "--ff-only", "origin", targetBranch];
				}

				setStatus(`git pull --no-rebase --ff-only (${targetBranch})…`);
				let pullResult = await runGit(pi, pullArguments, workingDirectory, 60_000);

				if (pullResult.code !== 0 && isDirtyTreeConflictError(pullResult.stderr, pullResult.stdout)) {
					if (await ensureAutostash()) {
						setStatus(`git pull --no-rebase --ff-only (${targetBranch})…`);
						pullResult = await runGit(pi, pullArguments, workingDirectory, 60_000);
					}
				}

				if (pullResult.code !== 0) {
					const restoreOutcome = await restoreAutostash();
					const prefix = switchedBranch ? `Switched to ${targetBranch}, but ` : "";
					const divergenceDetail = isDivergedFastForwardError(pullResult.stderr, pullResult.stdout)
						? await resolveDivergenceSummary(pi, workingDirectory, upstreamRef)
						: "";
					const restoreNote = restoreOutcome.conflictError
						? ` · autostash preserved in git stash (${restoreOutcome.conflictError})`
						: restoreOutcome.restored
							? " · restored stashed changes"
							: "";
					notify(
						`${prefix}git pull --ff-only failed${divergenceDetail}: ${summarizeGitError(
							pullResult.stderr,
							pullResult.stdout,
							"fast-forward pull failed",
						)}${restoreNote}`,
						"error",
					);
					return;
				}

				const afterShaResult = await runGit(pi, ["rev-parse", "--short", "HEAD"], workingDirectory);
				const afterSha = afterShaResult.code === 0 ? afterShaResult.stdout.trim() : "";

				const restoreOutcome = await restoreAutostash();
				const switchPrefix = switchedBranch ? `Switched to ${targetBranch} · ` : "";
				const updateSummary =
					beforeSha && afterSha && beforeSha !== afterSha
						? `Updated ${targetBranch} (${beforeSha} → ${afterSha})`
						: `${targetBranch} is already up to date${afterSha || beforeSha ? ` (${afterSha || beforeSha})` : ""}`;

				if (restoreOutcome.conflictError) {
					notify(
						`${switchPrefix}${updateSummary}, but restoring autostash conflicted — changes remain in git stash (${restoreOutcome.conflictError})`,
						"warning",
					);
					return;
				}

				const stashSuffix = restoreOutcome.restored ? " · restored stashed changes" : "";
				notify(`${switchPrefix}${updateSummary}${stashSuffix}`, "info");
			} finally {
				setStatus(undefined);
			}
		},
	});
}
