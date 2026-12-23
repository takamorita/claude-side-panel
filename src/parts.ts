import type * as vscode from 'vscode';

export type Part = 'charts' | 'mermaid';
export type LoadPart = (part: Part) => string;

/** Sends a part when the UI first shows a diagram or chart. Returns true if the message was handled. */
export function sendPart(webview: vscode.Webview, loadPart: LoadPart, message: { type: string; part?: unknown }): boolean {
  if (message.type !== 'needPart') return false;
  if (message.part === 'charts' || message.part === 'mermaid') {
    void webview.postMessage({ type: 'part', part: message.part, source: loadPart(message.part) });
  }
  return true;
}
