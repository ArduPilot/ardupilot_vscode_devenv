/* eslint-disable @typescript-eslint/no-explicit-any */
/* cSpell:words ardupilot SITL cppdbg waffile sitl Codelldb ardu */

import * as assert from 'assert';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { spawnSync } from 'child_process';
import { APLaunchConfigurationProvider } from '../../apLaunch';
import { ProgramUtils } from '../../apProgramUtils';
import { targetToBin } from '../../apBuildConfig';
import { APExtensionContext } from '../../extension';
import { getApExtApi } from './common';
import { apTerminalMonitor } from '../../apTerminalMonitor';

suite('apLaunch Test Suite', () => {
	let apExtensionContext: APExtensionContext;
	let provider: APLaunchConfigurationProvider;
	let workspaceFolder: vscode.WorkspaceFolder;
	let sandbox: sinon.SinonSandbox;

	// Helper to create properly typed terminal mocks
	function createMockTerminal(overrides?: Partial<vscode.Terminal>): vscode.Terminal & {
		sendText: sinon.SinonStub;
		show: sinon.SinonStub;
		dispose: sinon.SinonStub;
	} {
		return {
			sendText: sandbox.stub(),
			show: sandbox.stub(),
			dispose: sandbox.stub(),
			name: 'Test Terminal',
			processId: Promise.resolve(1234),
			creationOptions: {},
			exitStatus: undefined,
			state: { isInteractedWith: false },
			...overrides
		} as vscode.Terminal & {
			sendText: sinon.SinonStub;
			show: sinon.SinonStub;
			dispose: sinon.SinonStub;
		};
	}

	suiteSetup(async () => {
		apExtensionContext = await getApExtApi();
		const folders = vscode.workspace.workspaceFolders;
		assert.ok(folders && folders.length > 0, 'Workspace folder must be available for tests');
		workspaceFolder = folders[0];
		assert.ok(workspaceFolder, 'Workspace folder should be available');
		assert.ok(apExtensionContext.vscodeContext, 'VS Code context should be available');
	});

	// Store references to the mocked methods for use in tests
	let mockTerminalMonitor: {
		runCommand: sinon.SinonStub;
		createTerminal: sinon.SinonStub;
		show: sinon.SinonStub;
		dispose: sinon.SinonStub;
	};

	setup(() => {
		if (sandbox) {
			sandbox.restore();
		}
		sandbox = sinon.createSandbox();

		// Mock apTerminalMonitor to prevent actual terminal/process execution
		mockTerminalMonitor = {
			runCommand: sandbox.stub().resolves({ exitCode: 0, output: '' }),
			createTerminal: sandbox.stub().resolves(),
			show: sandbox.stub(),
			dispose: sandbox.stub()
		};
		// Make createTerminal call show automatically (as the real implementation does)
		mockTerminalMonitor.createTerminal.callsFake(async () => {
			mockTerminalMonitor.show();
			return Promise.resolve();
		});
		sandbox.stub(apTerminalMonitor.prototype, 'runCommand').callsFake(mockTerminalMonitor.runCommand);
		sandbox.stub(apTerminalMonitor.prototype, 'createTerminal').callsFake(mockTerminalMonitor.createTerminal);
		sandbox.stub(apTerminalMonitor.prototype, 'show').callsFake(mockTerminalMonitor.show);
		sandbox.stub(apTerminalMonitor.prototype, 'dispose').callsFake(mockTerminalMonitor.dispose);

		// Mock ProgramUtils.PYTHON to prevent actual Python detection
		sandbox.stub(ProgramUtils, 'PYTHON').resolves('/usr/bin/python3');
		assert.ok(apExtensionContext.vscodeContext?.extensionUri, 'Extension URI should be available');
		// Create fresh provider instance for each test
		provider = new APLaunchConfigurationProvider(apExtensionContext.vscodeContext.extensionUri);
	});

	teardown(() => {
		sandbox.restore();
	});

	suite('Basic Debug Configuration Resolution', () => {
		test('should reject empty configuration with error message', async () => {
			const showErrorStub = sandbox.stub(vscode.window, 'showErrorMessage');
			const emptyConfig = {};

			const result = await provider.resolveDebugConfiguration(
				workspaceFolder,
				emptyConfig as vscode.DebugConfiguration
			);

			assert.strictEqual(result, undefined);
			assert.ok(showErrorStub.calledWith(
				'Cannot launch ArduPilot debug session. Please create a launch configuration.'
			));
		});

		test('should pass through non-apLaunch configurations unchanged', async () => {
			const showErrorStub = sandbox.stub(vscode.window, 'showErrorMessage');
			const otherConfig = {
				type: 'cppdbg',
				request: 'launch',
				name: 'Other Debug Config'
			};

			const result = await provider.resolveDebugConfiguration(
				workspaceFolder,
				otherConfig as vscode.DebugConfiguration
			);

			assert.strictEqual(result, otherConfig);
			assert.ok(showErrorStub.notCalled);
		});

		test('should set default waf file path when not specified', async () => {
			sandbox.stub(ProgramUtils, 'findProgram').resolves({ available: false, isCustomPath: false });
			const config = {
				type: 'apLaunch',
				request: 'launch',
				name: 'Test Config',
				target: 'copter'
			};

			await provider.resolveDebugConfiguration(
				workspaceFolder,
				config as vscode.DebugConfiguration
			);

			const expectedWafPath = path.join(workspaceFolder.uri.fsPath, 'waf');
			assert.strictEqual((config as vscode.DebugConfiguration & { waffile?: string }).waffile, expectedWafPath);
		});
	});

	suite('Platform Detection and Debug Configuration', () => {
		test('should pass debug server arguments without shell expansion', async function() {
			if (process.platform === 'win32') {
				this.skip();
			}
			const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'debug server test '));
			const server = path.join(tempDir, 'server\'s $name');
			fs.writeFileSync(server, '#!/bin/sh\nprintf "<%s>\\n" "$@"\nprintf "READY\\n"\n', { mode: 0o755 });
			let output = '';
			sandbox.stub(vscode.window, 'createTerminal').callsFake((options: any) => {
				const pty: vscode.Pseudoterminal = options.pty;
				pty.onDidWrite(text => { output += text; });
				return createMockTerminal({ show: () => pty.open(undefined) });
			});
			try {
				await (provider as any).startDebugServerTerminal('Test Server', server, [
					'gdb port 3333', 'path with spaces', '$HOME', '\\\\wsl.localhost\\Ubuntu\\test'
				], 'READY');
				assert.ok(output.includes('<gdb port 3333>'));
				assert.ok(output.includes('<path with spaces>'));
				assert.ok(output.includes('<$HOME>'));
				assert.ok(output.includes('<\\\\wsl.localhost\\Ubuntu\\test>'));
			} finally {
				fs.rmSync(tempDir, { recursive: true, force: true });
			}
		});

		test('should configure LLDB debugging for macOS SITL', async function() {
			if (process.platform !== 'darwin') {
				this.skip();
			}

			// Mock CodeLLDB extension
			const mockCodelldbExtension = {
				isActive: true,
				activate: sandbox.stub().resolves(),
				exports: {}
			};
			sandbox.stub(vscode.extensions, 'getExtension').returns(mockCodelldbExtension as any);

			// Mock required tools
			const findProgramStub = sandbox.stub(ProgramUtils, 'findProgram');
			const { TOOLS_REGISTRY } = await import('../../apToolsConfig');
			findProgramStub.withArgs(TOOLS_REGISTRY.TMUX).resolves({
				available: true,
				path: '/usr/bin/tmux',
				isCustomPath: false
			});

			sandbox.stub(vscode.window, 'createTerminal').returns(createMockTerminal());

			// Mock process discovery to return a PID
			sandbox.stub(provider as any, 'waitForProcessStart').resolves(12345);

			const config = {
				type: 'apLaunch',
				request: 'launch',
				name: 'macOS SITL Debug',
				target: 'sitl-copter',
				isSITL: true
			};

			const result = await provider.resolveDebugConfiguration(
				workspaceFolder,
				config as vscode.DebugConfiguration
			);

			assert.ok(result, 'Should return debug configuration');
			assert.strictEqual(result.type, 'lldb');
			assert.strictEqual(result.request, 'attach');
			assert.strictEqual(result.pid, 12345);
			assert.ok(result.program?.includes('copter'));
		});

		test('should configure cppdbg debugging for Linux SITL', async function() {
			if (process.platform !== 'linux') {
				this.skip();
			}

			// Mock required tools
			const findProgramStub = sandbox.stub(ProgramUtils, 'findProgram');
			const { TOOLS_REGISTRY } = await import('../../apToolsConfig');
			findProgramStub.withArgs(TOOLS_REGISTRY.GDB).resolves({
				available: true,
				path: '/usr/bin/gdb',
				isCustomPath: false
			});
			findProgramStub.withArgs(TOOLS_REGISTRY.TMUX).resolves({
				available: true,
				path: '/usr/bin/tmux',
				isCustomPath: false
			});

			// Create the actual test file instead of mocking fs
			const testFilePath = path.join(workspaceFolder.uri.fsPath, 'Tools', 'autotest', 'run_in_terminal_window.sh');
			const testDir = path.dirname(testFilePath);

			// Ensure directory exists
			if (!fs.existsSync(testDir)) {
				fs.mkdirSync(testDir, { recursive: true });
			}

			// Write test file with TMUX_PREFIX
			fs.writeFileSync(testFilePath, '#!/bin/bash\nTMUX_PREFIX="$1"\nshift\nexec "$@"');

			// Clean up file after test
			sandbox.stub().callsFake(() => {
				if (fs.existsSync(testFilePath)) {
					fs.unlinkSync(testFilePath);
				}
			});
			sandbox.stub(vscode.window, 'createTerminal').returns(createMockTerminal());

			const config = {
				type: 'apLaunch',
				request: 'launch',
				name: 'Linux SITL Debug',
				target: 'sitl-copter',
				isSITL: true
			};

			const result = await provider.resolveDebugConfiguration(
				workspaceFolder,
				config as vscode.DebugConfiguration
			);

			assert.ok(result, 'Should return debug configuration');
			assert.strictEqual(result.type, 'cppdbg');
			assert.strictEqual(result.request, 'launch');
			assert.ok(result.miDebuggerServerAddress?.startsWith('localhost:'));
			assert.ok(result.program?.includes('copter'));
			assert.strictEqual(result.miDebuggerPath, '/usr/bin/gdb');
		});

		test('should preserve special characters in Linux SITL debug paths', async function() {
			if (process.platform !== 'linux') {
				this.skip();
			}
			const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sitl debug test '));
			const workspace = path.join(tempDir, 'workspace\'s $folder');
			const simVehicle = path.join(workspace, 'Tools', 'autotest', 'sim_vehicle.py');
			const python = path.join(tempDir, 'python\'s $folder', 'python');
			fs.mkdirSync(path.dirname(simVehicle), { recursive: true });
			fs.mkdirSync(path.dirname(python));
			fs.writeFileSync(path.join(path.dirname(simVehicle), 'run_in_terminal_window.sh'), 'TMUX_PREFIX');
			fs.writeFileSync(python, '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 });

			try {
				sandbox.stub(vscode.workspace, 'workspaceFolders').value([{ uri: { fsPath: workspace } }]);
				(ProgramUtils.PYTHON as sinon.SinonStub).resolves(python);
				const { TOOLS_REGISTRY } = await import('../../apToolsConfig');
				const findProgram = sandbox.stub(ProgramUtils, 'findProgram');
				findProgram.withArgs(TOOLS_REGISTRY.TMUX).resolves({ available: true, path: '/usr/bin/tmux', isCustomPath: false });
				findProgram.withArgs(TOOLS_REGISTRY.GDB).resolves({ available: true, path: '/usr/bin/gdb', isCustomPath: false });
				sandbox.stub(provider as any, 'findArduPilotProcessByBinary').returns([]);

				const result = await provider.resolveDebugConfiguration(workspaceFolder, {
					type: 'apLaunch', request: 'launch', name: 'SITL', target: 'sitl-copter',
					isSITL: true, simVehicleCommand: '--map --console'
				});
				assert.ok(result);
				const commands = mockTerminalMonitor.runCommand.getCalls().map(call => call.args[0] as string);
				const cdCommand = commands.find(command => command.startsWith('cd '));
				const simCommand = commands.find(command => command.includes('TMUX_PREFIX='));
				assert.ok(cdCommand);
				assert.ok(simCommand);
				const cd = spawnSync('/bin/sh', ['-c', `${cdCommand} && pwd -P`], { encoding: 'utf8' });
				assert.strictEqual(cd.status, 0, cd.stderr);
				assert.strictEqual(cd.stdout.trim(), workspace);
				const run = spawnSync('/bin/sh', ['-c', simCommand], { encoding: 'utf8' });
				assert.strictEqual(run.status, 0, run.stderr);
				assert.deepStrictEqual(run.stdout.trimEnd().split('\n'), [
					simVehicle, '--no-rebuild', '-v', 'ArduCopter', '--map', '--console'
				]);
			} finally {
				fs.rmSync(tempDir, { recursive: true, force: true });
			}
		});
	});

	suite('Tool Requirements and Error Handling', () => {
		test('should require CodeLLDB extension for macOS SITL debugging', async function() {
			if (process.platform !== 'darwin') {
				this.skip();
			}
			const showErrorStub = sandbox.stub(vscode.window, 'showErrorMessage');
			sandbox.stub(vscode.extensions, 'getExtension').returns(undefined);

			// Mock required tools
			const findProgramStub = sandbox.stub(ProgramUtils, 'findProgram');
			const { TOOLS_REGISTRY } = await import('../../apToolsConfig');
			findProgramStub.withArgs(TOOLS_REGISTRY.TMUX).resolves({
				available: true,
				path: '/usr/bin/tmux',
				isCustomPath: false
			});

			const config = {
				type: 'apLaunch',
				request: 'launch',
				name: 'macOS SITL Debug',
				target: 'sitl-copter',
				isSITL: true
			};

			const result = await provider.resolveDebugConfiguration(
				workspaceFolder,
				config as vscode.DebugConfiguration
			);

			assert.strictEqual(result, undefined);
			assert.ok(showErrorStub.calledWith(
				sinon.match('CodeLLDB extension is required for debugging on macOS')
			));
		});

		test('should require GDB for Linux SITL debugging', async function() {
			if (process.platform !== 'linux') {
				this.skip();
			}
			const showErrorStub = sandbox.stub(vscode.window, 'showErrorMessage');
			const findProgramStub = sandbox.stub(ProgramUtils, 'findProgram');
			const { TOOLS_REGISTRY } = await import('../../apToolsConfig');

			// Mock TMUX available but GDB not available
			findProgramStub.withArgs(TOOLS_REGISTRY.TMUX).resolves({
				available: true,
				path: '/usr/bin/tmux',
				isCustomPath: false
			});
			findProgramStub.withArgs(TOOLS_REGISTRY.GDB).resolves({ available: false, isCustomPath: false });

			const config = {
				type: 'apLaunch',
				request: 'launch',
				name: 'Linux SITL Debug',
				target: 'sitl-copter',
				isSITL: true
			};

			const result = await provider.resolveDebugConfiguration(
				workspaceFolder,
				config as vscode.DebugConfiguration
			);

			assert.strictEqual(result, undefined);
			assert.ok(showErrorStub.calledWith(
				'GDB not found. Please install GDB to debug SITL.'
			));
		});

		test('should require tmux for SITL debugging on both platforms', async () => {
			const showErrorStub = sandbox.stub(vscode.window, 'showErrorMessage');
			const findProgramStub = sandbox.stub(ProgramUtils, 'findProgram');
			const { TOOLS_REGISTRY } = await import('../../apToolsConfig');

			// Mock GDB available but tmux not available
			findProgramStub.withArgs(TOOLS_REGISTRY.GDB).resolves({
				available: true,
				path: '/usr/bin/gdb',
				isCustomPath: false
			});
			findProgramStub.withArgs(TOOLS_REGISTRY.TMUX).resolves({ available: false, isCustomPath: false });

			const config = {
				type: 'apLaunch',
				request: 'launch',
				name: 'SITL Debug',
				target: 'sitl-copter',
				isSITL: true
			};

			const result = await provider.resolveDebugConfiguration(
				workspaceFolder,
				config as vscode.DebugConfiguration
			);

			assert.strictEqual(result, undefined);
			assert.ok(showErrorStub.calledWith(
				'tmux not found. Please install tmux to debug SITL.'
			));
		});
	});

	suite('Hardware Upload Workflow', () => {
		test('should execute upload pre-launch task for non-SITL targets', async () => {
			// Set up a mock upload task and execution pipeline
			const mockTask = { name: 'copter-upload', definition: { type: 'ardupilot' } } as unknown as vscode.Task;
			sandbox.stub(vscode.tasks, 'fetchTasks').resolves([mockTask]);
			const executeTaskStub = sandbox.stub(vscode.tasks, 'executeTask');
			const mockExecution = { task: mockTask, terminate: sandbox.stub() } as vscode.TaskExecution;
			executeTaskStub.resolves(mockExecution);
			sandbox.stub(vscode.tasks, 'onDidEndTaskProcess').callsFake((callback) => {
				setTimeout(() => {
					callback({ execution: mockExecution, exitCode: 0 } as vscode.TaskProcessEndEvent);
				}, 0);
				return { dispose: sandbox.stub() };
			});

			const config = {
				type: 'apLaunch',
				request: 'launch',
				name: 'Hardware Upload',
				target: 'copter',
				isSITL: false,
				preLaunchTask: 'ardupilot: copter-upload'
			};

			// Mock user confirmation for upload prompt
			sandbox.stub(vscode.window, 'showWarningMessage').resolves('Run Upload & Debug' as any);

			const result = await provider.resolveDebugConfiguration(
				workspaceFolder,
				config as vscode.DebugConfiguration
			);

			assert.strictEqual(result, undefined, 'Should return undefined for non-debug sessions');
			assert.ok(executeTaskStub.calledWith(mockTask), 'Should execute upload pre-launch task');
			// Ensure we are not using apTerminalMonitor for manual uploads
			assert.ok(mockTerminalMonitor.runCommand.notCalled, 'Should not run manual upload command');
		});

		test('should handle different vehicle types for hardware upload via pre-launch tasks', async () => {
			const vehicles = ['copter', 'plane', 'rover', 'sub'];

			for (const vehicle of vehicles) {
				// Fresh stubs per iteration
				const taskName = `${vehicle}-upload`;
				const mockTask = { name: taskName, definition: { type: 'ardupilot' } } as unknown as vscode.Task;
				sandbox.stub(vscode.tasks, 'fetchTasks').resolves([mockTask]);
				const executeTaskStub = sandbox.stub(vscode.tasks, 'executeTask');
				const mockExecution = { task: mockTask, terminate: sandbox.stub() } as vscode.TaskExecution;
				executeTaskStub.resolves(mockExecution);
				sandbox.stub(vscode.tasks, 'onDidEndTaskProcess').callsFake((callback) => {
					setTimeout(() => {
						callback({ execution: mockExecution, exitCode: 0 } as vscode.TaskProcessEndEvent);
					}, 0);
					return { dispose: sandbox.stub() };
				});

				const config = {
					type: 'apLaunch',
					request: 'launch',
					name: `${vehicle} Upload`,
					target: vehicle,
					isSITL: false,
					preLaunchTask: `ardupilot: ${taskName}`
				};

				// Mock user confirmation for upload prompt
				sandbox.stub(vscode.window, 'showWarningMessage').resolves('Run Upload & Debug' as any);

				await provider.resolveDebugConfiguration(
					workspaceFolder,
					config as vscode.DebugConfiguration
				);

				assert.ok(executeTaskStub.calledWith(mockTask), `Should execute ${vehicle} upload pre-launch task`);
				assert.ok(mockTerminalMonitor.runCommand.notCalled, 'Should not run manual upload command');
				sandbox.restore();
			}
		});
	});

	suite('Pre-launch Task Execution', () => {
		test('should execute valid pre-launch task successfully', async () => {
			const mockTask = {
				name: 'CubeOrange-copter',
				definition: { type: 'ardupilot' }
			} as vscode.Task;

			const fetchTasksStub = sandbox.stub(vscode.tasks, 'fetchTasks').resolves([mockTask]);
			const executeTaskStub = sandbox.stub(vscode.tasks, 'executeTask');
			const mockExecution = { task: mockTask, terminate: sandbox.stub() } as vscode.TaskExecution;
			executeTaskStub.resolves(mockExecution);

			const onDidEndTaskStub = sandbox.stub(vscode.tasks, 'onDidEndTaskProcess');
			onDidEndTaskStub.callsFake((callback) => {
				setTimeout(() => {
					callback({ execution: mockExecution, exitCode: 0 } as vscode.TaskProcessEndEvent);
				}, 0);
				return { dispose: sandbox.stub() };
			});

			sandbox.stub(ProgramUtils, 'findProgram').resolves({ available: false, isCustomPath: false });

			const config = {
				type: 'apLaunch',
				request: 'launch',
				name: 'Test Config',
				target: 'copter',
				preLaunchTask: 'ardupilot: CubeOrange-copter'
			};

			await provider.resolveDebugConfiguration(
				workspaceFolder,
				config as vscode.DebugConfiguration
			);

			assert.ok(fetchTasksStub.calledWith({ type: 'ardupilot' }));
			assert.ok(executeTaskStub.calledWith(mockTask));
		});

		test('should handle pre-launch task execution failure', async () => {
			const showErrorStub = sandbox.stub(vscode.window, 'showErrorMessage');
			const mockTask = {
				name: 'CubeOrange-copter',
				definition: { type: 'ardupilot' }
			} as vscode.Task;

			sandbox.stub(vscode.tasks, 'fetchTasks').resolves([mockTask]);
			const executeTaskStub = sandbox.stub(vscode.tasks, 'executeTask');
			const mockExecution = { task: mockTask, terminate: sandbox.stub() } as vscode.TaskExecution;
			executeTaskStub.resolves(mockExecution);

			sandbox.stub(vscode.tasks, 'onDidEndTaskProcess').callsFake((callback) => {
				setTimeout(() => {
					callback({ execution: mockExecution, exitCode: 1 } as vscode.TaskProcessEndEvent);
				}, 0);
				return { dispose: sandbox.stub() };
			});

			const config = {
				type: 'apLaunch',
				request: 'launch',
				name: 'Test Config',
				target: 'copter',
				preLaunchTask: 'ardupilot: CubeOrange-copter'
			};

			const result = await provider.resolveDebugConfiguration(
				workspaceFolder,
				config as vscode.DebugConfiguration
			);

			assert.strictEqual(result, undefined);
			assert.ok(showErrorStub.calledWith(
				sinon.match(/Failed to execute pre-launch task/)
			));
		});
	});

	suite('Session Cleanup', () => {
		test('should match running sim_vehicle.py when the launched path was quoted', () => {
			const args = '--no-rebuild -v ArduCopter --map --console';
			const running = `/usr/bin/python3 /home/me/my ardupilot/Tools/autotest/sim_vehicle.py ${args}`;
			const launchedQuoted = `/usr/bin/python3 '/home/me/my ardupilot/Tools/autotest/sim_vehicle.py' ${args}`;
			const launchedUnquoted = `/usr/bin/python3 /home/me/ardupilot/Tools/autotest/sim_vehicle.py ${args}`;

			assert.strictEqual((provider as any).isCommandMatch(running, launchedQuoted), true);
			assert.strictEqual((provider as any).isCommandMatch(running, launchedUnquoted), true);
			assert.strictEqual((provider as any).isCommandMatch(running, launchedQuoted.replace('ArduCopter', 'ArduPlane')), false);
		});

		test('should clean up tmux session when debug session terminates', async () => {
			const mockCleanupTerminal = createMockTerminal();
			// Create a mock apTerminalMonitor with the sendInterruptSignal method
			const mockDebugTerminal = {
				dispose: sandbox.stub(),
				sendInterruptSignal: sandbox.stub()
			};

			sandbox.stub(vscode.window, 'createTerminal').returns(mockCleanupTerminal);
			const findProgramStub = sandbox.stub(ProgramUtils, 'findProgram');
			const { TOOLS_REGISTRY } = await import('../../apToolsConfig');
			findProgramStub.withArgs(TOOLS_REGISTRY.TMUX).resolves({
				available: true,
				path: '/usr/bin/tmux',
				isCustomPath: false
			});

			// Set up provider state as if SITL session is running
			(provider as any).tmuxSessionName = 'test-session-123';
			(provider as any).debugSessionTerminal = mockDebugTerminal;

			const mockSession = {
				configuration: { type: 'cppdbg' }
			} as vscode.DebugSession;

			// Manually call the handler for testing
			await (provider as any).handleDebugSessionTermination(mockSession);

			assert.ok(mockDebugTerminal.sendInterruptSignal.calledTwice, 'Should call sendInterruptSignal twice');
			assert.ok(mockDebugTerminal.dispose.called);
			assert.strictEqual((provider as any).tmuxSessionName, undefined);
			assert.strictEqual((provider as any).debugSessionTerminal, undefined);
		});
	});

	suite('Integration with VS Code Debug System', () => {
		test('should register correctly with VS Code debug system', () => {
			const mockContext: { subscriptions: vscode.Disposable[] } = {
				subscriptions: []
			};

			const disposable = vscode.debug.registerDebugConfigurationProvider('apLaunch', provider);
			mockContext.subscriptions.push(disposable);

			assert.strictEqual(mockContext.subscriptions.length, 1);
			assert.ok(disposable.dispose, 'Should provide dispose method');
		});

		test('should integrate with targetToBin mapping correctly', async function() {
			// Only run on Linux where cppdbg path is configured
			if (process.platform !== 'linux') {
				this.skip();
			}

			const findProgramStub = sandbox.stub(ProgramUtils, 'findProgram');
			const { TOOLS_REGISTRY } = await import('../../apToolsConfig');
			findProgramStub.withArgs(TOOLS_REGISTRY.GDB).resolves({
				available: true,
				path: '/usr/bin/gdb',
				isCustomPath: false
			});
			findProgramStub.withArgs(TOOLS_REGISTRY.TMUX).resolves({
				available: true,
				path: '/usr/bin/tmux',
				isCustomPath: false
			});
			// Create the actual test file instead of mocking fs
			const testFilePath = path.join(workspaceFolder.uri.fsPath, 'Tools', 'autotest', 'run_in_terminal_window.sh');
			const testDir = path.dirname(testFilePath);

			// Ensure directory exists
			if (!fs.existsSync(testDir)) {
				fs.mkdirSync(testDir, { recursive: true });
			}

			// Write test file with TMUX_PREFIX
			fs.writeFileSync(testFilePath, '#!/bin/bash\nTMUX_PREFIX="$1"\nshift\nexec "$@"');

			// Clean up file after test
			sandbox.stub().callsFake(() => {
				if (fs.existsSync(testFilePath)) {
					fs.unlinkSync(testFilePath);
				}
			});
			sandbox.stub(vscode.window, 'createTerminal').returns(createMockTerminal());

			// Test multiple vehicle types that should exist in targetToBin
			const vehicleTargets = [
				{ target: 'sitl-copter', vehicle: 'copter' },
				{ target: 'sitl-plane', vehicle: 'plane' },
				{ target: 'sitl-rover', vehicle: 'rover' }
			];

			for (const { target, vehicle } of vehicleTargets) {
				// Ensure mapping exists
				if (!targetToBin[vehicle]) {
					targetToBin[vehicle] = `bin/ardu${vehicle}`;
				}

				const config = {
					type: 'apLaunch',
					request: 'launch',
					name: `${vehicle} SITL Debug`,
					target: target,
					isSITL: true
				};

				const result = await provider.resolveDebugConfiguration(
					workspaceFolder,
					config as vscode.DebugConfiguration
				);

				assert.ok(result, `Should process ${vehicle} target successfully`);
				assert.ok(result.program?.includes(targetToBin[vehicle]),
					`Should use correct binary path for ${vehicle}`);
			}
		});
	});
});
