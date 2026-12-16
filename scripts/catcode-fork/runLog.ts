/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { spawnSync } from 'node:child_process';
import { appendFileSync, closeSync, fstatSync, mkdirSync, mkdtempSync, openSync, readSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export function createRunLog(directory: string, label: string) {
	mkdirSync(directory, { recursive: true });
	const runDirectory = mkdtempSync(path.join(directory, `${new Date().toISOString().replace(/[:.]/g, '-')}-`));
	const reportPath = path.join(runDirectory, 'report.txt');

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

	report(`${label} report: ${reportPath}`);
	return { report, step };
}
