import type { SessionActivity } from './activity';
import type { Session } from './bridge';

/** A hook session that sent nothing for this long is not considered when pairing */
const LIVE_MS = 30 * 60 * 1000;
/** Start times this close count as the same moment */
const NEAR_MS = 60 * 1000;

const normal = (folder: string | undefined) => (folder ?? '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

/** One folder is inside the other */
function related(a: string | undefined, b: string | undefined): boolean {
  const x = normal(a);
  const y = normal(b);
  return x !== '' && y !== '' && (x.startsWith(`${y}/`) || y.startsWith(`${x}/`));
}

type Mcp = Pick<Session, 'id' | 'cwd' | 'startedAt' | 'connected' | 'claudeSessionId'>;
type Hook = Pick<SessionActivity, 'session' | 'cwd' | 'startedAt' | 'updatedAt'>;

/**
 * An MCP server that knows its Claude Code session id is paired by that id, exactly. When more than one connected server claims
 * the same id (a process that inherited another's environment, or one session resumed twice), none is paired.
 * For servers that do not (started before the id was sent), the two share no id, so pair them by project folder. This is conservative:
 * a wrong pair would show one Claude's activity next to another Claude's message box, so anything doubtful stays unpaired
 * (the hook session then appears as its own group, without a message box).
 * - The folder must match exactly; only when no MCP session matches exactly is a parent or subfolder accepted.
 * - The pair must be the only one for that folder: one connected MCP session and one live hook session. Several sessions in a
 *   folder (/clear before the old one ended, --resume, a restart, a window reload) are paired only when both start times are
 *   known and a single pair starts within a minute of each other.
 * Returns hook session id -> MCP session id.
 */
export function pairSessions(sessions: Mcp[], activity: Hook[], now = Date.now()): Record<string, string> {
  const links: Record<string, string> = {};
  /** Hook sessions some server claims by id: the folder heuristic must not give them to another server */
  const claimed = new Set<string>();
  for (const h of activity) {
    const own = sessions.filter((s) => s.connected && s.claudeSessionId === h.session);
    if (own.length) claimed.add(h.session);
    if (own.length === 1) links[h.session] = own[0].id;
  }
  const mcp = sessions.filter((s) => s.connected && s.cwd && !s.claudeSessionId);
  const live = activity.filter((a) => a.cwd && !claimed.has(a.session) && now - a.updatedAt <= LIVE_MS);
  const candidates = new Map<Hook, Mcp[]>();
  for (const h of live) {
    const exact = mcp.filter((m) => normal(m.cwd) === normal(h.cwd));
    candidates.set(h, exact.length ? exact : mcp.filter((m) => related(m.cwd, h.cwd)));
  }
  const rivals = (m: Mcp) => live.filter((h) => candidates.get(h)!.includes(m));
  const near = (h: Hook, m: Mcp) => m.startedAt !== undefined && Math.abs(h.startedAt - m.startedAt) <= NEAR_MS;
  for (const h of live) {
    const options = candidates.get(h)!;
    for (const m of options) {
      const alone = options.length === 1 && rivals(m).length === 1;
      const closest = near(h, m) && options.filter((o) => near(h, o)).length === 1 && rivals(m).filter((r) => near(r, m)).length === 1;
      if (alone || closest) links[h.session] = m.id;
    }
  }
  return links;
}
