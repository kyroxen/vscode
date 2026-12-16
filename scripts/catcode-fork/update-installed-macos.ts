/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { createRunLog } from './runLog.ts';

const usage = `Usage: node scripts/catcode-fork/update-installed-macos.ts [--check | --if-needed]

Build and replace the installed Apple Silicon fork, retaining the previous bundle.
  --check      Verify the installed bundle and compare its revision with the checkout.
  --if-needed  Skip the build when the installed revision already matches HEAD.
`;

const [mode, ...rest] = process.argv.slice(2);
if (rest.length || (mode && !['--check', '--if-needed', '--help'].includes(mode))) {
	console.error(usage);
	process.exit(2);
}
if (mode === '--help') {
	console.log(usage.trimEnd());
	process.exit(0);
}
if (process.platform !== 'darwin' || process.arch !== 'arm64') {
	console.error('The installed app updater requires Apple Silicon macOS and an arm64 Node runtime.');
	process.exit(1);
}

function output(command: string, ...args: string[]): string {
	return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 20_000 }).trimEnd();
}

process.chdir(output('git', 'rev-parse', '--show-toplevel'));
const { report, step } = createRunLog(path.resolve(output('git', 'rev-parse', '--git-path', 'macos-update')), 'macOS update');
const product = JSON.parse(readFileSync('product.json', 'utf8'));
const installDirectory = '/Applications';
const bundleName = `${product.nameLong}.app`;
const installed = path.join(installDirectory, bundleName);
const built = path.resolve('..', 'VSCode-darwin-arm64', bundleName);
const register = '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';
const launchArguments = ['-u', 'GIT_CONFIG_COUNT', '-u', 'GIT_CONFIG_PARAMETERS', '-u', 'ELECTRON_RUN_AS_NODE', '/usr/bin/open', installed];

function plist(bundle: string, key: string): string {
	return output('/usr/bin/plutil', '-extract', key, 'raw', '-o', '-', path.join(bundle, 'Contents/Info.plist'));
}

function bundleProduct(bundle: string) {
	return JSON.parse(readFileSync(path.join(bundle, 'Contents/Resources/app/product.json'), 'utf8'));
}

function verifyBundle(bundle: string, label: string, revision: string): void {
	if (plist(bundle, 'CFBundleIdentifier') !== product.darwinBundleIdentifier) {
		throw new Error(`Unexpected bundle identifier in ${bundle}.`);
	}
	const executable = plist(bundle, 'CFBundleExecutable');
	const architectures = output('/usr/bin/lipo', '-archs', path.join(bundle, 'Contents/MacOS', executable));
	if (!architectures.split(/\s+/).includes('arm64')) {
		throw new Error(`The bundle executable does not contain arm64 code: ${bundle}`);
	}
	step(`${label}-signature`, '/usr/bin/codesign', '--verify', '--deep', '--strict', bundle);
	const version = output('/usr/bin/env', '-u', 'ELECTRON_RUN_AS_NODE', path.join(bundle, 'Contents/Resources/app/bin/code'), '--version');
	if (version.split(/\r?\n/)[1] !== revision) {
		throw new Error(`Expected ${revision} from the bundle CLI at ${bundle}, got ${version.replaceAll('\n', ' ')}.`);
	}
	report(`Verified ${label} revision ${revision} (${architectures})`);
}

function applicationState(action: 'running' | 'ready' | 'quit'): boolean {
	const script = `function run(args) {
		ObjC.import('AppKit');
		const apps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier(args[0]);
		let found = false;
		for (let index = 0; index < apps.count; index++) {
			const app = apps.objectAtIndex(index);
			if (ObjC.unwrap(app.bundleURL.path) === args[1]) {
				if (args[2] === 'quit') app.terminate;
				if (args[2] !== 'ready' || app.finishedLaunching) found = true;
			}
		}
		return found ? 'yes' : 'no';
	}`;
	return output('/usr/bin/osascript', '-l', 'JavaScript', '-e', script, product.darwinBundleIdentifier, installed, action) === 'yes';
}

async function waitForApplication(action: 'running' | 'ready', expected: boolean): Promise<boolean> {
	const deadline = Date.now() + 30_000;
	do {
		if (applicationState(action) === expected) {
			return true;
		}
		await setTimeout(500);
	} while (Date.now() < deadline);
	return false;
}

function unregister(bundle: string): void {
	// An unregistered copy can return an error. Registering the active path is checked.
	spawnSync(register, ['-u', bundle], { stdio: 'ignore' });
}

async function update(): Promise<void> {
	const revision = output('git', 'rev-parse', 'HEAD');
	if (!existsSync(installed) || !lstatSync(installed).isDirectory() || plist(installed, 'CFBundleIdentifier') !== product.darwinBundleIdentifier) {
		throw new Error(`Expected the existing fork at ${installed}. Follow the local installation guide for a first install or migration.`);
	}
	const current = bundleProduct(installed);
	for (const key of ['nameShort', 'dataFolderName', 'sharedDataFolderName']) {
		if (current[key] !== product[key]) {
			throw new Error(`The installed app uses a different ${key}. Follow the profile migration instructions before replacing it.`);
		}
	}
	const installedStat = statSync(installed);
	report(`Installed revision ${current.commit}`);
	report(`Checkout revision ${revision}`);
	if (mode === '--check' || (mode === '--if-needed' && current.commit === revision)) {
		verifyBundle(installed, 'installed', current.commit);
		if (current.commit !== revision) {
			throw new Error('The installed revision differs from the checkout. Run the updater without --check to rebuild.');
		}
		report('The installed app matches the checkout revision.');
		return;
	}

	const requiredNode = readFileSync('.nvmrc', 'utf8').trim().replace(/^v/, '');
	if (process.versions.node !== requiredNode) {
		throw new Error(`This revision requires Node ${requiredNode}; the running version is ${process.versions.node}. Run nvm install and nvm use, then retry.`);
	}
	if (output('git', 'status', '--porcelain', '--untracked-files=no')) {
		report('Building with local tracked edits in the checkout.');
	}
	step('install-dependencies', 'corepack', 'pnpm', 'install', '--frozen-lockfile');
	step('build', 'corepack', 'pnpm', 'run', 'gulp', 'vscode-darwin-arm64');
	step('sign', '/usr/bin/codesign', '--force', '--deep', '--sign', '-', '--preserve-metadata=entitlements,flags,runtime', built);
	const icon = plist(built, 'CFBundleIconFile');
	if (!readFileSync(path.join(built, 'Contents/Resources', icon)).equals(readFileSync('resources/darwin/code.icns'))) {
		throw new Error('The built bundle icon differs from resources/darwin/code.icns.');
	}
	verifyBundle(built, 'built', revision);
	if (output('git', 'rev-parse', 'HEAD') !== revision) {
		throw new Error('The checkout revision changed during the build. Retry from the intended commit.');
	}

	const stage = mkdtempSync(path.join(installDirectory, '.catcode-fork-update-'));
	const candidate = path.join(stage, bundleName);
	const backup = path.join(stage, 'previous.app.disabled');
	let preservedBackup = false;
	let quitOldApp = false;
	try {
		unregister(built);
		try {
			renameSync(built, candidate);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'EXDEV') {
				throw error;
			}
			step('stage-copy', '/usr/bin/ditto', built, candidate);
			step('staged-signature', '/usr/bin/codesign', '--verify', '--deep', '--strict', candidate);
			rmSync(built, { recursive: true });
		}
		const beforeSwap = statSync(installed);
		if (installedStat.ino !== beforeSwap.ino || installedStat.dev !== beforeSwap.dev) {
			throw new Error('The installed bundle changed during the build. Retry after the other installation finishes.');
		}
		if (applicationState('quit')) {
			report('Waiting for the installed app to quit normally.');
			if (!await waitForApplication('running', false)) {
				throw new Error('VS Code is still open. Finish any save prompts or quit it, then retry.');
			}
			quitOldApp = true;
		}

		unregister(installed);
		let movedOld = false;
		let movedNew = false;
		try {
			renameSync(installed, backup);
			movedOld = true;
			preservedBackup = true;
			renameSync(candidate, installed);
			movedNew = true;
			unregister(backup);
			step('register', register, '-f', installed);
			verifyBundle(installed, 'installed', revision);
		} catch (error) {
			try {
				if (movedNew) {
					unregister(installed);
					renameSync(installed, candidate);
				}
				if (movedOld) {
					renameSync(backup, installed);
					preservedBackup = false;
					report('Restored the previous app bundle.');
				}
				step('restore-registration', register, '-f', installed);
			} catch (restoreError) {
				throw new Error(`Replacement failed (${error}). Automatic rollback failed (${restoreError}). Inspect ${stage} before retrying.`);
			}
			throw error;
		}
		report(`Updated ${installed}`);
		report(`Previous app bundle: ${backup}`);
	} finally {
		if (!preservedBackup) {
			rmSync(stage, { recursive: true });
		}
		if (quitOldApp && existsSync(installed)) {
			step('reopen', '/usr/bin/env', ...launchArguments);
			if (!await waitForApplication('ready', true)) {
				throw new Error(`The app at ${installed} did not finish launching. Check the launch logs; the retained rollback path is ${backup} if replacement completed.`);
			}
			report('Verified the app reopened.');
		}
	}
}

const lock = path.join(installDirectory, '.catcode-fork-update.lock');
let ownsLock = false;
try {
	if (mode !== '--check') {
		writeFileSync(lock, `${process.pid}\n`, { flag: 'wx' });
		ownsLock = true;
	}
	await update();
} catch (error) {
	const detail = error as NodeJS.ErrnoException & { stderr?: string };
	if (detail.code === 'EEXIST' && !ownsLock) {
		report(`An updater already holds ${lock}. If the recorded process has exited, remove the lock and retry.`);
	}
	report(`Failed: ${detail.message}`);
	if (detail.stderr?.trim()) {
		report(detail.stderr.trim());
	}
	process.exitCode = 1;
} finally {
	if (ownsLock) {
		rmSync(lock);
	}
}
