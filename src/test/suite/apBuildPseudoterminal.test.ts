/* eslint-disable @typescript-eslint/no-explicit-any */
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { ProgramUtils } from '../../apProgramUtils';
import { APBuildPseudoterminal, APTaskProvider } from '../../taskProvider';
import { waitForCondition } from './common';

suite('apBuildPseudoterminal Test Suite', () => {
	const configureCommand = 'echo "\'configure\' finished successfully (1.0s)"';
	let sandbox: sinon.SinonSandbox;
	let cancelSource: vscode.CancellationTokenSource;
	let progressEnded: boolean;
	let output: string;
	let terminal: APBuildPseudoterminal;

	function startBuild(customBuildCommand: string): void {
		terminal = new APBuildPseudoterminal({
			type: 'ardupilot', configName: 'progress-test', configure: 'sitl', target: 'copter',
			overrideEnabled: true, customConfigureCommand: configureCommand, customBuildCommand
		} as any);
		terminal.onDidWrite(text => { output += text; });
		void terminal.open();
	}

	function isRunning(pid: number): boolean {
		try {
			process.kill(pid, 0);
			return true;
		} catch {
			return false;
		}
	}

	// Prints the PID of the build itself, which runs below the shell that the terminal spawns
	async function startLongBuild(): Promise<number> {
		startBuild('sh -c \'echo "build-pid=$$"; echo "[1/2] Compiling"; exec sleep 60\' && true');
		await waitForCondition(() => /build-pid=\d+/.test(output) && output.includes('[1/2]'), 'build start', 5000);
		return Number(/build-pid=(\d+)/.exec(output)?.[1]);
	}

	setup(function() {
		if (process.platform === 'win32') {
			this.skip();
		}
		sandbox = sinon.createSandbox();
		cancelSource = new vscode.CancellationTokenSource();
		progressEnded = false;
		output = '';
		sandbox.stub(APTaskProvider, 'prepareEnvironmentVariables').resolves(process.env as any);
		sandbox.stub(ProgramUtils, 'getPythonActivateCommand').resolves(undefined);
		sandbox.stub(vscode.window, 'showInformationMessage').resolves(undefined);
		sandbox.stub(vscode.window, 'withProgress').callsFake(async (options: any, task: any) => {
			await task({ report: () => undefined }, cancelSource.token);
			// Extension activation can show other progress notifications
			if (options.title === 'Building: progress-test') {
				progressEnded = true;
			}
		});
	});

	teardown(() => {
		terminal?.close();
		cancelSource?.dispose();
		sandbox?.restore();
	});

	test('should end progress when the build exits without a result message', async () => {
		startBuild('echo "[1/2] Compiling" && sleep 0.3 && exit 3');
		await waitForCondition(() => output.includes('exit code: 3'), 'build exit', 5000);
		await waitForCondition(() => progressEnded, 'progress end');
	});

	test('should stop the build and end progress when cancelled', async () => {
		const buildPid = await startLongBuild();
		cancelSource.cancel();
		await waitForCondition(() => progressEnded, 'progress end');
		await waitForCondition(() => !isRunning(buildPid), 'build stop', 5000);
	});

	test('should not restart progress for output received after the build ended', async () => {
		startBuild('echo "[1/2] Compiling" && exit 3');
		await waitForCondition(() => output.includes('exit code: 3'), 'build exit', 5000);
		const withProgress = vscode.window.withProgress as sinon.SinonStub;
		withProgress.resetHistory();
		(terminal as any).updateProgressFromLine('[2/2] Linking');
		sinon.assert.neverCalledWithMatch(withProgress, { title: 'Building: progress-test' });
	});

	test('should stop the build on Ctrl+C', async () => {
		const buildPid = await startLongBuild();
		terminal.handleInput('\x03');
		await waitForCondition(() => !isRunning(buildPid), 'build stop', 5000);
	});

	test('should stop the build and end progress when the terminal closes', async () => {
		const buildPid = await startLongBuild();
		terminal.close();
		await waitForCondition(() => progressEnded, 'progress end');
		await waitForCondition(() => !isRunning(buildPid), 'build stop', 5000);
	});
});
