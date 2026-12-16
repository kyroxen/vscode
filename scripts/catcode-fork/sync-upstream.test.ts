/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

const syncScript = fileURLToPath(new URL('./sync-upstream.ts', import.meta.url));

function fixture(t: TestContext, conflict = false) {
	const root = mkdtempSync(path.join(tmpdir(), 'fork-upstream-sync-test-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const upstream = path.join(root, 'upstream');
	const fork = path.join(root, 'fork');
	const bin = path.join(root, 'bin');
	// Isolate fixture commits from the caller's signing, identity, and hook settings.
	const env = {
		...process.env,
		GIT_CONFIG_COUNT: '0',
		GIT_CONFIG_PARAMETERS: '',
		GIT_CONFIG_NOSYSTEM: '1',
		GIT_CONFIG_GLOBAL: path.join(root, 'empty-gitconfig'),
		GIT_AUTHOR_NAME: 'Sync Test',
		GIT_AUTHOR_EMAIL: 'sync-test@example.com',
		GIT_COMMITTER_NAME: 'Sync Test',
		GIT_COMMITTER_EMAIL: 'sync-test@example.com',
		PATH: `${bin}${path.delimiter}${process.env.PATH}`
	};
	const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd();
	mkdirSync(upstream);
	mkdirSync(bin);
	writeFileSync(path.join(bin, 'corepack'), `#!/bin/sh
echo "Fixture tool: $*"
if [ -n "$SYNC_TEST_FAIL" ] && [ "$*" = "pnpm run $SYNC_TEST_FAIL" ]; then
	echo "Fixture verification failed" >&2
	exit 7
fi
`, { mode: 0o755 });
	git(upstream, 'init', '-b', 'main');
	writeFileSync(path.join(upstream, '.nvmrc'), process.versions.node);
	writeFileSync(path.join(upstream, 'shared.txt'), 'base\n');
	mkdirSync(path.join(upstream, 'scripts/catcode-fork'), { recursive: true });
	for (const file of ['setup.test.ts', 'copilotPackaging.test.ts']) {
		writeFileSync(path.join(upstream, 'scripts/catcode-fork', file), '// Verification fixture.\n');
	}
	writeFileSync(path.join(upstream, 'scripts/catcode-fork/update-installed-macos.ts'), `if (process.env.SYNC_TEST_FAIL === 'macos-update') process.exit(8);\n`);
	git(upstream, 'add', '.');
	git(upstream, 'commit', '-m', 'Base revision');
	git(root, 'clone', upstream, fork);
	writeFileSync(path.join(fork, conflict ? 'shared.txt' : 'fork.txt'), 'fork\n');
	git(fork, 'add', '.');
	git(fork, 'commit', '-m', 'Fork change');
	writeFileSync(path.join(upstream, 'shared.txt'), 'upstream\n');
	git(upstream, 'commit', '-am', 'Upstream change');
	const run = (args: string[] = [], fail = '') => {
		const result = spawnSync(process.execPath, [syncScript, ...args], { cwd: fork, env: { ...env, SYNC_TEST_FAIL: fail }, encoding: 'utf8' });
		return { status: result.status, output: result.stdout + result.stderr };
	};
	return { fork, git, run };
}

test('check reports divergence and a successful sync records a verified local merge', t => {
	const { fork, git, run } = fixture(t);
	const start = git(fork, 'rev-parse', 'HEAD');
	writeFileSync(path.join(fork, '.local-config'), 'local\n');
	const checked = run(['--check']);
	assert.equal(checked.status, 0, checked.output);
	assert.match(checked.output, /1 commits ahead, 1 commits behind/);
	assert.equal(git(fork, 'rev-parse', 'HEAD'), start);

	const merged = run();
	assert.equal(merged.status, 0, merged.output);
	assert.match(merged.output, /Passed browser-tests/);
	assert.match(merged.output, /Verified merge commit:/);
	assert.equal(git(fork, 'rev-parse', 'HEAD^1'), start);
	assert.equal(git(fork, 'rev-parse', 'HEAD^2'), git(fork, 'rev-parse', 'origin/main'));
	assert.equal(readFileSync(path.join(fork, '.local-config'), 'utf8'), 'local\n');
	assert.equal(checked.output.includes('macos-update'), false);
	if (process.platform === 'darwin' && process.arch === 'arm64') {
		assert.match(merged.output, /Passed macos-update/);
	}
	assert.match(run().output, /already contains origin\/main/);
});

test('a failed check logs the command output and leaves the merge pending', t => {
	const { fork, git, run } = fixture(t);
	const start = git(fork, 'rev-parse', 'HEAD');
	const failed = run([], 'typecheck-client');
	assert.equal(failed.status, 1, failed.output);
	assert.match(failed.output, /client-types failed \(exit 7\)/);
	assert.match(failed.output, /--continue/);
	assert.equal(failed.output.includes('macos-update'), false);
	assert.equal(git(fork, 'rev-parse', 'HEAD'), start);
	assert.equal(git(fork, 'rev-parse', 'MERGE_HEAD'), git(fork, 'rev-parse', 'origin/main'));
	const logs = path.join(fork, '.git/upstream-sync');
	const directory = readdirSync(logs, { withFileTypes: true }).find(entry => entry.isDirectory())!.name;
	assert.match(readFileSync(path.join(logs, directory, 'client-types.log'), 'utf8'), /Fixture verification failed/);

	const resumed = run(['--continue']);
	assert.equal(resumed.status, 0, resumed.output);
	assert.equal(existsSync(path.join(fork, '.git/MERGE_HEAD')), false);
});

test('a failed Mac update preserves the verified source merge and can be retried', { skip: process.platform !== 'darwin' || process.arch !== 'arm64' }, t => {
	const { fork, git, run } = fixture(t);
	const failed = run([], 'macos-update');
	assert.equal(failed.status, 1, failed.output);
	assert.match(failed.output, /Verified merge commit:/);
	assert.match(failed.output, /Source sync is complete/);
	assert.match(failed.output, /macos-update failed \(exit 8\)/);
	assert.equal(git(fork, 'rev-parse', 'HEAD^2'), git(fork, 'rev-parse', 'origin/main'));
	assert.equal(existsSync(path.join(fork, '.git/MERGE_HEAD')), false);
	const retry = run();
	assert.equal(retry.status, 0, retry.output);
	assert.match(retry.output, /Passed macos-update/);
});

test('conflicts identify affected files and can be staged and verified', t => {
	const { fork, git, run } = fixture(t, true);
	const failed = run();
	assert.equal(failed.status, 1, failed.output);
	assert.match(failed.output, /Conflicted files:\nshared\.txt/);
	const unresolved = run(['--continue']);
	assert.equal(unresolved.status, 1, unresolved.output);
	assert.match(unresolved.output, /Unresolved conflicts/);
	writeFileSync(path.join(fork, 'shared.txt'), 'merged\n');
	git(fork, 'add', 'shared.txt');
	const resumed = run(['--continue']);
	assert.equal(resumed.status, 0, resumed.output);
	assert.equal(git(fork, 'show', 'HEAD:shared.txt'), 'merged');
});

test('tracked edits are protected before fetching or starting a merge', t => {
	const { fork, git, run } = fixture(t);
	writeFileSync(path.join(fork, 'fork.txt'), 'work in progress\n');
	const before = git(fork, 'rev-parse', 'origin/main');
	const stopped = run();
	assert.equal(stopped.status, 1, stopped.output);
	assert.match(stopped.output, /Commit or stash tracked changes/);
	assert.equal(git(fork, 'rev-parse', 'origin/main'), before);
	assert.equal(readFileSync(path.join(fork, 'fork.txt'), 'utf8'), 'work in progress\n');
});
