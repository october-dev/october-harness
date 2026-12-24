import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { BOT_EMAIL, buildPrBody, prepare, publish, SYNC_BRANCH } from "./sync-upstream-pi.mjs";

let root;
let origin;
let upstream;
let checkouts;
let savedEnv;

beforeEach(() => {
	savedEnv = { ...process.env };
	Object.assign(process.env, {
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_AUTHOR_NAME: "Human",
		GIT_AUTHOR_EMAIL: "human@example.test",
		GIT_COMMITTER_NAME: "Human",
		GIT_COMMITTER_EMAIL: "human@example.test",
	});
	root = mkdtempSync(join(tmpdir(), "pi-sync-"));
	checkouts = 0;
	upstream = join(root, "upstream");
	origin = join(root, "origin.git");
	git(root, "init", "-q", "-b", "main", upstream);
	commit(upstream, {
		"app.txt": "base\n",
		"gone.txt": "base\n",
		".github/workflows/ci.yml": "base\n",
		".github/workflows/pr-gate.yml": "base\n",
	});
	git(root, "clone", "-q", "--bare", upstream, origin);
});

afterEach(() => {
	process.env = savedEnv;
	rmSync(root, { recursive: true, force: true });
});

function git(cwd, ...args) {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
}

function commit(cwd, files) {
	for (const [path, content] of Object.entries(files)) {
		if (content === null) {
			git(cwd, "rm", "-q", path);
			continue;
		}
		mkdirSync(dirname(join(cwd, path)), { recursive: true });
		writeFileSync(join(cwd, path), content);
		git(cwd, "add", path);
	}
	git(cwd, "commit", "-q", "-m", "change");
	return git(cwd, "rev-parse", "HEAD");
}

function checkout() {
	const directory = join(root, `checkout-${checkouts++}`);
	git(root, "clone", "-q", origin, directory);
	git(directory, "remote", "add", "upstream", upstream);
	git(directory, "fetch", "-q", "upstream", "main");
	return directory;
}

function commitToMain(files) {
	const directory = checkout();
	commit(directory, files);
	git(directory, "push", "-q", "origin", "main");
}

function fakeGh(pullRequests = []) {
	const calls = [];
	const gh = (args) => {
		if (args[1] === "list") return JSON.stringify(pullRequests);
		calls.push(args);
		return "";
	};
	return { gh, calls };
}

// The script must commit as the bot, so drop the identity the test commits use.
function asAutomation(run) {
	const saved = { ...process.env };
	for (const name of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"]) {
		delete process.env[name];
	}
	try {
		return run();
	} finally {
		process.env = saved;
	}
}

function sync({ pullRequests, hasWorkflowToken = true, validation = "success", edit } = {}) {
	const cwd = checkout();
	const { gh, calls } = fakeGh(pullRequests);
	const state = asAutomation(() => prepare({ cwd, gh, hasWorkflowToken }));
	if (!state.proceed) return { cwd, state, calls };
	edit?.(cwd);
	const bodyFile = join(root, "body.md");
	asAutomation(() => publish({ cwd, gh, state, validation, bodyFile }));
	return { cwd, state, calls, body: readFileSync(bodyFile, "utf8") };
}

const branchHead = () => git(origin, "rev-parse", SYNC_BRANCH);
const branchFile = (path) => git(origin, "show", `${SYNC_BRANCH}:${path}`);
const openPr = (overrides = {}) => ({
	number: 7,
	state: "OPEN",
	isDraft: false,
	headRefOid: branchHead(),
	isCrossRepository: false,
	...overrides,
});

test("does nothing when main already contains upstream", () => {
	const { state, calls } = sync();
	assert.equal(state.proceed, false);
	assert.deepEqual(calls, []);
});

test("opens a ready pull request for a clean merge, without the gate files", () => {
	const upstreamSha = commit(upstream, { "new.txt": "upstream\n", ".github/workflows/pr-gate.yml": "changed\n" });
	commitToMain({ ".github/workflows/pr-gate.yml": null });
	const { calls, body } = sync();

	assert.equal(calls.length, 1);
	assert.deepEqual(calls[0].slice(0, 6), ["pr", "create", "--base", "main", "--head", SYNC_BRANCH]);
	assert.ok(!calls[0].includes("--draft"));
	assert.equal(branchFile("new.txt"), "upstream");
	assert.equal(git(origin, "ls-tree", "-r", "--name-only", SYNC_BRANCH, ".github/workflows/pr-gate.yml"), "");
	assert.equal(git(origin, "rev-parse", `${SYNC_BRANCH}^2`), upstreamSha);
	assert.equal(git(origin, "log", "-1", "--format=%ce", SYNC_BRANCH), BOT_EMAIL);
	assert.match(body, /merge commit\. Do not squash/);
});

test("commits conflict markers and opens a draft listing the files", () => {
	commit(upstream, { "app.txt": "upstream\n", "gone.txt": null });
	commitToMain({ "app.txt": "october\n", "gone.txt": "october\n" });
	const { state, calls, body } = sync({ validation: "skipped" });

	assert.deepEqual(
		state.conflicts.map((conflict) => conflict.path),
		["app.txt", "gone.txt"],
	);
	assert.ok(calls[0].includes("--draft"));
	assert.match(branchFile("app.txt"), /^<<<<<<< [\s\S]*october[\s\S]*upstream[\s\S]*>>>>>>> /);
	assert.equal(branchFile("gone.txt"), "october");
	assert.match(body, /## Conflicts \(2 files\)/);
	assert.match(body, /`gone\.txt`: deleted upstream/);
	assert.match(body, /Not run because of the conflicts/);
});

test("opens a draft when validation fails", () => {
	commit(upstream, { "new.txt": "upstream\n" });
	const { calls, body } = sync({ validation: "failure" });

	assert.ok(calls[0].includes("--draft"));
	assert.equal(branchFile("app.txt"), "base");
	assert.match(body, /\*\*Failed\*\*/);
});

test("keeps October's workflows without the sync token and lists the upstream changes", () => {
	commit(upstream, { ".github/workflows/ci.yml": "upstream\n", ".github/workflows/added.yml": "upstream\n" });
	commitToMain({ ".github/workflows/ci.yml": "october\n" });
	const { state, body } = sync({ hasWorkflowToken: false });

	assert.deepEqual(state.conflicts, []);
	assert.equal(git(origin, "diff", "--name-only", "main", SYNC_BRANCH, "--", ".github"), "");
	assert.match(body, /- A `\.github\/workflows\/added\.yml`/);
	assert.match(body, /- M `\.github\/workflows\/ci\.yml`/);
	assert.match(body, /CI does not start by itself/);
});

test("carries upstream workflow changes with the sync token", () => {
	commit(upstream, { ".github/workflows/added.yml": "upstream\n" });
	const { body } = sync();

	assert.equal(branchFile(".github/workflows/added.yml"), "upstream");
	assert.doesNotMatch(body, /not included/);
});

test("rebuilds the open pull request once the sync token can carry the workflow changes left out", () => {
	commit(upstream, { ".github/workflows/added.yml": "upstream\n" });
	sync({ hasWorkflowToken: false });

	const withoutToken = sync({ pullRequests: [openPr()], hasWorkflowToken: false });
	assert.equal(withoutToken.state.proceed, false);

	const { calls, body } = sync({ pullRequests: [openPr()] });
	assert.deepEqual(calls[0].slice(0, 3), ["api", "--method", "PATCH"]);
	assert.equal(branchFile(".github/workflows/added.yml"), "upstream");
	assert.doesNotMatch(body, /not included/);
	assert.equal(sync({ pullRequests: [openPr()] }).state.proceed, false);
});

test("rebuilds the open pull request for a newer upstream revision", () => {
	commit(upstream, { "new.txt": "one\n" });
	sync();
	const upstreamSha = commit(upstream, { "new.txt": "two\n" });
	const { calls } = sync({ pullRequests: [openPr()], validation: "failure" });

	assert.equal(branchFile("new.txt"), "two");
	assert.equal(calls.length, 2);
	assert.deepEqual(calls[0].slice(0, 4), ["api", "--method", "PATCH", "repos/{owner}/{repo}/pulls/7"]);
	assert.ok(calls[0].includes(`body=@${join(root, "body.md")}`));
	assert.ok(calls[0].includes(`title=fix(coding-agent): sync upstream Pi ${upstreamSha.slice(0, 12)}`));
	assert.deepEqual(calls[1], ["pr", "ready", "7", "--undo"]);
});

test("leaves an up-to-date pull request alone", () => {
	commit(upstream, { "new.txt": "one\n" });
	sync();
	const head = branchHead();
	const { state, calls } = sync({ pullRequests: [openPr()] });

	assert.equal(state.proceed, false);
	assert.deepEqual(calls, []);
	assert.equal(branchHead(), head);
});

test("opens a pull request for a branch that has none", () => {
	commit(upstream, { "new.txt": "one\n" });
	sync();
	const { calls } = sync();

	assert.deepEqual(calls[0].slice(0, 2), ["pr", "create"]);
});

test("never overwrites commits pushed by someone else", () => {
	commit(upstream, { "new.txt": "one\n" });
	sync();
	const reviewer = checkout();
	git(reviewer, "checkout", "-q", SYNC_BRANCH);
	const head = commit(reviewer, { "app.txt": "resolved\n" });
	git(reviewer, "push", "-q", "origin", SYNC_BRANCH);
	commit(upstream, { "new.txt": "two\n" });

	for (const pullRequests of [[openPr()], []]) {
		const { state, calls } = sync({ pullRequests });
		assert.equal(state.proceed, false);
		assert.match(state.reason, /did not make/);
		assert.deepEqual(calls, []);
		assert.equal(branchHead(), head);
	}

	// Once that pull request is closed or squash-merged, its branch can be reused.
	const { calls } = sync({ pullRequests: [openPr({ state: "MERGED" })] });
	assert.deepEqual(calls[0].slice(0, 2), ["pr", "create"]);
	assert.equal(branchFile("new.txt"), "two");
});

test("fails the push when the branch moves during validation", () => {
	commit(upstream, { "new.txt": "one\n" });
	const move = () => {
		const other = checkout();
		git(other, "push", "-q", "origin", `HEAD:${SYNC_BRANCH}`);
	};

	assert.throws(() => sync({ edit: move }), /stale info|rejected/);
	assert.ok(!existsSync(join(root, "body.md")));
});

test("truncates long file lists", () => {
	const conflicts = Array.from({ length: 250 }, (_, index) => ({ path: `file-${index}`, kind: "added upstream" }));
	const body = buildPrBody({
		upstreamSha: "a".repeat(40),
		commits: 1,
		conflicts,
		skippedWorkflows: [],
		hasWorkflowToken: true,
		validation: "skipped",
	});

	assert.match(body, /- and 50 more/);
	assert.doesNotMatch(body, /file-200/);
});
