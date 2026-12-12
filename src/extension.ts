import * as vscode from 'vscode';
import { AgyChatViewProvider } from './agy/AgyChatViewProvider';

/**
 * Antigravity — a docked Gemini chat panel backed by the `agy` CLI.
 *
 * `agy` authenticates through Google AI Pro (the tier the plain gemini CLI's
 * personal login can no longer reach) and streams `agy -p` output token-by-
 * token, which the panel renders live.
 */
export function activate(context: vscode.ExtensionContext): void {
    const provider = new AgyChatViewProvider(context);

    context.subscriptions.push(
        vscode.window.registerWebviewViewProvider(
            AgyChatViewProvider.viewId,
            provider,
            { webviewOptions: { retainContextWhenHidden: true } }
        ),

        vscode.commands.registerCommand('antigravity.addSelectionToChat', async () => {
            const editor = vscode.window.activeTextEditor;
            if (!editor) {
                vscode.window.showInformationMessage('Antigravity: open a file and select some code first.');
                return;
            }
            const hasSelection = editor.selections.some((s) => !s.isEmpty);
            if (!hasSelection) {
                vscode.window.showInformationMessage('Antigravity: nothing selected.');
                return;
            }
            await provider.addEditorSelections(editor);
        }),

        vscode.commands.registerCommand('antigravity.askAboutSelection', async () => {
            const editor = vscode.window.activeTextEditor;
            if (!editor) {
                vscode.window.showInformationMessage('Antigravity: open a file and select some code first.');
                return;
            }
            const hasSelection = editor.selections.some((s) => !s.isEmpty);
            if (!hasSelection) {
                vscode.window.showInformationMessage('Antigravity: nothing selected.');
                return;
            }
            await provider.addEditorSelections(editor);
        }),

        vscode.commands.registerCommand('antigravity.newSession', () => provider.newSession()),

        vscode.commands.registerCommand('antigravity.addFileToChat', async (uri?: vscode.Uri) => {
            const fileUri = uri || vscode.window.activeTextEditor?.document.uri;
            if (!fileUri) {
                vscode.window.showInformationMessage('Antigravity: no file selected.');
                return;
            }
            await provider.addFileContext(fileUri);
        }),

        vscode.commands.registerCommand('antigravity.addFolderToChat', async (uri?: vscode.Uri) => {
            if (!uri) {
                vscode.window.showInformationMessage('Antigravity: no folder selected.');
                return;
            }
            await provider.addFolderContext(uri);
        }),
    );
}

export function deactivate(): void {
    /* the webview provider disposes with the subscription */
}
