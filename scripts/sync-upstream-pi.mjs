#!/usr/bin/env node
// Merges upstream Pi into one rolling review branch and keeps its pull request current.
// Used by .github/workflows/sync-upstream-pi.yml: one job runs `prepare` and validates the merge; a second,
// on a fresh runner, runs `prepare` again and `publish` pushes.
// The workflow runs a copy from outside the checkout, so only Node built-ins may be imported.

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const SYNC_BRANCH = "automation/pi-sync";
export const BOT_NAME = "october-dev-bot";
export const BOT_EMAIL = "204613038+october-dev-bot@users.noreply.github.com";
const BRANCH_REF = `refs/heads/${SYNC_BRANCH}`;
const WORKFLOWS = ".github/workflows";
// Commit trailer on a sync commit that left upstream workflow changes out.
const PRESERVED_TRAILER = "Upstream-Workflows-Preserved";
// October has no contributor gate. Upstream Pi keeps these files and commits to APPROVED_CONTRIBUTORS on every
// approval, so they are dropped instead of conflicting on paths October deleted on purpose.
const GATE_FILES = [
	".github/APPROVED_CONTRIBUTORS",
	".github/workflows/pr-gate.yml",
	".github/workflows/issue-gate.yml",
	".github/workflows/approve-contributor.yml",
];
const CONFLICT_KINDS = {
	UU: "modified on both sides",
	AA: "added on both sides",
	UD: "deleted upstream, modified by October (October's file kept)",
	DU: "deleted by October, modified upstream (upstream's file restored)",
	AU: "added by October",
	UA: "added upstream",
	DD: "deleted on both sides",
};
// GitHub rejects pull request bodies over 65536 code points.
const MAX_BODY = 65_536;

function git(cwd, ...args) {
	return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }).trimEnd();
}

function succeeds(cwd, ...args) {
	try {
		execFileSync("git", args, { cwd, stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

function isAncestor(cwd, ancestor, descendant) {
	return succeeds(cwd, "merge-base", "--is-ancestor", ancestor, descendant);
}

/** List this repository's sync pull requests: the open one with its report, the others with only their head. */
function listPullRequests(gh) {
	// Forks can open pull requests from a branch of the same name; the owner filter leaves those out.
	const endpoint = `repos/{owner}/{repo}/pulls?base=main&head={owner}:${SYNC_BRANCH}&state=all`;
	const fields =
		'.[] | if .state == "open" then {number,state:"OPEN",isDraft:.draft,body:(.body // "")} else {state:"CLOSED",headRefOid:.head.sha} end | @json';
	const output = gh(["api", endpoint, "--paginate", "--jq", fields]);
	return output
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line));
}

/** Return the sync branch head on origin, or "" when the branch does not exist. */
function remoteBranchHead(cwd) {
	return git(cwd, "ls-remote", "origin", BRANCH_REF).split("\t")[0];
}

function assertBranchAt(cwd, expected) {
	const head = remoteBranchHead(cwd);
	if (head !== expected) throw new Error(`${SYNC_BRANCH} moved from ${expected} to ${head || "nothing"}; stopping`);
}

/** Whether the report and review state of `pr` were fully published for the bot commit `head`. */
function isPublished(pr, head) {
	const marker = [...pr.body.matchAll(/<!-- pi-sync-state: commit=(\w+) draft=(true|false) -->/g)].at(-1);
	// A pull request meant to be ready but still a draft had its promotion fail.
	return marker?.[1] === head && (marker[2] === "true" || !pr.isDraft);
}

/** Return why the existing sync branch must be left alone, or undefined if it may be rebuilt. */
function keepReason(cwd, branchHead, upstreamSha, pullRequests, hasWorkflowToken) {
	if (!branchHead || isAncestor(cwd, branchHead, "HEAD")) return undefined;
	const open = pullRequests.find((pr) => pr.state === "OPEN");
	if (git(cwd, "log", "-1", "--format=%ce", branchHead) !== BOT_EMAIL) {
		if (!open && pullRequests.some((pr) => pr.headRefOid === branchHead)) return undefined;
		return `${SYNC_BRANCH} ends in a commit the automation did not make. Merge it, or delete the branch, before upstream ${upstreamSha.slice(0, 12)} can be synced.`;
	}
	const trailer = `--format=%(trailers:key=${PRESERVED_TRAILER},valueonly)`;
	// With the token now set, a commit that left workflow changes out is rebuilt to include them.
	if (hasWorkflowToken && git(cwd, "log", "-1", trailer, branchHead).trim() === "true") return undefined;
	const current = isAncestor(cwd, upstreamSha, branchHead) && isAncestor(cwd, "HEAD", branchHead);
	if (open && current && isPublished(open, branchHead)) {
		return `#${open.number} already contains upstream ${upstreamSha.slice(0, 12)} and the current main.`;
	}
	return undefined;
}

/** Restore October's workflow files in the pending merge; return the upstream workflow changes left out. */
function skipWorkflowChanges(cwd, upstreamSha) {
	const base = git(cwd, "merge-base", "HEAD", upstreamSha).split("\n")[0];
	const changes = git(cwd, "diff", "--name-status", "--no-renames", base, upstreamSha, "--", WORKFLOWS)
		.split("\n")
		.filter(Boolean)
		.map((line) => {
			const [status, path] = line.split("\t");
			return { status, path };
		})
		.filter((change) => !GATE_FILES.includes(change.path));
	git(cwd, "rm", "-r", "-q", "-f", "--cached", "--ignore-unmatch", WORKFLOWS);
	rmSync(join(cwd, WORKFLOWS), { recursive: true, force: true });
	if (git(cwd, "ls-tree", "HEAD", "--", WORKFLOWS)) git(cwd, "checkout", "HEAD", "--", WORKFLOWS);
	return changes;
}

/** Stage every unmerged path as it is in the worktree, conflict markers included, and describe each one. */
function stageConflicts(cwd) {
	const conflicts = git(cwd, "status", "--porcelain", "-z", "--no-renames")
		.split("\0")
		.filter((entry) => Object.hasOwn(CONFLICT_KINDS, entry.slice(0, 2)))
		.map((entry) => ({ path: entry.slice(3), kind: CONFLICT_KINDS[entry.slice(0, 2)] }));
	for (const { path } of conflicts) {
		if (existsSync(join(cwd, path))) git(cwd, "add", "-f", "--", path);
		else git(cwd, "rm", "-q", "--cached", "--ignore-unmatch", "--", path);
	}
	return conflicts;
}

/**
 * Merge `upstream/main` into a local sync branch without committing. Returns `{ proceed: false, reason }` when
 * there is nothing to publish, else the state `publish` needs.
 */
export function prepare({ cwd, gh, hasWorkflowToken }) {
	const upstreamSha = git(cwd, "rev-parse", "upstream/main");
	if (isAncestor(cwd, upstreamSha, "HEAD")) {
		return { proceed: false, reason: `main already contains upstream ${upstreamSha.slice(0, 12)}.` };
	}
	const branchHead = remoteBranchHead(cwd);
	if (branchHead) git(cwd, "fetch", "--no-tags", "origin", BRANCH_REF);
	const reason = keepReason(cwd, branchHead, upstreamSha, listPullRequests(gh), hasWorkflowToken);
	if (reason) return { proceed: false, reason };

	const commits = Number(git(cwd, "rev-list", "--count", `HEAD..${upstreamSha}`));
	git(cwd, "checkout", "-q", "-B", SYNC_BRANCH);
	// The merge exits non-zero on conflicts; a missing MERGE_HEAD is the real failure.
	succeeds(
		cwd,
		"-c",
		`user.name=${BOT_NAME}`,
		"-c",
		`user.email=${BOT_EMAIL}`,
		"merge",
		"--no-commit",
		"--no-ff",
		upstreamSha,
	);
	if (!succeeds(cwd, "rev-parse", "-q", "--verify", "MERGE_HEAD")) {
		throw new Error(`git merge ${upstreamSha} did not start`);
	}
	git(cwd, "rm", "-r", "-q", "-f", "--ignore-unmatch", "--", ...GATE_FILES);
	const skippedWorkflows = hasWorkflowToken ? [] : skipWorkflowChanges(cwd, upstreamSha);
	const conflicts = stageConflicts(cwd);
	return { proceed: true, upstreamSha, branchHead, commits, conflicts, skippedWorkflows, hasWorkflowToken };
}

/** Return as many leading lines as fit in `budget` characters, newlines included. */
function fitting(lines, budget) {
	let used = 0;
	const end = lines.findIndex((line) => {
		used += line.length + 1;
		return used > budget;
	});
	return end === -1 ? lines : lines.slice(0, end);
}

function textLength(lines) {
	return lines.reduce((total, line) => total + line.length + 1, 0);
}

function renderBody(report, conflictLines, skippedLines) {
	const { upstreamSha, commits, conflicts, skippedWorkflows, hasWorkflowToken, validation, runUrl } = report;
	const lines = [
		`Automated merge of earendil-works/pi@${upstreamSha} (${commits} upstream commits).`,
		"",
		"**Merge this pull request with a merge commit. Do not squash or rebase:** that loses the merge base, and the next sync conflicts on everything again.",
		"",
		"Review October-owned branding, multiplayer, Bus, and release integrations before merging.",
		"",
		"While this pull request is open, pushing your own commits to this branch stops the automation from rewriting it.",
	];
	if (conflicts.length > 0) {
		lines.push(
			"",
			`## Conflicts (${conflicts.length} files)`,
			"",
			"Conflict markers are committed. Resolve them on this branch before marking the pull request ready. Binary files keep October's version.",
			"",
			...conflictLines,
		);
	}
	lines.push("", "## Validation", "");
	if (validation === "success") lines.push("Passed: `npm run build`, `npm run check`, `./test.sh`.");
	else if (validation === "skipped") lines.push("Not run because of the conflicts.");
	else
		lines.push(
			"**Failed** (`npm ci`, `npm run build`, `npm run check` or `./test.sh`, or they rewrote tracked files). See the workflow run.",
		);
	if (runUrl) lines.push("", `Workflow run: ${runUrl}`);
	if (skippedWorkflows.length > 0) {
		lines.push(
			"",
			"## Upstream workflow changes not included",
			"",
			`\`${WORKFLOWS}/\` is kept as on October's main because \`PI_SYNC_TOKEN\` is not set. Once this merges, later syncs will not offer these changes again, so port any that October needs:`,
			"",
			...skippedLines,
		);
	}
	if (!hasWorkflowToken) {
		lines.push(
			"",
			'Opened with `GITHUB_TOKEN`, so CI waits until someone with write access selects "Approve workflows to run".',
		);
	}
	if (report.commit) lines.push("", `<!-- pi-sync-state: commit=${report.commit} draft=${report.draft} -->`);
	return `${lines.join("\n")}\n`;
}

/**
 * Render the pull request description. `validation` is "success", "failure" or "skipped"; `commit` and `draft`
 * describe the published state. Lists too long for GitHub are shortened and written in full to `log`.
 */
export function buildPrBody(report, log = console.log) {
	const conflicts = report.conflicts.map(({ path, kind }) => `- \`${path}\`: ${kind}`);
	const skipped = report.skippedWorkflows.map(({ status, path }) => `- ${status} \`${path}\``);
	const full = renderBody(report, conflicts, skipped);
	// `length` counts UTF-16 units, never fewer than code points, so the exact count is only needed past the limit.
	if (full.length <= MAX_BODY || [...full].length <= MAX_BODY) return full;

	// Paths come from upstream: quoted, and with workflow commands off, so the log prints them as text.
	const token = randomUUID();
	log(`::stop-commands::${token}`);
	log(`All ${report.conflicts.length} conflicts:`);
	for (const { path, kind } of report.conflicts) log(`- ${JSON.stringify(path)}: ${kind}`);
	log(`All ${report.skippedWorkflows.length} upstream workflow changes not included:`);
	for (const { status, path } of report.skippedWorkflows) log(`- ${status} ${JSON.stringify(path)}`);
	log(`::${token}::`);

	const omitted = (count) => `- and ${count} more; the workflow run log lists every file`;
	const notices = [omitted(conflicts.length), omitted(skipped.length)];
	const budget = MAX_BODY - renderBody(report, [], []).length - textLength(notices);
	// Each list gets half, plus whatever the other one leaves unused.
	const shownSkipped = fitting(skipped, Math.max(Math.floor(budget / 2), budget - textLength(conflicts)));
	const shownConflicts = fitting(conflicts, budget - textLength(shownSkipped));
	const shorten = (all, shown) =>
		shown.length === all.length ? shown : [...shown, omitted(all.length - shown.length)];
	return renderBody(report, shorten(conflicts, shownConflicts), shorten(skipped, shownSkipped));
}

/** Commit the prepared merge, push the sync branch and create or update its pull request. */
export function publish({ cwd, gh, state, validation, runUrl, bodyFile }) {
	const { upstreamSha, branchHead, conflicts, skippedWorkflows } = state;
	const title = `fix(coding-agent): sync upstream Pi ${upstreamSha.slice(0, 12)}`;
	const message = skippedWorkflows.length > 0 ? [title, `${PRESERVED_TRAILER}: true`] : [title];
	git(
		cwd,
		"-c",
		`user.name=${BOT_NAME}`,
		"-c",
		`user.email=${BOT_EMAIL}`,
		"commit",
		"-q",
		"--no-verify",
		...message.flatMap((paragraph) => ["-m", paragraph]),
	);
	const commit = git(cwd, "rev-parse", "HEAD");
	const draft = conflicts.length > 0 || validation !== "success";
	const open = listPullRequests(gh).find((pr) => pr.state === "OPEN");
	const number = open && String(open.number);
	// A ready pull request must stop looking ready before unreviewable content reaches it.
	if (open && draft && !open.isDraft) {
		assertBranchAt(cwd, branchHead);
		gh(["pr", "ready", number, "--undo"]);
	}
	// The lease fails the push if anyone moved the branch since `prepare` read it.
	git(cwd, "push", `--force-with-lease=${BRANCH_REF}:${branchHead}`, "origin", `HEAD:${BRANCH_REF}`);

	writeFileSync(bodyFile, buildPrBody({ ...state, validation, runUrl, commit, draft }));
	assertBranchAt(cwd, commit);
	if (!open) {
		const args = ["pr", "create", "--base", "main", "--head", SYNC_BRANCH, "--title", title, "--body-file", bodyFile];
		gh(draft ? [...args, "--draft"] : args);
		return;
	}
	// `gh pr edit` also queries Projects, which GITHUB_TOKEN may not read.
	const endpoint = `repos/{owner}/{repo}/pulls/${number}`;
	gh(["api", "--method", "PATCH", endpoint, "-f", `title=${title}`, "-F", `body=@${bodyFile}`, "--silent"]);
	if (!draft && open.isDraft) {
		assertBranchAt(cwd, commit);
		gh(["pr", "ready", number]);
	}
}

function runGh(args) {
	return execFileSync("gh", args, { encoding: "utf8" });
}

function main(command) {
	const cwd = process.cwd();
	const temp = process.env.RUNNER_TEMP;
	if (!temp) throw new Error("RUNNER_TEMP is not set; this script runs in the sync workflow");
	const stateFile = join(temp, "pi-sync-state.json");
	if (command === "prepare") {
		const state = prepare({ cwd, gh: runGh, hasWorkflowToken: process.env.HAS_SYNC_TOKEN === "true" });
		if (!state.proceed) console.log(`::notice::${state.reason}`);
		else writeFileSync(stateFile, JSON.stringify(state));
		const validate = state.proceed && state.conflicts.length === 0;
		appendFileSync(process.env.GITHUB_OUTPUT, `proceed=${state.proceed}\nvalidate=${validate}\n`);
	} else if (command === "publish") {
		const state = JSON.parse(readFileSync(stateFile, "utf8"));
		publish({
			cwd,
			gh: runGh,
			state,
			validation: process.env.VALIDATION,
			runUrl: process.env.RUN_URL,
			bodyFile: join(temp, "pi-sync-pr.md"),
		});
	} else {
		throw new Error("Usage: node sync-upstream-pi.mjs <prepare|publish>");
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	main(process.argv[2]);
}
