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

export default function gitMainExtension(pi: ExtensionAPI) {
	let currentWorkingDirectory = process.cwd();

	pi.on("session_start", (_event, context) => {
		currentWorkingDirectory = context.cwd;
	});

	pi.registerCommand("main", {
		description: "Switch to main (or a specified branch) and run git pull --ff-only",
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
			try {
				if (currentBranch !== targetBranch) {
					setStatus(`git checkout ${targetBranch}…`);
					const checkoutResult = await runGit(pi, ["checkout", targetBranch], workingDirectory);
					if (checkoutResult.code !== 0) {
						notify(
							`Failed to switch to ${targetBranch}: ${summarizeGitError(
								checkoutResult.stderr,
								checkoutResult.stdout,
								"git checkout failed",
							)}`,
							"error",
						);
						return;
					}
					switchedBranch = true;
				}

				const beforeShaResult = await runGit(pi, ["rev-parse", "--short", "HEAD"], workingDirectory);
				const beforeSha = beforeShaResult.code === 0 ? beforeShaResult.stdout.trim() : "";

				setStatus(`git pull --ff-only (${targetBranch})…`);
				const pullResult = await runGit(pi, ["pull", "--ff-only"], workingDirectory, 60_000);
				if (pullResult.code !== 0) {
					const prefix = switchedBranch ? `Switched to ${targetBranch}, but ` : "";
					notify(
						`${prefix}git pull --ff-only failed: ${summarizeGitError(
							pullResult.stderr,
							pullResult.stdout,
							"fast-forward pull failed",
						)}`,
						"error",
					);
					return;
				}

				const afterShaResult = await runGit(pi, ["rev-parse", "--short", "HEAD"], workingDirectory);
				const afterSha = afterShaResult.code === 0 ? afterShaResult.stdout.trim() : "";

				const switchPrefix = switchedBranch ? `Switched to ${targetBranch} · ` : "";
				if (beforeSha && afterSha && beforeSha !== afterSha) {
					notify(`${switchPrefix}Updated ${targetBranch} (${beforeSha} → ${afterSha})`, "info");
				} else {
					const shaSuffix = afterSha || beforeSha ? ` (${afterSha || beforeSha})` : "";
					notify(`${switchPrefix}${targetBranch} is already up to date${shaSuffix}`, "info");
				}
			} finally {
				setStatus(undefined);
			}
		},
	});
}
