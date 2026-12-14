/*
	Licensed under the Apache License, Version 2.0 (the "License");
	you may not use this file except in compliance with the License.
	You may obtain a copy of the License at

		http://www.apache.org/licenses/LICENSE-2.0

	Unless required by applicable law or agreed to in writing, software
	distributed under the License is distributed on an "AS IS" BASIS,
	WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
	See the License for the specific language governing permissions and
	limitations under the License.

	Copyright (c) 2024 Siddharth Purohit, CubePilot Global Pty Ltd.
*/

import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { apLog } from './apLog';
import { APTaskProvider, ArdupilotTaskDefinition } from './taskProvider';
import { ProgramUtils } from './apProgramUtils';
import { TOOLS_REGISTRY } from './apToolsConfig';
import { targetToVehicleType } from './apLaunch';
import { FireAndForget, isVehicleTarget } from './apCommonUtils';
import { apTerminalMonitor } from './apTerminalMonitor';

// Interface for launch configuration
interface LaunchConfiguration {
	name: string;
	type: string;
	request: string;
	target: string;
	preLaunchTask?: string; // Optional for non-vehicle targets
	isSITL: boolean;
	simVehicleCommand?: string;
	board?: string; // Board name for hardware debugging
}

// Store the currently active build configuration
export let activeConfiguration: vscode.Task | undefined;
export let activeUploadTask: vscode.Task | undefined;
export let activeLaunchConfig: LaunchConfiguration | null;

// Optional pre-set tasks for clean and distclean
let presetCleanTask: vscode.Task | undefined;
let presetDistcleanTask: vscode.Task | undefined;

export function setCleanTask(task: vscode.Task | undefined): void {
	presetCleanTask = task;
}

export function setDistCleanTask(task: vscode.Task | undefined): void {
	presetDistcleanTask = task;
}

// Function to update the active configuration
export function setActiveConfiguration(task: vscode.Task): void {
	// Ignore utility tasks from becoming active configurations
	if (task.name.endsWith('-upload') || task.name === 'ardupilot-clean' || task.name === 'ardupilot-distclean') {
		return;
	}
	activeConfiguration = task;
	// Notify other views that configuration changed - prefer soft refresh in listeners
	vscode.commands.executeCommand('apActions.configChanged');
	// After successful build, create matching launch configuration
	if (activeConfiguration && activeConfiguration.definition) {
		const taskDef = activeConfiguration.definition as ArdupilotTaskDefinition;
		const isSITL = taskDef.configure?.toLowerCase().startsWith('sitl') ?? false;
		if (!isSITL)	{
			// find appropriate upload task
			vscode.tasks.fetchTasks().then(tasks => {
				activeUploadTask = tasks.find(task => task.name === `${activeConfiguration?.name}-upload`);
			});
		}
		// Only create launch config and update properties for non-override tasks
		if (!taskDef.overrideEnabled && taskDef.configure && taskDef.target) {
			activeLaunchConfig = apActionItem.createMatchingLaunchConfig(
				taskDef.configName,
				taskDef.configure,
				taskDef.target,
				taskDef.simVehicleCommand || '',
				taskDef.configure // Pass board name (same as configure for hardware builds)
			);
			// Update c_cpp_properties.json for IntelliSense
			updateCppProperties(taskDef.configure).catch(error => {
				new apLog('setActiveConfiguration').log(`Error updating C++ properties: ${error}`);
			});
		}
	}
}

// Interface for C++ configuration based on c_cpp_properties.json schema
interface CppConfiguration {
	name: string;
	includePath?: string[];
	defines?: string[];
	compilerPath?: string;
	cStandard?: string;
	cppStandard?: string;
	intelliSenseMode?: string;
	compileCommands?: string;
	configurationProvider?: string;
	browse?: {
		path?: string[];
		limitSymbolsToIncludedHeaders?: boolean;
		databaseFilename?: string;
	};
}

// Interface for c_cpp_properties.json
interface CppProperties {
	configurations: CppConfiguration[];
	version: number;
}

// Function to update c_cpp_properties.json with the current configuration's compile_commands.json path
async function updateCppProperties(boardName: string): Promise<void> {
	const log = new apLog('updateCppProperties').log;

	const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
	if (!workspaceRoot) {
		log('No workspace folder is open.');
		return;
	}

	const vscodeDir = path.join(workspaceRoot, '.vscode');
	const cppPropertiesPath = path.join(vscodeDir, 'c_cpp_properties.json');

	// Create .vscode directory if it doesn't exist
	if (!fs.existsSync(vscodeDir)) {
		fs.mkdirSync(vscodeDir, { recursive: true });
	}

	// Check if this is a SITL configuration
	const isSITL = boardName.toLowerCase().startsWith('sitl');

	// Get the appropriate compiler path
	let compilerPath: string;
	if (isSITL) {
		const gccInfo = await ProgramUtils.findProgram(TOOLS_REGISTRY.GCC);
		compilerPath = gccInfo.path || 'gcc';
	} else {
		const armGccInfo = await ProgramUtils.findProgram(TOOLS_REGISTRY.ARM_GCC);
		compilerPath = armGccInfo.path || 'arm-none-eabi-gcc';
	}

	// Default C++ properties structure
	const defaultConfig: CppConfiguration = {
		name: 'ArduPilot',
		includePath: [
			'${workspaceFolder}/**'
		],
		defines: [],
		compilerPath: compilerPath,
		cStandard: 'c11',
		cppStandard: 'gnu++11',
		intelliSenseMode: isSITL ? 'gcc-x64' : 'gcc-arm'
	};

	let cppProperties: CppProperties = {
		configurations: [defaultConfig],
		version: 4
	};

	// Read existing c_cpp_properties.json if it exists
	if (fs.existsSync(cppPropertiesPath)) {
		try {
			const content = fs.readFileSync(cppPropertiesPath, 'utf8');
			cppProperties = JSON.parse(content) as CppProperties;
		} catch (error) {
			log(`Error reading c_cpp_properties.json: ${error}`);
		}
	}

	// Ensure configurations array exists
	if (!cppProperties.configurations || !Array.isArray(cppProperties.configurations)) {
		cppProperties.configurations = [];
	}

	// Find or create ArduPilot configuration
	let apConfig = cppProperties.configurations.find((cfg: CppConfiguration) => cfg.name === 'ArduPilot');
	if (!apConfig) {
		apConfig = {
			name: 'ArduPilot',
			includePath: [
				'${workspaceFolder}/**'
			],
			defines: [],
			compilerPath: compilerPath,
			cStandard: 'c11',
			cppStandard: 'gnu++11',
			intelliSenseMode: isSITL ? 'gcc-x64' : 'gcc-arm'
		};
		cppProperties.configurations.push(apConfig);
	}

	// Update compiler settings based on board type
	apConfig.compilerPath = compilerPath;
	apConfig.intelliSenseMode = isSITL ? 'gcc-x64' : 'gcc-arm';

	// Update compile commands path
	const compileCommandsPath = '${workspaceFolder}/build/' + boardName + '/compile_commands.json';
	apConfig.compileCommands = compileCommandsPath;

	// Write updated c_cpp_properties.json
	try {
		fs.writeFileSync(cppPropertiesPath, JSON.stringify(cppProperties, null, 4), 'utf8');
		log(`Updated c_cpp_properties.json with compile commands path: ${compileCommandsPath}`);
	} catch (error) {
		log(`Error writing c_cpp_properties.json: ${error}`);
		vscode.window.showErrorMessage(`Failed to update c_cpp_properties.json: ${error}`);
	}
}

// TreeItem representing an action
export class apActionItem extends vscode.TreeItem {
	private static logger = new apLog('apActionItem');
	private static log = apActionItem.logger.log;

	constructor(
		private _actionsProvider: apActionsProvider,
		public readonly label: string,
		public readonly collapsibleState: vscode.TreeItemCollapsibleState,
		public readonly action: string,
		public readonly tooltip?: string,
		public readonly configuration?: vscode.Task
	) {
		super(label, collapsibleState);

		// Set icon based on the action
		switch(action) {
		case 'build':
			this.iconPath = new vscode.ThemeIcon('tools');
			break;
		case 'debug':
			this.iconPath = new vscode.ThemeIcon('bug');
			break;
		case 'upload':
			this.iconPath = new vscode.ThemeIcon('cloud-upload');
			break;
		case 'run':
			this.iconPath = new vscode.ThemeIcon('run');
			break;
		case 'configure':
			this.iconPath = new vscode.ThemeIcon('gear');
			break;
		case 'clean':
			this.iconPath = new vscode.ThemeIcon('trash');
			break;
		case 'distclean':
			this.iconPath = new vscode.ThemeIcon('clear-all');
			break;
		default:
			this.iconPath = new vscode.ThemeIcon('symbol-event');
		}

		this.tooltip = tooltip || label;

		// Set up the command to execute when clicked
		this.command = {
			title: label,
			command: `apActions.${action}`,
			arguments: [this]
		};

		// Mark items as action items for context menus
		this.contextValue = `apAction_${action}`;
	}

	performAction(): void {
		apActionItem.log(`Performing action: ${this.action} for ${this.label}`);
		switch(this.action) {
		case 'build':
			this.buildFirmware();
			break;
		case 'debug':
			this.debugFirmware();
			break;
		case 'upload':
			this.uploadFirmware();
			break;
		case 'run':
			void this.runFirmware();
			break;
		case 'configure':
			this.configure();
			break;
		case 'clean':
			void this.runCleanTask();
			break;
		case 'distclean':
			void this.runDistcleanTask();
			break;
		}
	}

	private buildFirmware(): void {
		apActionItem.log(`build firmware for ${activeConfiguration?.definition?.configName}`);
		if (!activeConfiguration) {
			return;
		}
		// Execute the build task
		vscode.tasks.executeTask(activeConfiguration).then(taskExecution => {
			if (!taskExecution) {
				return;
			}

			// Create a task execution finished listener
			const disposable = vscode.tasks.onDidEndTaskProcess(e => {
				if (e.execution === taskExecution) {
					disposable.dispose();  // Clean up the listener

					if (e.exitCode === 0) {
						vscode.window.showInformationMessage(`Build successful for ${activeConfiguration?.definition?.configName}`);
					} else {
						vscode.window.showErrorMessage(`Build failed for ${activeConfiguration?.definition?.configName}`);
					}
				}
			});
		});

	}

	private async runCleanTask(): Promise<void> {
		await this.runPresetTask(presetCleanTask, 'Clean');
	}

	private async runDistcleanTask(): Promise<void> {
		await this.runPresetTask(presetDistcleanTask, 'Distclean');
	}

	private async runPresetTask(task: vscode.Task | undefined, label: string): Promise<void> {
		try {
			if (!task) {
				vscode.window.showErrorMessage(`${label} task is not set.`);
				return;
			}
			const execution = await vscode.tasks.executeTask(task);
			await new Promise<void>((resolve) => {
				const disposable = vscode.tasks.onDidEndTaskProcess((e) => {
					if (e.execution === execution) {
						disposable.dispose();
						if (e.exitCode === 0) {
							vscode.window.showInformationMessage(`${label} completed successfully`);
						} else {
							vscode.window.showErrorMessage(`${label} failed with exit code ${e.exitCode}`);
						}
						resolve();
					}
				});
			});
		} catch (error) {
			apActionItem.log(`Error running ${label}: ${error}`);
			vscode.window.showErrorMessage(`Failed to run ${label}: ${error}`);
		}
	}

	static createMatchingLaunchConfig(configName: string, configure: string, target: string, simVehicleCommand: string, board?: string): LaunchConfiguration | null {
		const workspaceRoot = vscode.workspace.workspaceFolders ? vscode.workspace.workspaceFolders[0].uri.fsPath : undefined;
		if (!workspaceRoot) {
			apActionItem.log('No workspace folder is open.');
			return null;
		}

		// Use VS Code configuration API to preserve existing launch configurations/comments
		const workspaceUri = vscode.Uri.file(workspaceRoot);
		const launchSettings = vscode.workspace.getConfiguration('launch', workspaceUri);
		const configurations = (launchSettings.get('configurations') as Array<LaunchConfiguration | Record<string, unknown>>) || [];

		const isSITL = configure.toLowerCase().startsWith('sitl');
		const launchConfigName = 'Launch Ardupilot';

		// Determine if this is a vehicle target that needs upload functionality
		const isVehicle = isVehicleTarget(target);

		// Set preLaunchTask based on target type
		let preLaunchTask: string | undefined;
		if (isVehicle && !isSITL) {
			// For hardware vehicle targets, depend on upload task (will be created separately)
			preLaunchTask = `${APTaskProvider.ardupilotTaskType}: ${configName}-upload`;
			apActionItem.log(`Vehicle target detected: ${target}, using upload task dependency`);
		} else if (isSITL) {
			// For SITL, depend on the build task to ensure binaries are up to date
			preLaunchTask = `${APTaskProvider.ardupilotTaskType}: ${configName}`;
			apActionItem.log(`SITL target detected: ${target}, using build task as preLaunchTask`);
		} else {
			// For non-vehicle targets (bootloaders, etc.), no preLaunchTask needed
			apActionItem.log(`Non-vehicle target detected: ${target}, no preLaunchTask needed`);
		}

		// Create standard launch configuration
		const newConfig: LaunchConfiguration = {
			name: launchConfigName,
			type: 'apLaunch',
			request: 'launch',
			target: target,
			...(preLaunchTask && { preLaunchTask }), // Only add preLaunchTask if defined
			isSITL: isSITL,
			...(simVehicleCommand && { simVehicleCommand }),
			...(!isSITL && board && { board }) // Add board field for hardware debugging
		};

		// Check if a similar configuration already exists
		const existingConfigIndex = configurations.findIndex((config): boolean => {
			const isObject = (val: unknown): val is Record<string, unknown> => typeof val === 'object' && val !== null;
			if (!isObject(config)) { return false; }
			const typeVal = config['type'];
			const nameVal = config['name'];
			return typeof typeVal === 'string' && typeof nameVal === 'string' && typeVal === 'apLaunch' && nameVal === launchConfigName;
		});

		// Update or insert only the "Launch Ardupilot" configuration, leave others untouched
		if (existingConfigIndex >= 0) {
			configurations[existingConfigIndex] = newConfig;
		} else {
			configurations.push(newConfig);
		}

		// Also update the task configuration with the simVehicleCommand
		if (isSITL && simVehicleCommand) {
			this.updateTaskWithSimVehicleCommand(configName, simVehicleCommand);
		}

		// Persist updated configurations via VS Code API if available
		if (typeof (launchSettings as unknown as { update?: unknown }).update === 'function') {
			launchSettings.update('configurations', configurations, vscode.ConfigurationTarget.Workspace).then(() => {
				apActionItem.log(`Updated launch configurations for ${configName}`);
			}, (error) => {
				apActionItem.log(`Error updating launch configurations: ${error}`);
			});
			const version = launchSettings.get<string>('version');
			if (!version) {
				launchSettings.update('version', '0.2.0', vscode.ConfigurationTarget.Workspace).then(() => {
					apActionItem.log('Set launch.json version to 0.2.0');
				}, (error) => {
					apActionItem.log(`Error setting launch.json version: ${error}`);
				});
			}
		}

		// Always ensure .vscode/launch.json exists and mirrors the configuration for compatibility/tests
		const launchPath = path.join(workspaceRoot, '.vscode', 'launch.json');
		interface LaunchConfigFile { version?: string; configurations?: Array<Record<string, unknown>> }
		let launchJson: LaunchConfigFile = { version: '0.2.0', configurations: [] };
		try {
			const vscodeDir = path.dirname(launchPath);
			if (!fs.existsSync(vscodeDir)) {
				fs.mkdirSync(vscodeDir, { recursive: true });
			}
			if (fs.existsSync(launchPath)) {
				try {
					launchJson = JSON.parse(fs.readFileSync(launchPath, 'utf8')) as LaunchConfigFile;
				} catch {
					launchJson = { version: '0.2.0', configurations: [] };
				}
			}
			if (!launchJson.version) {
				launchJson.version = '0.2.0';
			}
			if (!Array.isArray(launchJson.configurations)) {
				launchJson.configurations = [];
			}
			const cfgs = launchJson.configurations;
			const existingIdx = cfgs.findIndex(cfg => {
				const typeVal = cfg && typeof cfg === 'object' ? (cfg as Record<string, unknown>)['type'] : undefined;
				const nameVal = cfg && typeof cfg === 'object' ? (cfg as Record<string, unknown>)['name'] : undefined;
				return typeVal === 'apLaunch' && nameVal === launchConfigName;
			});
			if (existingIdx >= 0) {
				cfgs[existingIdx] = newConfig as unknown as Record<string, unknown>;
			} else {
				cfgs.push(newConfig as unknown as Record<string, unknown>);
			}
			fs.writeFileSync(launchPath, JSON.stringify(launchJson, null, 2), 'utf8');
		} catch (error) {
			apActionItem.log(`Error ensuring launch.json: ${error}`);
		}
		return newConfig;
	}

	/**
		 * Updates the task configuration with the simVehicleCommand
		 * @param configName The configuration name
		 * @param simVehicleCommand The simVehicleCommand to save
		 */
	static updateTaskWithSimVehicleCommand(configName: string, simVehicleCommand: string): void {
		const workspaceRoot = vscode.workspace.workspaceFolders ? vscode.workspace.workspaceFolders[0].uri.fsPath : undefined;
		if (!workspaceRoot) {
			apActionItem.log('No workspace folder is open.');
			return;
		}

		// Get the tasks configuration using the VS Code API
		const tasksConfig = vscode.workspace.getConfiguration('tasks', vscode.Uri.file(workspaceRoot));

		// Get current tasks array
		const tasks = tasksConfig.get('tasks') as Array<ArdupilotTaskDefinition> || [];
		if (!tasks || !Array.isArray(tasks)) {
			apActionItem.log('No tasks found in tasks.json');
			return;
		}

		// Find the task with the matching configName
		const taskIndex = tasks.findIndex((task: ArdupilotTaskDefinition) =>
			task.configName === configName &&
				task.type === 'ardupilot'
		);

		if (taskIndex >= 0) {
			// Update the task with the simVehicleCommand
			tasks[taskIndex].simVehicleCommand = simVehicleCommand;

			// Update the tasks configuration
			tasksConfig.update('tasks', tasks, vscode.ConfigurationTarget.Workspace).then(() => {
				apActionItem.log(`Updated simVehicleCommand for ${configName} in tasks.json`);
			}, (error) => {
				apActionItem.log(`Error updating tasks.json: ${error}`);
			});
		} else {
			apActionItem.log(`No task found for ${configName}`);
		}
	}

	private debugFirmware(): void {
		if (!activeConfiguration) {
			vscode.window.showErrorMessage('No active configuration selected');
			return;
		}
		// Launch active launch configuration
		if (activeLaunchConfig) {
			vscode.debug.startDebugging(undefined, activeLaunchConfig);
		}
	}

	private uploadFirmware(): void {
		apActionItem.log(`upload firmware for ${this.label}`);
		if (!activeConfiguration) {
			vscode.window.showErrorMessage('No active configuration selected');
			return;
		}
		if (activeUploadTask) {
			vscode.tasks.executeTask(activeUploadTask);
		} else {
			vscode.window.showErrorMessage('No upload task found');
		}
	}

	@FireAndForget({ apLog: apActionItem.logger, showErrorPopup: true })
	private async runFirmware(): Promise<void> {
		if (!activeConfiguration) {
			vscode.window.showErrorMessage('No active configuration selected');
			return;
		}

		const config = activeConfiguration.definition as ArdupilotTaskDefinition;

		// Check if this is an override configuration or if we have standard fields
		if (config.overrideEnabled) {
			vscode.window.showInformationMessage('Run is not supported for override configurations');
			return;
		}

		if (!config.configure) {
			vscode.window.showErrorMessage('Configuration is missing board information');
			return;
		}

		const isSITL = config.configure.toLowerCase().startsWith('sitl');

		if (!isSITL) {
			vscode.window.showInformationMessage('Run is only applicable for SITL configurations');
			return;
		}

		const workspaceRoot = vscode.workspace.workspaceFolders?.[0].uri.fsPath;
		if (!workspaceRoot) {
			vscode.window.showErrorMessage('No workspace folder is open');
			return;
		}

		// For SITL, run the simulation
		if (!config.target) {
			vscode.window.showErrorMessage('Configuration is missing target information');
			return;
		}

		const vehicleBaseType = config.target.replace('sitl-', '');

		// Get ArduPilot vehicle name for sim_vehicle.py -v argument (e.g., 'ArduCopter')
		let vehicleType = targetToVehicleType[vehicleBaseType] || vehicleBaseType;

		// Special handling for helicopter - use ArduCopter with -f heli
		let additionalArgs = '';
		if (vehicleBaseType === 'heli') {
			vehicleType = 'ArduCopter';
			// Only add -f heli if not already in the user's command
			const userCommand = config.simVehicleCommand || '';
			if (!userCommand.includes('-f ')) {
				additionalArgs = '-f heli';
			}
		}

		const simVehiclePath = path.join(workspaceRoot, 'Tools', 'autotest', 'sim_vehicle.py');

		if (!fs.existsSync(simVehiclePath)) {
			vscode.window.showErrorMessage('sim_vehicle.py not found. Please ensure ArduPilot is properly cloned.');
			return;
		}

		// Prompt user for additional runtime options
		const extraOptions = await vscode.window.showInputBox({
			prompt: 'Enter additional SITL options (optional)',
			placeHolder: 'e.g., -I1',
			value: '',
			ignoreFocusOut: true
		});

		// User cancelled the input dialog
		if (extraOptions === undefined) {
			return;
		}

		// Prepare environment variables using the shared method from APTaskProvider
		// This will set CC/CXX appropriately based on SITL vs non-SITL builds
		const terminalEnv = await APTaskProvider.prepareEnvironmentVariables(config);

		// Launch SITL using apTerminalMonitor with extra options in terminal name
		const terminalName = extraOptions.trim()
			? `ArduPilot Run SITL (${extraOptions.trim()})`
			: 'ArduPilot Run SITL';
		const sitlMonitor = new apTerminalMonitor(terminalName);
		await sitlMonitor.createTerminal({ env: terminalEnv });
		await sitlMonitor.runCommand(`cd ${ProgramUtils.quotePosixShellArgument(workspaceRoot)}`, { nonblocking: true });
		const pythonPath = await ProgramUtils.PYTHON();

		let simVehicleCommand = `${ProgramUtils.quotePosixShellArgument(pythonPath)} ${ProgramUtils.quotePosixShellArgument(simVehiclePath)} --no-rebuild -v ${vehicleType} ${additionalArgs} ${config.simVehicleCommand || ''} ${extraOptions}`;
		if (os.platform() === 'darwin') {
			simVehicleCommand = `DISPLAY=1 ${simVehicleCommand}`;
		}
		void sitlMonitor.runCommand(simVehicleCommand, { nonblocking: true });
		sitlMonitor.show();
	}

	private configure(): void {
		// Show quick current active configuration
		if (activeConfiguration && activeConfiguration.definition) {
			const def = activeConfiguration.definition as ArdupilotTaskDefinition;
			vscode.window.showInformationMessage(`Active configuration: ${def.configName}`);
		} else {
			vscode.window.showInformationMessage('No active configuration selected');
		}
	}
}

// Provider for the apActions tree view
export class apActionsProvider implements vscode.TreeDataProvider<apActionItem> {
	private _onDidChangeTreeData: vscode.EventEmitter<apActionItem | undefined> = new vscode.EventEmitter<apActionItem | undefined>();
	readonly onDidChangeTreeData: vscode.Event<apActionItem | undefined> = this._onDidChangeTreeData.event;
	private static logger = new apLog('apActionsProvider');
	private log = apActionsProvider.logger.log;
	private static isUtilityTask(task: vscode.Task): boolean {
		const name = (task.definition && (task.definition as ArdupilotTaskDefinition).configName) || task.name;
		return name === 'ardupilot-clean' || name === 'ardupilot-distclean';
	}

	public context: vscode.ExtensionContext;

	constructor(context: vscode.ExtensionContext) {
		this.context = context;
		this.log('apActionsProvider constructor');

		// Listen for task events to detect when tasks are started/ended
		vscode.tasks.onDidStartTask(e => {
			const taskDef = e.execution.task.definition;
			if (taskDef.type === 'ardupilot') {
				this.log(`Task started: ${taskDef.configName}`);
				setActiveConfiguration(e.execution.task);
				this.refresh();
			}
		});

		// Try to find a default active configuration
		this.loadDefaultActiveConfiguration().catch(err => {
			this.log(`Error loading default active configuration: ${err}`);
			vscode.window.showErrorMessage(`Error loading default active configuration: ${err.message ?? err}`);
		});
	}

	refresh(): void {
		this.log('Refreshing actions view');
		this._onDidChangeTreeData.fire(undefined);
	}

	getTreeItem(element: apActionItem): vscode.TreeItem {
		return element;
	}

	// Load the default active configuration from workspace settings or tasks
	private async loadDefaultActiveConfiguration(): Promise<void> {
		// Check if we have a saved active configuration
		const taskConfig = vscode.workspace.getConfiguration('ardupilot');
		const activeConfigName = taskConfig.get<string>('activeConfiguration');

		if (activeConfigName) {
			// Try to find this task
			const tasks = await vscode.tasks.fetchTasks();
			const arduPilotTasks = tasks.filter(task =>
				task.definition.type === 'ardupilot' && !apActionsProvider.isUtilityTask(task)
			);

			const matchingTask = arduPilotTasks.find(task =>
				task.definition.configName === activeConfigName
			);

			if (matchingTask) {
				setActiveConfiguration(matchingTask);
				this.log(`Loaded active configuration: ${activeConfigName}`);
				this.refresh();
				return;
			}
		}

		// If no saved configuration, try to use the first available configuration
		const tasks = await vscode.tasks.fetchTasks();
		const arduPilotTasks = tasks.filter(task =>
			task.definition.type === 'ardupilot' && !apActionsProvider.isUtilityTask(task)
		);

		if (arduPilotTasks.length > 0) {
			setActiveConfiguration(arduPilotTasks[0]);
			this.log(`Using default configuration: ${activeConfiguration?.definition.configName}`);
			this.refresh();
		}
	}

	getChildren(): Thenable<apActionItem[]> {
		this.log('Getting action items');

		const actionItems: apActionItem[] = [];

		// Add configuration item first
		let configLabel = 'Select Configuration';
		let configTooltip = 'Select an active build configuration';

		if (activeConfiguration) {
			const def = activeConfiguration.definition as ArdupilotTaskDefinition;
			configLabel = `Configuration: ${def.configName}`;
			configTooltip = `Active configuration: ${def.configName}`;
		}

		actionItems.push(new apActionItem(
			this,
			configLabel,
			vscode.TreeItemCollapsibleState.None,
			'configure',
			configTooltip
		));

		// Only add other actions if we have an active configuration
		if (activeConfiguration) {
			const def = activeConfiguration.definition as ArdupilotTaskDefinition;
			const isSITL = !def.overrideEnabled && def.configure && def.configure.toLowerCase().startsWith('sitl');

			// Add Build action (available for all configurations)
			actionItems.push(new apActionItem(
				this,
				'Build Firmware',
				vscode.TreeItemCollapsibleState.None,
				'build',
				`Build firmware for ${def.configName}`,
				activeConfiguration
			));

			// Only add Debug and Upload/Run actions for non-overridden configurations
			if (!def.overrideEnabled) {
				// Add Debug action
				actionItems.push(new apActionItem(
					this,
					'Debug',
					vscode.TreeItemCollapsibleState.None,
					'debug',
					`Debug firmware for ${def.configName}`,
					activeConfiguration
				));
				actionItems.push(new apActionItem(
					this,
					'Clean',
					vscode.TreeItemCollapsibleState.None,
					'clean',
					'Clean build artifacts'
				));

				// Add Upload action for hardware configurations or Run for SITL
				if (isSITL) {
					actionItems.push(new apActionItem(
						this,
						'Run SITL',
						vscode.TreeItemCollapsibleState.None,
						'run',
						`Run SITL simulation for ${def.target}`,
						activeConfiguration
					));
				} else {
					const boardName = def.configure || 'unknown board';
					actionItems.push(new apActionItem(
						this,
						'Upload to Board',
						vscode.TreeItemCollapsibleState.None,
						'upload',
						`Upload firmware to ${boardName}`,
						activeConfiguration
					));
				}
			}
		}

		// Add Distclean actions always (independent of activeConfiguration)
		actionItems.push(new apActionItem(
			this,
			'Distclean',
			vscode.TreeItemCollapsibleState.None,
			'distclean',
			'Full clean of ArduPilot build outputs'
		));

		return Promise.resolve(actionItems);
	}
}
