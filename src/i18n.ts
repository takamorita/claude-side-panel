import * as vscode from 'vscode';

/** The UI language: Japanese if VSCode's display language is Japanese, otherwise English. */
export const language = (): 'ja' | 'en' => ((vscode.env?.language ?? 'ja').startsWith('ja') ? 'ja' : 'en');

export const t = (ja: string, en: string): string => (language() === 'ja' ? ja : en);
