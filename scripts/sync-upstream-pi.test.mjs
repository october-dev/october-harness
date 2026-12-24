import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { BOT_EMAIL, buildPrBody, prepare, publish, SYNC_BRANCH } from "./sync-upstream-pi.mjs";

let root;
let origin;
let upstream;
let checkouts;
let github;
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
	github = fakeGithub();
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

/**
 * One pull request that changes as `gh` writes to it, listed after the `closed` records. `failing` names the
 * writes to reject.
 */
function fakeGithub() {
	const state = { pr: undefined, closed: [], calls: [], failing: new Set(), after: {} };
	state.gh = (args) => {
		if (args[0] === "api" && !args.includes("--method")) {
			assert.equal(args[1], `repos/{owner}/{repo}/pulls?base=main&head={owner}:${SYNC_BRANCH}&state=all`);
			assert.ok(args.includes("--paginate"));
			// One JSON record per line, as the script's `--jq` filter prints them.
			return [...state.closed, state.pr]
				.filter(Boolean)
				.map((pr) => JSON.stringify(pr))
				.join("\n");
		}
		const write = args[0] === "api" ? "patch" : args.includes("--undo") ? "draft" : args[1];
		state.calls.push(write);
		if (state.failing.has(write)) throw new Error(`${write} rejected`);
		const bodyFile = () => readFileSync(join(root, "body.md"), "utf8");
		if (write === "create") {
			state.pr = {
				number: 7,
				state: "OPEN",
				isDraft: args.includes("--draft"),
				headRefOid: branchHead(),
				title: args[args.indexOf("--title") + 1],
				body: bodyFile(),
			};
		} else if (write === "patch") {
			assert.equal(args[3], "repos/{owner}/{repo}/pulls/7");
			assert.ok(args.includes(`body=@${join(root, "body.md")}`));
			state.pr.title = args.find((arg) => arg.startsWith("title=")).slice("title=".length);
			state.pr.body = bodyFile();
		} else {
			state.pr.isDraft = write === "draft";
		}
		state.after[write]?.();
		return "";
	};
	return state;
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

function sync({ hasWorkflowToken = true, validation = "success", edit } = {}) {
	const cwd = checkout();
	github.calls = [];
	const state = asAutomation(() => prepare({ cwd, gh: github.gh, hasWorkflowToken }));
	const { calls } = github;
	if (!state.proceed) return { cwd, state, calls };
	edit?.(cwd);
	const bodyFile = join(root, "body.md");
	asAutomation(() => publish({ cwd, gh: github.gh, state, validation, bodyFile }));
	return { cwd, state, calls, body: readFileSync(bodyFile, "utf8") };
}

const branchHead = () => git(origin, "rev-parse", SYNC_BRANCH);
const branchFile = (path) => git(origin, "show", `${SYNC_BRANCH}:${path}`);
const marker = (draft) => `<!-- pi-sync-state: commit=${branchHead()} draft=${draft} -->`;

/** Prepare a commit on origin that the returned function makes the sync branch head. */
function maintainerPush() {
	const reviewer = checkout();
	commit(reviewer, { "app.txt": "resolved\n" });
	git(reviewer, "push", "-q", "origin", "HEAD:refs/heads/maintainer");
	return () => git(origin, "update-ref", `refs/heads/${SYNC_BRANCH}`, "refs/heads/maintainer");
}

test("does nothing when main already contains upstream", () => {
	const { state, calls } = sync();
	assert.equal(state.proceed, false);
	assert.deepEqual(calls, []);
});

test("opens a ready pull request for a clean merge, without the gate files", () => {
	const upstreamSha = commit(upstream, { "new.txt": "upstream\n", ".github/workflows/pr-gate.yml": "changed\n" });
	commitToMain({ ".github/workflows/pr-gate.yml": null });
	const { calls, body } = sync();

	assert.deepEqual(calls, ["create"]);
	assert.equal(github.pr.isDraft, false);
	assert.ok(body.includes(marker(false)));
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
	assert.deepEqual(calls, ["create"]);
	assert.equal(github.pr.isDraft, true);
	assert.match(branchFile("app.txt"), /^<<<<<<< [\s\S]*october[\s\S]*upstream[\s\S]*>>>>>>> /);
	assert.equal(branchFile("gone.txt"), "october");
	assert.match(body, /## Conflicts \(2 files\)/);
	assert.match(body, /`gone\.txt`: deleted upstream/);
	assert.match(body, /Not run because of the conflicts/);
});

test("opens a draft when validation fails", () => {
	commit(upstream, { "new.txt": "upstream\n" });
	const { body } = sync({ validation: "failure" });

	assert.equal(github.pr.isDraft, true);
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
	assert.match(body, /Approve workflows to run/);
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
	assert.equal(sync({ hasWorkflowToken: false }).state.proceed, false);

	const { calls, body } = sync();
	assert.deepEqual(calls, ["patch"]);
	assert.equal(branchFile(".github/workflows/added.yml"), "upstream");
	assert.doesNotMatch(body, /not included/);
	assert.equal(sync().state.proceed, false);
});

test("rebuilds the open pull request for a newer upstream revision", () => {
	commit(upstream, { "new.txt": "one\n" });
	sync();
	const ready = branchHead();
	// A full page of earlier pull requests must not hide the open one.
	github.closed = Array.from({ length: 30 }, () => ({ state: "CLOSED", headRefOid: "0".repeat(40) }));
	const upstreamSha = commit(upstream, { "new.txt": "two\n" });
	let headAtConversion;
	github.after.draft = () => {
		headAtConversion = branchHead();
	};

	assert.deepEqual(sync({ validation: "failure" }).calls, ["draft", "patch"]);
	assert.equal(headAtConversion, ready);
	assert.equal(branchFile("new.txt"), "two");
	assert.equal(github.pr.title, `fix(coding-agent): sync upstream Pi ${upstreamSha.slice(0, 12)}`);
	assert.ok(github.pr.body.includes(marker(true)));

	commit(upstream, { "new.txt": "three\n" });
	assert.deepEqual(sync().calls, ["patch", "ready"]);
	assert.equal(github.pr.isDraft, false);
});

test("leaves an up-to-date pull request alone", () => {
	commit(upstream, { "new.txt": "one\n" });
	for (const validation of ["success", "failure"]) {
		sync({ validation });
		const head = branchHead();
		const { state, calls } = sync();

		assert.equal(state.proceed, false);
		assert.deepEqual(calls, []);
		assert.equal(branchHead(), head);
		commit(upstream, { "new.txt": `${validation}\n` });
	}
});

test("does not push when the pull request cannot be converted to draft", () => {
	commit(upstream, { "new.txt": "one\n" });
	sync();
	const head = branchHead();
	const { body } = github.pr;
	commit(upstream, { "new.txt": "two\n" });
	github.failing.add("draft");

	assert.throws(() => sync({ validation: "failure" }), /draft rejected/);
	assert.equal(branchHead(), head);
	assert.equal(github.pr.body, body);
});

test("repairs a report or promotion that failed, with unchanged inputs", () => {
	commit(upstream, { "new.txt": "one\n" });
	sync({ validation: "failure" });
	commit(upstream, { "new.txt": "two\n" });

	for (const failing of ["patch", "ready"]) {
		github.failing = new Set([failing]);
		assert.throws(() => sync(), new RegExp(`${failing} rejected`));
		assert.equal(github.pr.isDraft, true);

		github.failing.clear();
		assert.equal(sync().state.proceed, true);
		assert.equal(github.pr.isDraft, false);
		assert.ok(github.pr.body.includes(marker(false)));
		assert.equal(sync().state.proceed, false);

		github.pr.isDraft = true;
		commit(upstream, { "new.txt": `${failing}\n` });
	}
});

test("opens a pull request for a branch that has none", () => {
	commit(upstream, { "new.txt": "one\n" });
	github.failing.add("create");
	assert.throws(() => sync(), /create rejected/);
	github.failing.clear();

	assert.deepEqual(sync().calls, ["create"]);
});

test("never overwrites commits pushed by someone else", () => {
	commit(upstream, { "new.txt": "one\n" });
	sync();
	maintainerPush()();
	const head = branchHead();
	commit(upstream, { "new.txt": "two\n" });

	const { pr } = github;
	for (const current of [pr, undefined]) {
		github.pr = current;
		const { state, calls } = sync();
		assert.equal(state.proceed, false);
		assert.match(state.reason, /did not make/);
		assert.deepEqual(calls, []);
		assert.equal(branchHead(), head);
	}

	// Once that pull request is closed or squash-merged, its branch can be reused.
	github.pr = { ...pr, state: "MERGED", headRefOid: head };
	assert.deepEqual(sync().calls, ["create"]);
	assert.equal(branchFile("new.txt"), "two");
});

test("stops when a maintainer pushes right after the automation", () => {
	commit(upstream, { "new.txt": "one\n" });
	sync({ validation: "failure" });
	const { body } = github.pr;
	commit(upstream, { "new.txt": "two\n" });
	const push = maintainerPush();
	const hook = join(origin, "hooks", "post-receive");
	writeFileSync(hook, `#!/bin/sh\ngit update-ref refs/heads/${SYNC_BRANCH} refs/heads/maintainer\n`, { mode: 0o755 });

	assert.throws(() => sync(), /moved from/);
	assert.deepEqual(github.calls, []);
	assert.equal(github.pr.body, body);

	// The same after the report: no promotion.
	rmSync(hook);
	git(origin, "update-ref", "-d", `refs/heads/${SYNC_BRANCH}`);
	github.after.patch = push;
	assert.throws(() => sync(), /moved from/);
	assert.deepEqual(github.calls, ["patch"]);
	assert.equal(github.pr.isDraft, true);
});

test("fails the push when the branch moves during validation", () => {
	commit(upstream, { "new.txt": "one\n" });
	sync();
	const { body } = github.pr;
	commit(upstream, { "new.txt": "two\n" });
	const move = () => {
		const other = checkout();
		git(other, "push", "-q", "-f", "origin", `HEAD:${SYNC_BRANCH}`);
	};

	assert.throws(() => sync({ edit: move }), /stale info|rejected/);
	assert.deepEqual(github.calls, []);
	assert.equal(github.pr.body, body);
});

function report(conflicts, skippedWorkflows) {
	const logged = [];
	const body = buildPrBody(
		{
			upstreamSha: "a".repeat(40),
			commits: 1,
			conflicts,
			skippedWorkflows,
			hasWorkflowToken: false,
			validation: "skipped",
			commit: "b".repeat(40),
			draft: true,
		},
		(line) => logged.push(line),
	);
	return { body, logged };
}

test("lists every file when the report fits", () => {
	const conflicts = Array.from({ length: 250 }, (_, index) => ({ path: `file-${index}`, kind: "added upstream" }));
	const { body, logged } = report(conflicts, []);

	assert.equal(body.match(/^- `file-/gm).length, 250);
	assert.doesNotMatch(body, / more;/);
	assert.deepEqual(logged, []);
});

test("lists every file up to GitHub's limit", () => {
	const long = "x".repeat(200);
	const conflicts = Array.from({ length: 277 }, (_, index) => ({
		path: `${long}-${index}`,
		kind: "modified on both sides",
	}));
	const { body, logged } = report(conflicts, []);

	assert.equal(body.match(/^- `x/gm).length, 277);
	assert.ok(body.length > 65_000 && body.length <= 65_536);
	assert.deepEqual(logged, []);
});

test("shortens an oversized report and logs both lists in full", () => {
	const long = "x".repeat(200);
	const conflicts = Array.from({ length: 300 }, (_, index) => ({ path: `${long}-${index}`, kind: "added upstream" }));
	const skipped = Array.from({ length: 200 }, (_, index) => ({ status: "M", path: `${long}\n::w-${index}` }));
	const { body, logged } = report(conflicts, skipped);

	assert.ok(body.length <= 65_536 && body.length > 64_000);
	assert.equal(body.match(/- and \d+ more; the workflow run log/g).length, 2);
	assert.match(body, /pi-sync-state: commit=b{40} draft=true -->\n$/);
	for (const [index, { path }] of conflicts.entries()) {
		assert.equal(logged[index + 2], `- ${JSON.stringify(path)}: added upstream`);
	}
	assert.deepEqual(
		logged.slice(303, -1),
		skipped.map(({ path }) => `- M ${JSON.stringify(path)}`),
	);
	assert.match(logged[0], /^::stop-commands::/);
	assert.equal(logged.at(-1), `::${logged[0].slice("::stop-commands::".length)}::`);
});
