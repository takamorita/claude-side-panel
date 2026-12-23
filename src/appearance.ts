import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { t } from './i18n';

/** The colors the pane uses: those of VS Code, or always one of its own. paper, gray and green are softer light themes */
export const THEMES = ['auto', 'light', 'paper', 'gray', 'green', 'dark'] as const;
export type ThemeChoice = (typeof THEMES)[number];

/** Icons that come with the extension (media/tab-icons/<name>.svg). The first is the default */
export const BUILT_IN_ICONS = ['panel', 'spark', 'window', 'eye', 'compass', 'star'] as const;
const BUILT_IN_PREFIX = 'builtin:';
/** Image types an editor tab icon can be */
const IMAGE = /\.(svg|png|jpe?g|gif|webp)$/i;

export interface Appearance {
  theme: ThemeChoice;
  /** The icon of the Side Panel editor tabs */
  icon: vscode.Uri;
}

export function themeChoice(): ThemeChoice {
  const value = vscode.workspace.getConfiguration('claudeSidePanel').get<string>('theme', 'auto');
  return (THEMES as readonly string[]).includes(value) ? (value as ThemeChoice) : 'auto';
}

const builtInIcon = (extension: vscode.Uri, name: string) => vscode.Uri.joinPath(extension, 'media', 'tab-icons', `${name}.svg`);

/** The icon from the setting claudeSidePanel.tabIcon: a built-in name ("builtin:spark") or an image file. Anything else gives the default */
export function tabIcon(extension: vscode.Uri): vscode.Uri {
  const value = vscode.workspace.getConfiguration('claudeSidePanel').get<string>('tabIcon', '').trim();
  const name = value.startsWith(BUILT_IN_PREFIX) ? value.slice(BUILT_IN_PREFIX.length) : undefined;
  if (name && (BUILT_IN_ICONS as readonly string[]).includes(name)) return builtInIcon(extension, name);
  // Not a network path (\\host\share, \\?\): looking at one would connect to that host
  if (value && !name && path.isAbsolute(value) && !/^[\\/]{2}/.test(value) && IMAGE.test(value)) {
    try {
      if (fs.statSync(value).isFile()) return vscode.Uri.file(value);
    } catch {
      // Missing file: use the default
    }
  }
  return builtInIcon(extension, BUILT_IN_ICONS[0]);
}

export function appearance(extension: vscode.Uri): Appearance {
  return { theme: themeChoice(), icon: tabIcon(extension) };
}

const ICON_LABELS: Record<(typeof BUILT_IN_ICONS)[number], [string, string]> = {
  panel: ['パネル（既定）', 'Panel (default)'],
  spark: ['きらめき', 'Spark'],
  window: ['ウィンドウ', 'Window'],
  eye: ['目', 'Eye'],
  compass: ['コンパス', 'Compass'],
  star: ['星', 'Star'],
};

/** Lets the user pick the tab icon from pictures, or an image file of their own, and saves it in the user settings */
export async function chooseTabIcon(extension: vscode.Uri): Promise<void> {
  const current = tabIcon(extension).fsPath; // What is really used, also when the setting holds a missing file
  type Item = vscode.QuickPickItem & { value?: string; file?: true };
  const items: Item[] = BUILT_IN_ICONS.map((name, i) => {
    const value = i === 0 ? '' : `${BUILT_IN_PREFIX}${name}`;
    const selected = builtInIcon(extension, name).fsPath === current;
    return { label: t(...ICON_LABELS[name]), iconPath: builtInIcon(extension, name), value, description: selected ? t('使用中', 'Current') : undefined };
  });
  const custom = !BUILT_IN_ICONS.some((name) => builtInIcon(extension, name).fsPath === current);
  items.push(
    { label: '', kind: vscode.QuickPickItemKind.Separator },
    {
      label: t('画像ファイルを選ぶ…', 'Choose an image file…'),
      iconPath: new vscode.ThemeIcon('file-media'),
      description: custom ? `${t('使用中', 'Current')}: ${path.basename(current)}` : 'SVG, PNG, JPEG, GIF, WebP',
      file: true,
    },
  );
  const picked = await vscode.window.showQuickPick(items, {
    title: t('Side Panel のタブのアイコン', 'Side Panel tab icon'),
    placeHolder: t('エディターのタブに出すアイコンを選んでください', 'Pick the icon shown on the editor tabs'),
  });
  if (!picked) return;
  let value = picked.value;
  if (picked.file) {
    const [file] = (await vscode.window.showOpenDialog({
      canSelectMany: false,
      openLabel: t('このアイコンにする', 'Use as Icon'),
      filters: { [t('画像', 'Images')]: ['svg', 'png', 'jpg', 'jpeg', 'gif', 'webp'] },
    })) ?? [];
    if (!file) return;
    value = file.fsPath;
  }
  await vscode.workspace.getConfiguration('claudeSidePanel').update('tabIcon', value || undefined, vscode.ConfigurationTarget.Global);
}
