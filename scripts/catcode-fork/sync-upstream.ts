/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const usage = `Usage: node scripts/catcode-fork/sync-upstream.ts [--check | --continue]

Merge origin/main into the current branch, verify it, and commit locally.
  --check     Fetch and report upstream status without merging.
  --continue  Verify and commit a pending sync after fixing the reported failure.
`;

const args = process.argv.slice(2);
const mode = args[0];
if (args.length > 1 || (mode && !['--check', '--continue', '--help'].includes(mode))) {
	console.error(usage);
	process.exit(2);
}
if (mode === '--help') {
	console.log(usage.trimEnd());
	process.exit(0);
}

function git(...args: string[]): string {
	return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd();
}

process.chdir(git('rev-parse', '--show-toplevel'));
const upstream = 'refs/remotes/origin/main';
const gitPath = (file: string) => path.resolve(git('rev-parse', '--git-path', file));
const logs = gitPath('upstream-sync');
mkdirSync(logs, { recursive: true });
const runDirectory = mkdtempSync(path.join(logs, `${new Date().toISOString().replace(/[:.]/g, '-')}-`));
const reportPath = path.join(runDirectory, 'report.txt');
const pendingPath = path.join(logs, 'pending');
const lockPath = path.join(logs, 'lock');
const mergeHeadPath = gitPath('MERGE_HEAD');

function report(message: string): void {
	console.log(message);
	appendFileSync(reportPath, `${message}\n`);
}

function step(name: string, command: string, ...args: string[]): void {
	const logPath = path.join(runDirectory, `${name}.log`);
	const fd = openSync(logPath, 'w+');
	const start = Date.now();
	report(`Running ${name} (see ${path.basename(logPath)})`);
	try {
		writeFileSync(fd, `${[command, ...args].join(' ')}\n\n`);
		const result = spawnSync(command, args, { stdio: ['ignore', fd, fd] });
		if (result.status !== 0) {
			const size = fstatSync(fd).size;
			const tail = Buffer.alloc(Math.min(size, 8192));
			readSync(fd, tail, 0, tail.length, size - tail.length);
			console.error(tail.toString().trimEnd());
			throw new Error(`${name} failed (${result.error?.message ?? result.signal ?? `exit ${result.status}`}). See ${logPath}`);
		}
		report(`Passed ${name} in ${((Date.now() - start) / 1000).toFixed(1)}s`);
	} finally {
		closeSync(fd);
	}
}

function pendingMerge(): string {
	return existsSync(mergeHeadPath) ? readFileSync(mergeHeadPath, 'utf8').trim() : '';
}

function stagedTree(): string {
	const conflicts = git('-c', 'core.quotePath=false', 'diff', '--name-only', '--diff-filter=U');
	if (conflicts) {
		throw new Error(`Unresolved conflicts:\n${conflicts}\nResolve and stage these files before continuing.`);
	}
	if (git('diff', '--name-only')) {
		throw new Error('Stage your conflict resolutions and review any other tracked edits before continuing.');
	}
	return git('write-tree');
}

function verify(): void {
	const requiredNode = readFileSync('.nvmrc', 'utf8').trim().replace(/^v/, '');
	if (process.versions.node !== requiredNode) {
		throw new Error(`This revision requires Node ${requiredNode}; the running version is ${process.versions.node}. Switch with nvm install and nvm use, then continue.`);
	}
	step('install', 'corepack', 'pnpm', 'install', '--frozen-lockfile');
	step('client-types', 'corepack', 'pnpm', 'run', 'typecheck-client');
	step('git-extension-types', 'corepack', 'pnpm', 'exec', 'tsc', '-p', 'extensions/git/tsconfig.json', '--noEmit');
	step('client-build', 'corepack', 'pnpm', 'run', 'build-fast', '--client-only');
	step('fork-tests', process.execPath, '--test', 'scripts/catcode-fork/setup.test.ts', 'scripts/catcode-fork/copilotPackaging.test.ts');
	step('install-chromium', 'corepack', 'pnpm', 'exec', 'playwright', 'install', 'chromium');
	step('browser-tests', 'corepack', 'pnpm', 'run', 'test-browser-no-install', '--runList', 'scripts/catcode-fork/browser-tests.txt', '--browser', 'chromium');
	step('layers', 'corepack', 'pnpm', 'run', 'valid-layers-check');
}

function sync(): void {
	const startingHead = git('rev-parse', 'HEAD');
	const branch = git('branch', '--show-current');
	report(`Branch: ${branch || '(detached HEAD)'}`);
	report(`Starting commit: ${startingHead}`);
	let target: string;
	if (mode === '--continue') {
		target = pendingMerge();
		if (!target || !existsSync(pendingPath) || readFileSync(pendingPath, 'utf8').trim() !== target) {
			throw new Error('There is no pending merge from this sync command.');
		}
		report(`Continuing upstream merge: ${target}`);
	} else {
		if (mode !== '--check') {
			if (!branch) {
				throw new Error('Switch to a local branch before syncing.');
			}
			if (['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-apply', 'rebase-merge', 'sequencer'].some(file => existsSync(gitPath(file)))) {
				throw new Error('Finish the existing Git operation before starting another sync.');
			}
			if (git('status', '--porcelain', '--untracked-files=no')) {
				throw new Error('Commit or stash tracked changes before syncing.');
			}
		}
		step('fetch', 'git', 'fetch', '--no-tags', 'origin', `refs/heads/main:${upstream}`);
		target = git('rev-parse', upstream);
		const [ahead, behind] = git('rev-list', '--left-right', '--count', `${startingHead}...${target}`).split(/\s+/);
		report(`Upstream origin/main: ${target}`);
		report(`Local branch: ${ahead} commits ahead, ${behind} commits behind.`);
		if (behind === '0') {
			report('This branch already contains origin/main.');
			return;
		}
		if (mode === '--check') {
			return;
		}
		writeFileSync(pendingPath, `${target}\n`);
		step('merge', 'git', 'merge', '--no-ff', '--no-commit', '--no-autostash', '--no-rerere-autoupdate', '-m', 'Merge upstream origin/main', target);
	}
	const verifiedTree = stagedTree();
	verify();
	if (git('rev-parse', 'HEAD') !== startingHead || pendingMerge() !== target || stagedTree() !== verifiedTree) {
		throw new Error('The pending merge changed during verification. Review the changes before continuing.');
	}
	step('commit', 'git', 'commit', '--no-edit');
	unlinkSync(pendingPath);
	report(`Verified merge commit: ${git('rev-parse', 'HEAD')}`);
	report('Review the merge locally before pushing it to the fork.');
}

report(`Sync report: ${reportPath}`);
let ownsLock = false;
try {
	if (mode !== '--check') {
		try {
			writeFileSync(lockPath, `${process.pid}\n`, { flag: 'wx' });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
				throw new Error(`A sync is already locked. If the process recorded in ${lockPath} has exited, remove that lock file and retry.`);
			}
			throw error;
		}
		ownsLock = true;
		process.on('exit', () => unlinkSync(lockPath));
		process.on('SIGINT', () => process.exit(130));
		process.on('SIGTERM', () => process.exit(143));
	}
	sync();
} catch (error) {
	const detail = error as Error & { stderr?: string };
	report(`Failed: ${detail.message}`);
	if (detail.stderr?.trim()) {
		report(detail.stderr.trim());
	}
	const target = pendingMerge();
	if (ownsLock && target && existsSync(pendingPath) && readFileSync(pendingPath, 'utf8').trim() === target) {
		const conflicts = git('-c', 'core.quotePath=false', 'diff', '--name-only', '--diff-filter=U');
		if (conflicts) {
			report(`Conflicted files:\n${conflicts}`);
		}
		report('After fixing the failure and staging any resolutions, run node scripts/catcode-fork/sync-upstream.ts --continue.');
		report('Use git merge --abort to abandon the pending merge.');
	}
	process.exitCode = 1;
}
