import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { activeScopeUri } from '../commands/commandUtils';
import type { ResolvedCvarEntry } from '../core/schemaMerge';
import type { LoadedSchemaPack } from '../core/schemaTypes';
import { isBundledBaseSchemaPath } from '../storage/bundledSchemas';
import type { SchemaStorage } from '../storage/schemaStorage';
import { getSchemaStack, updateSchemaStack } from '../storage/workspaceConfig';
import { escapeHtml, markdownToHtml } from './markdown';
import {
  isSupportedWorkbenchMessage,
  WORKBENCH_RUN_COMMANDS,
  type WorkbenchMessage,
  type WorkbenchResult,
  type WorkbenchView
} from './workbenchMessages';

export interface WorkbenchController {
  focusWorkbench(view?: WorkbenchView): Promise<void>;
  setWorkbenchResult(result: WorkbenchResult): void;
  refreshWorkbench(): void;
}

interface WorkbenchState {
  activeView: WorkbenchView;
  cvarQuery: string;
  selectedScopeKey: string;
  result?: WorkbenchResult;
}

interface WorkbenchCvarResult {
  name: string;
  meta: string;
  help?: string;
}

const MAX_CVAR_SEARCH_QUERY_LENGTH = 1000;

export class IniTweakLabViewProvider implements vscode.WebviewViewProvider, WorkbenchController {
  static readonly viewType = 'iniTweakLab.panel';

  private readonly state: WorkbenchState = {
    activeView: 'overview',
    cvarQuery: '',
    selectedScopeKey: 'active'
  };
  private webviewView?: vscode.WebviewView;

  constructor(private readonly storage: SchemaStorage) {}

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.storage.outputChannel().appendLine(`Workbench webview resolved: ${IniTweakLabViewProvider.viewType}`);
    console.info(`Workbench webview resolved: ${IniTweakLabViewProvider.viewType}`);
    this.webviewView = webviewView;
    webviewView.webview.options = { enableScripts: true, localResourceRoots: [] };
    const disposables: vscode.Disposable[] = [];
    disposables.push(
      webviewView.webview.onDidReceiveMessage((message: unknown) => {
        if (!isSupportedWorkbenchMessage(message)) {
          this.storage.outputChannel().appendLine(`Ignored unsupported Workbench message: ${safeSerializeMessage(message)}`);
          return;
        }
        this.handleMessage(message).catch((error: unknown) => {
          const detail = error instanceof Error ? error.message : String(error);
          this.storage.outputChannel().appendLine(`Error handling Workbench message ${safeSerializeMessage(message)}: ${detail}`);
        });
      })
    );
    const refresh = (): void => this.refreshWorkbench();
    refresh();
    disposables.push(this.storage.onDidChange(refresh));
    disposables.push(vscode.window.onDidChangeActiveTextEditor(refresh));
    disposables.push(vscode.workspace.onDidGrantWorkspaceTrust(refresh));
    disposables.push(
      webviewView.onDidDispose(() => {
        this.webviewView = undefined;
        while (disposables.length > 0) {
          disposables.pop()?.dispose();
        }
      })
    );
  }

  async focusWorkbench(view: WorkbenchView = 'overview'): Promise<void> {
    this.state.activeView = view;
    this.refreshWorkbench();
    await vscode.commands.executeCommand(`${IniTweakLabViewProvider.viewType}.focus`);
    this.storage.outputChannel().appendLine(`Workbench focus requested: ${view}`);
  }

  setWorkbenchResult(result: WorkbenchResult): void {
    this.state.result = result;
    this.state.activeView = result.kind === 'error' ? 'actions' : result.kind;
    this.refreshWorkbench();
  }

  refreshWorkbench(): void {
    if (!this.webviewView) return;
    this.webviewView.webview.html = this.render();
  }

  private async postCvarResults(): Promise<void> {
    if (!this.webviewView) return;
    const cvarResults = (await this.storage.ensureLoadedFor(this.selectedScopeUri())).search(this.state.cvarQuery, 100);
    void this.webviewView.webview.postMessage({
      command: 'replaceCvarResults',
      results: cvarResults.map(toWorkbenchCvarResult)
    });
  }

  private async handleMessage(message: WorkbenchMessage): Promise<void> {
    switch (message.command) {
      case 'setView':
        this.state.activeView = message.view;
        this.refreshWorkbench();
        return;
      case 'selectScope':
        this.state.selectedScopeKey = message.scopeKey;
        await this.storage.ensureLoadedFor(this.selectedScopeUri());
        this.refreshWorkbench();
        return;
      case 'selectEngineVersion':
        await this.selectEngineVersion(message.engineVersion);
        return;
      case 'searchCvars':
        this.state.cvarQuery = (message.query ?? '').slice(0, MAX_CVAR_SEARCH_QUERY_LENGTH);
        this.state.activeView = 'cvars';
        await this.postCvarResults();
        return;
      case 'insertCvar':
        await this.insertCvar(message.name);
        return;
      case 'generateReport':
        await vscode.commands.executeCommand('iniTweakLab.generateTweakReport');
        return;
      case 'showDiff':
        await vscode.commands.executeCommand('iniTweakLab.diffSchemaPacks', this.selectedScopeUri());
        return;
      case 'explainSelection':
        await vscode.commands.executeCommand('iniTweakLab.explainSelectedSetting');
        return;
      case 'runCommand':
        if (WORKBENCH_RUN_COMMANDS.has(message.extensionCommand)) {
          await vscode.commands.executeCommand(message.extensionCommand);
        }
        return;
    }
  }

  private async selectEngineVersion(engineVersion: string | undefined): Promise<void> {
    if (!engineVersion) return;
    if (!vscode.workspace.isTrusted) {
      this.setWorkbenchResult({
        kind: 'error',
        title: 'Workspace trust required',
        markdown: 'Trust this workspace to update the active schema stack.'
      });
      return;
    }
    const selected = this.storage.bundledBaseSchemas().find((schema) => schema.engineVersion === engineVersion);
    if (!selected) return;
    const scope = this.selectedScopeUri();
    const currentStack = getSchemaStack(scope);
    const withoutBundledBase = currentStack.filter((item) => !isBundledBaseSchemaPath(item));
    await updateSchemaStack([...withoutBundledBase, selected.relativePath], scope);
    await this.storage.reload(scope);
    this.state.activeView = 'schemaStack';
    this.refreshWorkbench();
  }

  private async insertCvar(name: string): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      this.setWorkbenchResult({
        kind: 'error',
        title: 'No active editor',
        markdown: `Open an INI file before inserting \`${name}\`.`
      });
      return;
    }
    const entry = (await this.storage.ensureLoadedFor(this.selectedScopeUri() ?? editor.document.uri)).lookup(name);
    const snippet = new vscode.SnippetString();
    snippet.appendText(`${name}=`);
    if (entry?.entry.defaultValue !== undefined) {
      snippet.appendText(entry.entry.defaultValue);
    } else {
      snippet.appendTabstop(1);
    }
    await editor.insertSnippet(snippet);
  }

  private render(): string {
    const nonce = getNonce();
    const scope = this.selectedScopeUri();
    this.ensureScopeLoading(scope);
    const registry = this.storage.registryFor(scope);
    const packs = registry.getPacks().sort((a, b) => b.priority - a.priority);
    const activeBase = packs.find((pack) => /^ue\d+\.\d+-base$/i.test(pack.pack.id));
    const cvarCount = registry.all().length;
    const activeScope = this.scopeLabel(scope);
    const query = this.state.cvarQuery;
    const cvarResults = registry.search(query, 100);
    const trusted = vscode.workspace.isTrusted;
    return `<!doctype html>
<html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<style nonce="${nonce}">
:root{color-scheme:dark light}
body{font-family:var(--vscode-font-family);font-size:12px;margin:0;color:var(--vscode-foreground);background:var(--vscode-sideBar-background)}
button,input,select{font:inherit}
.shell{display:flex;flex-direction:column;min-height:100vh}
.tabs{display:flex;gap:2px;overflow:auto;border-bottom:1px solid var(--vscode-panel-border);background:var(--vscode-sideBarSectionHeader-background)}
.tab{border:0;border-radius:0;padding:8px 10px;background:transparent;color:var(--vscode-descriptionForeground);cursor:pointer;white-space:nowrap}
.tab:hover,.tab:focus{background:var(--vscode-list-hoverBackground);color:var(--vscode-foreground);outline:1px solid var(--vscode-focusBorder);outline-offset:-1px}
.tab.active{background:var(--vscode-list-activeSelectionBackground);color:var(--vscode-list-activeSelectionForeground)}
main{padding:12px;display:flex;flex-direction:column;gap:12px}
.scopebar{display:grid;grid-template-columns:1fr;gap:6px;border-bottom:1px solid var(--vscode-panel-border);padding:8px 12px;background:var(--vscode-sideBar-background)}
.scopebar label{display:grid;gap:3px}.scopebar select{min-width:0;border:1px solid var(--vscode-dropdown-border,var(--vscode-panel-border));background:var(--vscode-dropdown-background);color:var(--vscode-dropdown-foreground);padding:5px}
.trust{color:var(--vscode-descriptionForeground)}
.trust.restricted{color:var(--vscode-testing-iconFailed)}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(110px,1fr));gap:8px}
.stat,.empty,.result,.section{border:1px solid var(--vscode-panel-border);background:var(--vscode-editor-background);border-radius:6px;padding:10px}
.stat strong,.eyebrow{display:block;font-size:10px;text-transform:uppercase;letter-spacing:.04em;color:var(--vscode-descriptionForeground);margin-bottom:4px}
.stat span{font-size:15px;font-variant-numeric:tabular-nums}
h1,h2{margin:0 0 8px}h1{font-size:16px}h2{font-size:13px}.muted{color:var(--vscode-descriptionForeground)}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px}.actions{display:grid;grid-template-columns:1fr;gap:6px}
.button{border:0;border-radius:4px;padding:8px;text-align:left;background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground);cursor:pointer}
.button[disabled]{opacity:.55;cursor:not-allowed}
.button:hover,.button:focus{background:var(--vscode-button-secondaryHoverBackground);outline:1px solid var(--vscode-focusBorder);outline-offset:1px}.button.primary{background:var(--vscode-button-background);color:var(--vscode-button-foreground)}
table{width:100%;border-collapse:collapse;font-size:11px}td,th{border:1px solid var(--vscode-panel-border);padding:5px;text-align:left;vertical-align:top}code,pre{font-family:var(--vscode-editor-font-family)}
.search{display:flex;gap:6px}.search input{min-width:0;flex:1;border:1px solid var(--vscode-input-border,var(--vscode-panel-border));background:var(--vscode-input-background);color:var(--vscode-input-foreground);padding:7px;border-radius:4px}
.results{display:grid;gap:6px}.cvar{border:1px solid var(--vscode-panel-border);border-radius:6px;padding:8px;background:var(--vscode-editor-background)}.cvar header{display:flex;gap:8px;align-items:flex-start;justify-content:space-between}
.meta{color:var(--vscode-descriptionForeground);font-size:11px}.markdown{white-space:normal}.markdown pre{white-space:pre-wrap}.markdown li{margin-bottom:3px}
</style></head><body>
<div class="shell">
${this.renderTabs()}
${this.renderScopeSelector(scope, trusted)}
<main>
${this.renderStats(activeBase?.pack.displayName ?? 'None selected', activeScope, cvarCount)}
${this.renderActiveView(packs, cvarResults)}
</main>
</div>
<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
document.querySelectorAll('[data-view]').forEach((button) => {
  button.addEventListener('click', () => vscode.postMessage({ command: 'setView', view: button.dataset.view }));
});
const scopeSelect = document.querySelector('[data-scope-select]');
if (scopeSelect) {
  scopeSelect.addEventListener('change', () => vscode.postMessage({ command: 'selectScope', scopeKey: scopeSelect.value }));
}
document.addEventListener('click', (event) => {
  const button = event.target.closest('button');
  if (!button) return;
  if (button.disabled) return;
  if (button.dataset.engineVersion) {
    vscode.postMessage({ command: 'selectEngineVersion', engineVersion: button.dataset.engineVersion });
    return;
  }
  if (button.dataset.insertCvar) {
    vscode.postMessage({ command: 'insertCvar', name: button.dataset.insertCvar });
    return;
  }
  if (button.dataset.runCommand) {
    vscode.postMessage({ command: 'runCommand', extensionCommand: button.dataset.runCommand });
    return;
  }
  if (button.dataset.workbenchCommand) {
    vscode.postMessage({ command: button.dataset.workbenchCommand });
  }
});
const search = document.querySelector('[data-cvar-search]');
if (search) {
  search.addEventListener('input', () => vscode.postMessage({ command: 'searchCvars', query: search.value }));
}
window.addEventListener('message', (event) => {
  if (event.data?.command !== 'replaceCvarResults') return;
  const results = document.querySelector('[data-cvar-results]');
  if (!results || !Array.isArray(event.data.results)) return;
  if (event.data.results.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = 'No matching CVars in the active schema.';
    results.replaceChildren(empty);
    return;
  }
  results.replaceChildren(...event.data.results.map((entry) => {
    const article = document.createElement('article');
    article.className = 'cvar';
    const header = document.createElement('header');
    const body = document.createElement('div');
    const name = document.createElement('code');
    name.textContent = entry.name;
    const meta = document.createElement('div');
    meta.className = 'meta';
    meta.textContent = entry.meta || '';
    body.append(name, meta);
    const insert = document.createElement('button');
    insert.className = 'button';
    insert.dataset.insertCvar = entry.name;
    insert.type = 'button';
    insert.textContent = 'Insert';
    header.append(body, insert);
    article.append(header);
    if (entry.help) {
      const help = document.createElement('p');
      help.textContent = entry.help;
      article.append(help);
    }
    return article;
  }));
});
</script>
</body></html>`;
  }

  private renderTabs(): string {
    const tabs: Array<[WorkbenchView, string]> = [
      ['overview', 'Overview'],
      ['cvars', 'CVars'],
      ['schemaStack', 'Schema Stack'],
      ['report', 'Report'],
      ['diff', 'Diff'],
      ['explain', 'Explain'],
      ['actions', 'Actions']
    ];
    return `<nav class="tabs" aria-label="Workbench views">${tabs
      .map(
        ([view, label]) =>
          `<button class="tab ${this.state.activeView === view ? 'active' : ''}" data-view="${view}" type="button">${label}</button>`
      )
      .join('')}</nav>`;
  }

  private renderScopeSelector(scope: vscode.Uri | undefined, trusted: boolean): string {
    const options = this.scopeOptions();
    const selected = options.some((option) => option.key === this.state.selectedScopeKey)
      ? this.state.selectedScopeKey
      : 'active';
    const trustText = trusted ? 'Trusted workspace' : 'Restricted Mode - read-only';
    const optionHtml = options
      .map(
        (option) =>
          '<option value="' +
          escapeHtml(option.key) +
          '"' +
          (option.key === selected ? ' selected' : '') +
          '>' +
          escapeHtml(option.label) +
          '</option>'
      )
      .join('');
    return [
      '<section class="scopebar" aria-label="Workbench scope">',
      '<label><span class="eyebrow">Scope</span><select data-scope-select>',
      optionHtml,
      '</select></label>',
      '<div class="trust ' + (trusted ? '' : 'restricted') + '">' + escapeHtml(trustText) + ' - ' + escapeHtml(this.scopeLabel(scope)) + '</div>',
      '</section>'
    ].join('');
  }

  private renderStats(baseSchema: string, activeScope: string, cvarCount: number): string {
    return `<section class="stats" aria-label="Active schema summary">
<div class="stat"><strong>Base schema</strong><span>${escapeHtml(baseSchema)}</span></div>
<div class="stat"><strong>Scope</strong><span>${escapeHtml(activeScope)}</span></div>
<div class="stat"><strong>Active CVars</strong><span>${cvarCount}</span></div>
</section>`;
  }

  private renderActiveView(packs: LoadedSchemaPack[], cvarResults: ResolvedCvarEntry[]): string {
    switch (this.state.activeView) {
      case 'cvars':
        return this.renderCvars(cvarResults);
      case 'schemaStack':
        return this.renderSchemaStack(packs);
      case 'report':
      case 'diff':
      case 'explain':
        return this.renderResult(this.state.activeView);
      case 'actions':
        return this.renderActions();
      default:
        return this.renderOverview(packs, cvarResults);
    }
  }

  private renderOverview(packs: LoadedSchemaPack[], cvarResults: ResolvedCvarEntry[]): string {
    return `<section class="section">
<h1>INI Tweak Lab Workbench</h1>
<p class="muted">Schema inspection, CVar search, reports, and command shortcuts are available in this single panel.</p>
<div class="grid">
  <button class="button primary" data-view="cvars" type="button">Search active CVars</button>
  <button class="button" data-view="schemaStack" type="button">Inspect schema stack</button>
  <button class="button" data-workbench-command="generateReport" type="button">Generate current-file report</button>
  <button class="button" data-workbench-command="explainSelection" type="button">Explain selected setting</button>
</div>
</section>
${this.renderSchemaStack(packs, true)}
${this.renderCvars(cvarResults.slice(0, 12), true)}`;
  }

  private renderSchemaStack(packs: LoadedSchemaPack[], compact = false): string {
    const bundled = this.storage.bundledBaseSchemas();
    const activeEngineVersion = packs.find((pack) => /^ue\d+\.\d+-base$/i.test(pack.pack.id))?.pack.target?.engineVersion;
    const trustAttrs = vscode.workspace.isTrusted ? '' : ' disabled aria-disabled="true" title="Trust this workspace to update schema settings"';
    const versionButtons = bundled
      .map((schema) => {
        const active = schema.engineVersion === activeEngineVersion;
        return (
          '<button class="button ' +
          (active ? 'primary' : '') +
          '" data-engine-version="' +
          escapeHtml(schema.engineVersion) +
          '" type="button"' +
          trustAttrs +
          '>UE ' +
          escapeHtml(schema.engineVersion) +
          (active ? ' - active' : '') +
          '</button>'
        );
      })
      .join('');
    const rows = packs
      .map(
        (pack) =>
          '<tr><td>' +
          escapeHtml(pack.role) +
          '</td><td>' +
          escapeHtml(pack.pack.displayName) +
          '</td><td>' +
          Object.keys(pack.pack.cvars).length +
          '</td><td><code>' +
          escapeHtml(pack.path) +
          '</code></td></tr>'
      )
      .join('');
    return `<section class="section">
<h2>${compact ? 'Schema stack' : 'Active schema stack'}</h2>
<div class="grid">${versionButtons || '<div class="empty">No bundled Unreal Engine base schemas were found.</div>'}</div>
${packs.length ? `<table><thead><tr><th>Role</th><th>Name</th><th>CVars</th><th>Path</th></tr></thead><tbody>${rows}</tbody></table>` : '<div class="empty">No schemas are loaded. Select a bundled Unreal Engine version or import a schema.</div>'}
</section>`;
  }

  private renderCvars(cvarResults: ResolvedCvarEntry[], compact = false): string {
    return `<section class="section">
<h2>${compact ? 'CVar search' : 'Search active CVars'}</h2>
<label class="search"><span class="eyebrow">Search</span><input data-cvar-search value="${escapeHtml(this.state.cvarQuery)}" placeholder="Name, help text, category, type, default, flag" /></label>
<div class="results" data-cvar-results>${this.renderCvarResults(cvarResults)}</div>
</section>`;
  }

  private renderCvarResults(cvarResults: ResolvedCvarEntry[]): string {
    return cvarResults.length ? cvarResults.map((entry) => renderCvar(entry)).join('') : '<div class="empty">No matching CVars in the active schema.</div>';
  }

  private renderResult(view: WorkbenchResult['kind']): string {
    const resultActions: Record<WorkbenchResult['kind'], string> = {
      report: '<button class="button primary" data-workbench-command="generateReport" type="button">Generate report for active file</button>',
      diff: '<button class="button primary" data-workbench-command="showDiff" type="button">Choose schema packs to diff</button>',
      explain: '<button class="button primary" data-workbench-command="explainSelection" type="button">Explain selected INI setting</button>',
      error: ''
    };
    const action = resultActions[view];
    if (!this.state.result || this.state.result.kind !== view) {
      return `<section class="empty"><h2>No ${view} yet</h2>${action}</section>`;
    }
    return `<section class="result">${action}<h1>${escapeHtml(this.state.result.title)}</h1><div class="markdown">${markdownToHtml(this.state.result.markdown)}</div></section>`;
  }

  private renderActions(): string {
    const result = this.state.result?.kind === 'error' ? this.renderResult('error') : '';
    const trustAttrs = vscode.workspace.isTrusted ? '' : ' disabled aria-disabled="true" title="Trust this workspace to write schema files or settings"';
    return (
      result +
      '<section class="section"><h2>Commands</h2><div class="actions">' +
      '<button class="button" data-run-command="iniTweakLab.validateCurrentFile" type="button">Validate current file</button>' +
      '<button class="button" data-run-command="iniTweakLab.importCvarDump" type="button"' +
      trustAttrs +
      '>Import CVar dump</button>' +
      '<button class="button" data-run-command="iniTweakLab.importSchemaFile" type="button"' +
      trustAttrs +
      '>Import schema file</button>' +
      '<button class="button" data-run-command="iniTweakLab.createWorkspaceSchema" type="button"' +
      trustAttrs +
      '>Create workspace schema</button>' +
      '<button class="button" data-run-command="iniTweakLab.generateUnrealRendererBlock" type="button">Generate renderer block</button>' +
      '<button class="button" data-run-command="iniTweakLab.sortCurrentSection" type="button">Sort current section</button>' +
      '<button class="button" data-run-command="iniTweakLab.commentOutSelectedTweaks" type="button">Comment selected tweaks</button>' +
      '</div></section>'
    );
  }

  private selectedScopeUri(): vscode.Uri | undefined {
    if (this.state.selectedScopeKey.startsWith('workspace:')) {
      const index = Number(this.state.selectedScopeKey.slice('workspace:'.length));
      return vscode.workspace.workspaceFolders?.[index]?.uri ?? activeScopeUri();
    }
    if (this.state.selectedScopeKey === 'document') {
      return vscode.window.activeTextEditor?.document.uri ?? activeScopeUri();
    }
    return activeScopeUri();
  }

  private scopeOptions(): Array<{ key: string; label: string }> {
    const options: Array<{ key: string; label: string }> = [{ key: 'active', label: 'Active editor scope' }];
    for (const [index, folder] of (vscode.workspace.workspaceFolders ?? []).entries()) {
      options.push({ key: `workspace:${index}`, label: folder.name });
    }
    const activeDocument = vscode.window.activeTextEditor?.document.uri;
    if (activeDocument && !vscode.workspace.getWorkspaceFolder(activeDocument)) {
      options.push({ key: 'document', label: activeDocument.fsPath || activeDocument.toString() });
    }
    return options;
  }

  private scopeLabel(scope: vscode.Uri | undefined): string {
    if (!scope) return 'Workspace';
    return vscode.workspace.getWorkspaceFolder(scope)?.name ?? scope.fsPath;
  }

  private ensureScopeLoading(scope: vscode.Uri | undefined): void {
    if (this.storage.isLoadedFor(scope)) return;
    void this.storage.ensureLoadedFor(scope).then(() => this.refreshWorkbench());
  }
}

function renderCvar(entry: ResolvedCvarEntry): string {
  const result = toWorkbenchCvarResult(entry);
  return `<article class="cvar"><header><div><code>${escapeHtml(result.name)}</code><div class="meta">${escapeHtml(result.meta)}</div></div><button class="button" data-insert-cvar="${escapeHtml(result.name)}" type="button">Insert</button></header>${result.help ? `<p>${escapeHtml(result.help)}</p>` : ''}</article>`;
}

function toWorkbenchCvarResult(entry: ResolvedCvarEntry): WorkbenchCvarResult {
  return {
    name: entry.name,
    meta: [
      entry.entry.type,
      entry.entry.defaultValue ? `default ${entry.entry.defaultValue}` : undefined,
      entry.entry.currentValue ? `current ${entry.entry.currentValue}` : undefined,
      entry.entry.category
    ]
      .filter(Boolean)
      .join(' | '),
    help: entry.entry.help
  };
}

function getNonce(): string {
  return randomBytes(16).toString('base64url');
}

function safeSerializeMessage(message: unknown): string {
  try {
    return JSON.stringify(message) ?? '<unserializable>';
  } catch {
    return '<unserializable>';
  }
}
