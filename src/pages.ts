import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { filePage, PAGE_EXTENSIONS } from './filepage';
import { t } from './i18n';
import { plain } from './plain';
import type { HtmlPane } from './protocol';

const SCHEME = 'claude-side-panel';
const FILE_PREFIX = 'file/';

/** The key of the page for a file the user chose */
export const fileKey = (file: string) => FILE_PREFIX + file;

/** Reads from the file every time, so reopening shows the new content */
export function readFilePage(key: string): HtmlPane | undefined {
  if (!key.startsWith(FILE_PREFIX)) return undefined;
  const file = key.slice(FILE_PREFIX.length);
  return { id: file, title: path.basename(file), html: filePage(file) };
}

/** The target of "Show file". When right-clicked in the Explorer, that file. */
export async function pickFile(uri: unknown): Promise<string | undefined> {
  const given = (uri as vscode.Uri | undefined)?.fsPath;
  if (given) return given;
  const picked = await vscode.window.showOpenDialog({
    openLabel: t('表示', 'Show'),
    defaultUri: vscode.workspace.workspaceFolders?.[0]?.uri,
    filters: { [t('HTML と画像', 'HTML and images')]: PAGE_EXTENSIONS.map((e) => e.slice(1)) },
  });
  return picked?.[0]?.fsPath;
}

/**
 * HTML that has the same restrictions as the pane, even when opened in a browser.
 * Claude's content goes in a sandboxed iframe, which blocks outside network access and navigation to other pages.
 */
export function standalone(title: string, doc: string, background: string): string {
  const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  const color = /^[#\w(),.% /]{1,60}$/.test(background) ? background : 'transparent';
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; form-action 'none'">
<title>${escape(title)}</title>
<style>html,body{height:100%;margin:0;background:${color}}iframe{width:100%;height:100%;border:0;display:block}</style>
</head>
<body><iframe sandbox="allow-scripts" title="${escape(title)}" srcdoc="${escape(doc)}"></iframe></body>
</html>
`;
}

function fileName(title: string): string {
  const safe = title.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/[. ]+$/, '').slice(0, 80);
  return `${safe || 'page'}.html`;
}

/** Exports a page to a browser, a file, or text */
export class PageMenu {
  constructor(
    private readonly readPage: (key: string) => HtmlPane | undefined,
    private readonly browserFile: string,
  ) {}

  register(): vscode.Disposable {
    return vscode.workspace.registerTextDocumentContentProvider(SCHEME, {
      provideTextDocumentContent: (uri) => this.readPage(uri.query)?.html ?? '',
    });
  }

  async show(key: string, doc: string, background: string): Promise<void> {
    const pane = this.readPage(key);
    if (!pane) return;
    const name = fileName(pane.title);
    const html = standalone(pane.title, doc, background);
    const picked = await vscode.window.showQuickPick(
      [
        { label: t('$(globe) ブラウザーで開く', '$(globe) Open in browser'), run: () => this.openInBrowser(html) },
        { label: t('$(save) HTML ファイルに書き出す', '$(save) Save as HTML file'), run: () => this.save(name, html) },
        { label: t('$(code) 中身をテキストとして開く', '$(code) Open source as text'), run: () => this.openAsText(key, name) },
      ],
      { placeHolder: pane.title },
    );
    try {
      await picked?.run();
    } catch (e) {
      void vscode.window.showErrorMessage(plain(`Side Panel: ${(e as Error).message}`));
    }
  }

  private async openInBrowser(html: string): Promise<void> {
    if (vscode.env.remoteName) {
      throw new Error(
        t(
          'リモートのウィンドウからは開けません。「HTML ファイルに書き出す」を使ってください。',
          'This does not work in a remote window. Save the page as a file instead.',
        ),
      );
    }
    // Always write to the same file, so files do not pile up with each open
    const uri = vscode.Uri.file(this.browserFile);
    await vscode.workspace.fs.writeFile(uri, Buffer.from(html));
    if (!(await vscode.env.openExternal(uri))) {
      throw new Error(t('ブラウザーを開けませんでした。', 'Could not open the browser.'));
    }
  }

  private async save(name: string, html: string): Promise<void> {
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri ?? vscode.Uri.file(os.homedir());
    const uri = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.joinPath(folder, name),
      filters: { HTML: ['html'] },
    });
    if (uri) await vscode.workspace.fs.writeFile(uri, Buffer.from(html));
  }

  private async openAsText(key: string, name: string): Promise<void> {
    const uri = vscode.Uri.from({ scheme: SCHEME, path: `/${name}`, query: key });
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri), { preview: true });
  }
}
