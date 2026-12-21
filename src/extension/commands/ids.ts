// Command ids (AFD-41): `afd.<area>.<verb>`, titled with the glossary's words
// (docs/guide/reference/glossary.md). The ids before 0.25 ran as hidden aliases through 0.27 and
// are gone since 0.28.

export const CMD = {
  newFlow: 'afd.flow.new',
  checkFlow: 'afd.flow.check',
  completeIds: 'afd.flow.completeIds',
  upgradeFormat: 'afd.flow.upgradeFormat',
  insertShared: 'afd.flow.insertShared',
  saveToLibrary: 'afd.flow.saveToLibrary',
  updateShared: 'afd.flow.updateShared',
  unlinkShared: 'afd.flow.unlinkShared',
  /** AFD-293: Expand into Subflow on a role step, or Update Expanded Role; from the designer. */
  expandRole: 'afd.flow.expandRole',
  /** AFD-447: a role folder (Explorer, palette) or a role step's role, as a flow of its own. */
  openRoleAsFlow: 'afd.role.openAsFlow',
  /** The Problems panel's quick fix on a warning (AFD-51); not in the Command Palette. */
  acceptProblem: 'afd.flow.acceptProblem',
  /** AFD-378: the quick fix on a flow that shares its ID with another; not in the Command Palette. */
  newFlowIds: 'afd.flow.newIds',
  useFact: 'afd.flow.useFact',
  openInTextEditor: 'afd.flow.openInTextEditor',
  generateCode: 'afd.code.generate',
  tidyUp: 'afd.canvas.tidyUp',
  copyNodes: 'afd.edit.copy',
  pasteNodes: 'afd.edit.paste',
  runSkeleton: 'afd.run.skeleton',
  runReal: 'afd.run.real',
  /** AFD-82: the designer's Run and Ctrl+F5: its launch dialog; not in the Command Palette. */
  runLaunch: 'afd.run.launch',
  /** AFD-82: Run in a launch dialog, with its single-use token; not in the Command Palette. */
  runLaunched: 'afd.run.launched',
  /** AFD-244: a skeleton run from a step on, or of one step; from the designer's menus only. */
  runPartial: 'afd.run.partial',
  stopRun: 'afd.run.stop',
  /** AFD-346: Run Step by Step: the launch dialog with Step by step chosen. */
  runStepByStep: 'afd.run.stepByStep',
  /** AFD-346: Step (F10), Continue (F5), Pause (F6) for the step-by-step run going. */
  stepNext: 'afd.run.step',
  stepContinue: 'afd.run.continue',
  stepPause: 'afd.run.pause',
  /** AFD-346: a pause point on a step, set or taken away (the designer's node menu). */
  togglePausePoint: 'afd.run.togglePausePoint',
  /** AFD-371: a pause point's settings (Edit Pause Point… on the canvas). */
  setPausePoint: 'afd.run.setPausePoint',
  /** AFD-372: which failures pause a flow's debug runs (Edit Pause Point… on the canvas). */
  setFailureFilters: 'afd.run.setFailureFilters',
  /** ADR-0040 (AFD-369): Debug Flow: the launch dialog for a debug run, then VS Code's debugger. */
  runDebug: 'afd.run.debug',
  /** AFD-372: Retry at a failure pause of a debug run (the step runs again on the failed hosts). */
  debugRetry: 'afd.debug.retry',
  runScenarios: 'afd.run.scenarios',
  copyScenarioRunner: 'afd.run.copyScenarioRunner',
  setupFlowMerging: 'afd.flow.setupMerging',
  showAudit: 'afd.run.showAudit',
  importPlaybooks: 'afd.import.playbooks',
  reimport: 'afd.import.reimport',
  importAwx: 'afd.import.awx',
  exportDrawio: 'afd.export.drawio',
  exportImage: 'afd.export.image',
  rebuildCatalog: 'afd.catalog.rebuild',
  awxLaunch: 'afd.awx.launch',
  awxSetupTemplate: 'afd.awx.setupTemplate',
  awxSetToken: 'afd.awx.setToken',
  awxClearToken: 'afd.awx.clearToken',
  runnerLaunch: 'afd.runner.launch',
  runnerDebug: 'afd.runner.debug',
  runnerSetToken: 'afd.runner.setToken',
  runnerClearToken: 'afd.runner.clearToken',
  /** AFD-301: connect the folder to Ansible Flow Server, the server button's menu, disconnect. */
  runnerConnect: 'afd.runner.connect',
  runnerServer: 'afd.runner.server',
  flowHistory: 'afd.flow.history',
  historyFilter: 'afd.history.filter',
  historyClearFilter: 'afd.history.clearFilter',
  historyRefresh: 'afd.history.refresh',
  historyMore: 'afd.history.more',
  historyOpenFile: 'afd.history.openFile',
  historyCopyHash: 'afd.history.copyHash',
  runnerDisconnect: 'afd.runner.disconnect',
  runnerChangeProject: 'afd.runner.changeProject',
  /** AFD-302: the folder gets the project's flows (a git copy of the project). */
  runnerGetFlows: 'afd.runner.getFlows',
  runnerSetUpGit: 'afd.runner.setUpGit',
  /** Internal: a designer's approval decision, and a host's output, for a run on the server. */
  runnerDecide: 'afd.runner.decide',
  runnerHostOutput: 'afd.runner.hostOutput',
  setupAi: 'afd.ai.setup',
  removeAi: 'afd.ai.remove',
  diagnoseAi: 'afd.ai.diagnose',
  setUpEnvironment: 'afd.environment.setup',
  copyFileToHost: 'afd.environment.copyFile',
  switchEnvironment: 'afd.environment.switch',
  switchInventory: 'afd.inventory.switch',
  openGuide: 'afd.help.openGuide',
  getStarted: 'afd.help.getStarted',
  openSample: 'afd.help.openSample',
  /** AFD-201: the feedback form, and GitHub's issue chooser. */
  sendFeedback: 'afd.help.feedback',
  reportIssue: 'afd.help.reportIssue',
} as const;
