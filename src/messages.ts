import type { Answer } from './protocol';

/** Actions from the UI (pane.html) that are handled the same way in every view */
export type Action =
  | { type: 'dismiss'; sessionId: string; paneId?: string; taskId?: string }
  /** beside: the tab was dragged out of the pane, so open it next to the pane */
  | { type: 'openInEditor'; sessionId: string; paneId: string; beside?: boolean }
  | { type: 'answer'; sessionId: string; questionId: string; answer: Answer }
  | { type: 'note'; sessionId: string; text: string }
  /** A link in a page. beside: open it alongside, without hiding the page */
  | { type: 'openLink'; href: string; beside: boolean }
  /** Open a saved page from the History tab */
  | { type: 'openHistory'; id: string }
  | { type: 'deleteHistory'; id: string }
  /** Show where an entry of the History tab is stored. Without id: the index of the history */
  | { type: 'historyFile'; id?: string }
  /** The settings screen of the pane */
  | { type: 'getSettings' }
  | { type: 'setSetting'; key: string; value: unknown }
  | { type: 'savePrompt'; text: string; base: string }
  | { type: 'openPrompt' }
  /** The page's "..." menu. doc: the page in a form that can be put straight into an iframe */
  | { type: 'pageMenu'; sessionId: string; paneId: string; doc: string; background: string }
  /** The state of the inputs in a page. The extension only saves it; it is not sent to Claude */
  | { type: 'pageState'; key: string; state: unknown }
  | { type: 'connect' }
  | { type: 'chooseTabIcon' }
  | { type: 'startActivity' }
  | { type: 'stopActivity' };
