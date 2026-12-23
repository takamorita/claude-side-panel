const MAX = 500;

/**
 * Text chosen by Claude or a page, for use in a notification body.
 * VSCode turns "[text](command:...)" in a notification into a link that runs the command when clicked, so this breaks that pattern.
 */
export function plain(text: string): string {
  const short = text.length > MAX ? `${text.slice(0, MAX)}…` : text;
  return short.replaceAll('](', '] (');
}
