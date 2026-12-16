/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { restoreCopilotPackaging } from './copilotPackaging.ts';

async function fixture(t: TestContext): Promise<string> {
	const root = await mkdtemp(path.join(tmpdir(), 'intellij-packaging-'));
	t.after(() => rm(root, { recursive: true, force: true }));
	await put(root, 'extensions/copilot/package.json', '{}');
	await put(root, 'extensions/copilot/node_modules/source-map-support/package.json', '{"dependencies":{"source-map":"1"}}');
	await put(root, 'extensions/copilot/node_modules/source-map/package.json', '{"version":"1"}');
	await put(root, 'extensions/copilot/node_modules/dotenv/package.json', '{}');
	return root;
}

async function put(root: string, file: string, contents: string): Promise<void> {
	const target = path.join(root, file);
	await mkdir(path.dirname(target), { recursive: true });
	await writeFile(target, contents);
}

test('packaging restores the extension runtime dependencies without changing the agent host', async t => {
	const root = await fixture(t);
	const output = '.build/extensions/copilot/node_modules';
	await put(root, 'node_modules/@microsoft/copilot-sdk/package.json', '{"version":"agent-sdk"}');
	await restoreCopilotPackaging(root);
	await restoreCopilotPackaging(root);
	assert.deepStrictEqual({
		legacySdk: existsSync(path.join(root, output, '@github/copilot')),
		transitive: JSON.parse(await readFile(path.join(root, output, 'source-map-support/node_modules/source-map/package.json'), 'utf8')),
		dotenv: existsSync(path.join(root, output, 'dotenv/package.json')),
		agent: JSON.parse(await readFile(path.join(root, 'node_modules/@microsoft/copilot-sdk/package.json'), 'utf8'))
	}, {
		legacySdk: false, transitive: { version: '1' }, dotenv: true,
		agent: { version: 'agent-sdk' }
	});
});

test('packaging resolves nested dependency versions instead of substituting hoisted versions', async t => {
	const root = await fixture(t);
	await put(root, 'extensions/copilot/node_modules/source-map-support/node_modules/source-map/package.json', '{"version":"nested"}');
	await restoreCopilotPackaging(root);
	assert.deepStrictEqual(JSON.parse(await readFile(path.join(root, '.build/extensions/copilot/node_modules/source-map-support/node_modules/source-map/package.json'), 'utf8')), { version: 'nested' });
});

test('packaging copies a pnpm-linked runtime package without writing to the store', async t => {
	const root = await fixture(t);
	const modules = path.join(root, 'extensions/copilot/node_modules');
	const store = path.join(root, 'store/source-map-support');
	await put(root, 'store/source-map-support/package.json', '{"dependencies":{"source-map":"1"}}');
	await rm(path.join(modules, 'source-map-support'), { recursive: true });
	await symlink(store, path.join(modules, 'source-map-support'), 'junction');
	await restoreCopilotPackaging(root);
	assert.equal(existsSync(path.join(store, 'node_modules')), false);
	assert.equal(existsSync(path.join(root, '.build/extensions/copilot/node_modules/source-map-support/node_modules/source-map/package.json')), true);
});

test('packaging fails when a required runtime package is unavailable', async t => {
	const root = await fixture(t);
	await rm(path.join(root, 'extensions/copilot/node_modules/dotenv'), { recursive: true });
	await assert.rejects(restoreCopilotPackaging(root), /Cannot find required Copilot runtime package dotenv/);
});
