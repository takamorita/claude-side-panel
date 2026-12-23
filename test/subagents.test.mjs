import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';

const require = createRequire(import.meta.url);
const { Activity } = require('../dist/activity.js');
const { readUsage, toActivity } = require('../dist/hook.js');

let home;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-side-panel-'));
  process.env.CLAUDE_SIDE_PANEL_HOME = path.join(home, 'data');
  process.env.CLAUDE_CONFIG_DIR = path.join(home, 'claude');
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

const T0 = Date.now();
const base = { session: 's1', cwd: path.join(os.tmpdir(), 'proj') };
const rows = (activity) => activity.list(T0 + 5000)[0].subagents;
const spawn = (at, type, desc, id = `u${at}`) => ({ ...base, at, kind: 'tool', id, tool: 'Agent', text: desc, spawn: { type, desc } });
const start = (at, id, type) => ({ ...base, at, kind: 'agentStart', id, text: type });
const stop = (at, id) => ({ ...base, at, kind: 'agentStop', id });
const inTool = (at, agent, id, name, text, type) => ({ ...base, at, kind: 'tool', id, tool: name, text, inAgent: true, agent, agentType: type });
const inToolDone = (at, agent, id) => ({ ...base, at, kind: 'toolDone', id, inAgent: true, agent });

test('a subagent row shows its type, matched description, current tool and duration, then "done" and then drops out', () => {
  const a = new Activity();
  a.add({ ...base, at: T0, kind: 'prompt' });
  a.add(spawn(T0 + 10, 'Explore', 'Find the hooks'));
  a.add(start(T0 + 20, 'a1', 'Explore'));
  a.add(inTool(T0 + 30, 'a1', 't1', 'Grep', 'SubagentStart', 'Explore'));
  let [row] = rows(a);
  assert.equal(row.type, 'Explore');
  assert.equal(row.description, 'Find the hooks');
  assert.equal(row.startedAt, T0 + 20);
  assert.deepEqual(row.tool, { name: 'Grep', text: 'SubagentStart', startedAt: T0 + 30 });
  assert.equal(a.list(T0 + 5000)[0].agents, 1);
  a.add(inToolDone(T0 + 40, 'a1', 't1'));
  assert.equal(rows(a)[0].tool, undefined);
  a.add(stop(T0 + 50, 'a1'));
  [row] = rows(a);
  assert.equal(row.endedAt, T0 + 50);
  assert.equal(a.list(T0 + 5000)[0].agents, 0);
  assert.equal(a.list(T0 + 50 + 59_000)[0].subagents.length, 1);
  assert.equal(a.list(T0 + 50 + 61_000)[0].subagents.length, 0);
});

test('the main agent tool state is unaffected by subagent events, and its own Agent call still shows as a tool', () => {
  const a = new Activity();
  a.add(spawn(T0, 'Explore', 'Look around', 'u1'));
  a.add(start(T0 + 1, 'a1', 'Explore'));
  a.add(inTool(T0 + 2, 'a1', 't9', 'Read', 'a.ts', 'Explore'));
  const v = a.list(T0 + 3)[0];
  assert.equal(v.state, 'tool');
  assert.equal(v.tool.name, 'Agent');
  assert.equal(v.tool.count, 1);
  a.add({ ...base, at: T0 + 4, kind: 'toolDone', id: 'u1', tool: 'Agent' });
  assert.equal(a.list(T0 + 5)[0].state, 'thinking');
});

test('parallel subagents of the same type are matched to descriptions in order', () => {
  const a = new Activity();
  a.add(spawn(T0, 'Explore', 'First'));
  a.add(spawn(T0 + 1, 'Explore', 'Second'));
  a.add(spawn(T0 + 2, 'Plan', 'Other type'));
  a.add(start(T0 + 10, 'p', 'Plan'));
  a.add(start(T0 + 11, 'x1', 'Explore'));
  a.add(start(T0 + 12, 'x2', 'Explore'));
  const byId = Object.fromEntries(rows(a).map((r) => [r.id, r.description]));
  assert.deepEqual(byId, { p: 'Other type', x1: 'First', x2: 'Second' });
});

test('a spawn without a type goes to a subagent of any type, and a start without a type takes the oldest spawn', () => {
  const a = new Activity();
  a.add(spawn(T0, undefined, 'Default type'));
  a.add(start(T0 + 1, 'g1', 'general-purpose'));
  a.add(spawn(T0 + 2, 'Explore', 'Typed'));
  a.add(start(T0 + 3, 'g2', undefined));
  const byId = Object.fromEntries(rows(a).map((r) => [r.id, r.description]));
  assert.deepEqual(byId, { g1: 'Default type', g2: 'Typed' });
});

test('a start that arrives before its Agent call (by arrival) still gets the description', () => {
  const a = new Activity();
  a.add(start(T0 + 5, 'a1', 'Explore'));
  a.add(spawn(T0 + 4, 'Explore', 'Late description'));
  assert.equal(rows(a)[0].description, 'Late description');
  // A row from long before is not given the description of a newer call
  const b = new Activity();
  b.add(start(T0, 'old', 'Explore'));
  b.add(spawn(T0 + 10_000, 'Explore', 'New'));
  b.add(start(T0 + 10_001, 'new', 'Explore'));
  const byId = Object.fromEntries(rows(b).map((r) => [r.id, r.description]));
  assert.deepEqual(byId, { old: undefined, new: 'New' });
});

test('a stop before its start leaves no row and no running count', () => {
  const a = new Activity();
  a.add(stop(T0 + 5, 'a1'));
  a.add(start(T0 + 1, 'a1', 'Explore'));
  a.add(inTool(T0 + 6, 'a1', 't1', 'Read', 'x', 'Explore')); // Late tool of a finished subagent
  assert.equal(a.list(T0 + 10)[0].agents, 0);
  assert.deepEqual(rows(a), []);
});

test('a tool event of an unknown subagent creates its row, and the start fills in the rest', () => {
  const a = new Activity();
  a.add(spawn(T0, 'Explore', 'Described'));
  a.add(inTool(T0 + 10, 'a1', 't1', 'Bash', 'ls', 'Explore'));
  assert.equal(rows(a)[0].type, 'Explore');
  assert.equal(a.list(T0 + 20)[0].agents, 1);
  a.add(start(T0 + 5, 'a1', 'Explore'));
  const [row] = rows(a);
  assert.equal(rows(a).length, 1);
  assert.equal(row.startedAt, T0 + 5);
  assert.equal(row.description, 'Described');
  assert.equal(a.list(T0 + 20)[0].agents, 1);
  a.add(stop(T0 + 30, 'a1'));
  assert.equal(a.list(T0 + 40)[0].agents, 0);
});

test('a tool end that arrives before its start leaves no stale tool in the row', () => {
  const a = new Activity();
  a.add(start(T0, 'a1', 'Explore'));
  a.add(inToolDone(T0 + 2, 'a1', 't1'));
  a.add(inTool(T0 + 1, 'a1', 't1', 'Read', 'x', 'Explore'));
  assert.equal(rows(a)[0].tool, undefined);
});

test('unmatched Agent calls expire after 30 seconds and the waiting list is bounded', () => {
  const a = new Activity();
  a.add(spawn(T0, 'Explore', 'Too old'));
  a.add(start(T0 + 31_000, 'a1', 'Explore'));
  assert.equal(a.list(T0 + 32_000)[0].subagents[0].description, undefined);
  for (let i = 0; i < 100; i++) a.add(spawn(T0 + 40_000 + i, 'Plan', `d${i}`));
  a.add(start(T0 + 40_200, 'p1', 'Plan'));
  const row = a.list(T0 + 41_000)[0].subagents.find((r) => r.id === 'p1');
  assert.equal(row.description, 'd80'); // The oldest 80 were dropped (the list keeps 20)
});

test('rows are capped on screen with a count of the rest, finished rows are limited to three, and memory stays bounded', () => {
  const a = new Activity();
  for (let i = 0; i < 12; i++) a.add(start(T0 + i, `r${i}`, 'Explore'));
  let v = a.list(T0 + 100)[0];
  assert.equal(v.subagents.length, 8);
  assert.equal(v.moreAgents, 4);
  assert.equal(v.agents, 12);
  for (let i = 0; i < 6; i++) a.add(stop(T0 + 200 + i, `r${i}`));
  v = a.list(T0 + 300)[0];
  assert.equal(v.agents, 6);
  // 6 running + the last 3 finished = 9 rows in start order, of which the first 8 are shown
  assert.equal(v.subagents.length, 8);
  assert.equal(v.moreAgents, 1); // Only running subagents count as hidden
  assert.equal(v.subagents.filter((r) => r.endedAt === undefined).length, 5);
  assert.deepEqual(v.subagents.filter((r) => r.endedAt !== undefined).map((r) => r.id), ['r3', 'r4', 'r5']);
  const b = new Activity();
  for (let i = 0; i < 500; i++) b.add(start(T0 + i, `m${i}`, 'T'));
  const m = b.list(T0 + 1000)[0];
  assert.ok(m.agents <= 50);
  assert.ok(m.subagents.length + m.moreAgents <= 50);
});

test('long strings are cut, odd values are ignored, and a subagent that went silent is dropped', () => {
  const a = new Activity();
  a.add(spawn(T0, 't'.repeat(500), 'd'.repeat(500)));
  a.add(start(T0 + 1, 'a1', 't'.repeat(500)));
  a.add({ ...base, at: T0 + 2, kind: 'agentStart', id: 5, text: {} });
  a.add({ ...base, at: T0 + 2, kind: 'tool', id: 't', tool: 7, text: [], inAgent: true, agent: {} });
  a.add({ ...base, at: T0 + 2, kind: 'tool', id: 't', tool: 'Bash', spawn: 'oops' });
  const [row] = a.list(T0 + 10)[0].subagents;
  assert.equal(row.type.length, 60);
  assert.equal(row.description.length, 120);
  // The odd events made no rows, and the main agent's tool was still recorded
  const v = a.list(T0 + 10)[0];
  assert.equal(v.subagents.length, 1);
  assert.equal(v.agents, 1);
  assert.equal(v.tool.name, 'Bash');
  assert.equal(a.list(T0 + 31 * 60_000)[0].subagents.length, 0);
});

test('hook: tool events inside a subagent carry its id and type; the main agent Agent call carries only type and description', () => {
  const inside = toActivity({ session_id: 's', hook_event_name: 'PreToolUse', tool_name: 'Grep', tool_use_id: 't1', agent_id: 'a1', agent_type: 'Explore', tool_input: { pattern: 'x' } });
  assert.equal(inside.agent, 'a1');
  assert.equal(inside.agentType, 'Explore');
  assert.equal(inside.inAgent, true);
  assert.equal(inside.spawn, undefined);
  const done = toActivity({ session_id: 's', hook_event_name: 'PostToolUseFailure', tool_name: 'Grep', tool_use_id: 't1', agent_id: 'a1', agent_type: 'Explore' });
  assert.equal(done.agent, 'a1');
  assert.equal(done.failed, true);
  const main = toActivity({ session_id: 's', hook_event_name: 'PreToolUse', tool_name: 'Read', tool_use_id: 't2', tool_input: { file_path: '/a/b.ts' } });
  assert.equal(main.agent, undefined);
  assert.equal(main.agentType, undefined);
  assert.equal(main.spawn, undefined);
  for (const name of ['Agent', 'Task']) {
    const call = toActivity({ session_id: 's', hook_event_name: 'PreToolUse', tool_name: name, tool_use_id: 'u1', tool_input: { description: 'Find things', subagent_type: 'Explore', prompt: 'SECRET PROMPT TEXT' } });
    assert.deepEqual(call.spawn, { type: 'Explore', desc: 'Find things' });
    assert.ok(!JSON.stringify(call.spawn).includes('SECRET'));
  }
  // Subagents cannot start subagents, so an Agent call with an agent_id is still the main agent's
  assert.deepEqual(toActivity({ session_id: 's', hook_event_name: 'PreToolUse', tool_name: 'Agent', agent_id: 'm1', tool_input: { description: 'x' } }).spawn, { type: undefined, desc: 'x' });
  // The prompt never becomes the shown text
  assert.equal(toActivity({ session_id: 's', hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: { prompt: 'SECRET' } }).text, undefined);
  assert.equal(toActivity({ session_id: 's', hook_event_name: 'PreToolUse', tool_name: 'Task', tool_input: { description: 'Short', prompt: 'SECRET' } }).text, 'Short');
  assert.equal(toActivity({ session_id: 's', hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: 'odd' }).spawn.desc, undefined);
});

test('hook: SubagentStart and SubagentStop forward only the id and type, never the reply or transcript', () => {
  const started = toActivity({ session_id: 's', hook_event_name: 'SubagentStart', agent_id: 'a1', agent_type: 'Explore' });
  assert.deepEqual([started.kind, started.id, started.text, started.inAgent, started.agent], ['agentStart', 'a1', 'Explore', undefined, undefined]);
  const stopped = toActivity({ session_id: 's', hook_event_name: 'SubagentStop', agent_id: 'a1', agent_type: 'Explore', last_assistant_message: 'PRIVATE REPLY', agent_transcript_path: '/secret/t.jsonl' });
  assert.equal(stopped.kind, 'agentStop');
  const json = JSON.stringify(stopped);
  assert.ok(!json.includes('PRIVATE') && !json.includes('secret'));
  // Odd input never throws
  assert.doesNotThrow(() => toActivity({ session_id: 's', hook_event_name: 'SubagentStart', agent_id: 7, agent_type: {} }));
  assert.doesNotThrow(() => toActivity({ session_id: 's', hook_event_name: 'PreToolUse', agent_id: 7, agent_type: [], tool_input: null }));
});

test('regression: a tool, then the stop, then the late start leaves a done row and a running count of zero', () => {
  const a = new Activity();
  a.add(inTool(T0 + 10, 'x', 't1', 'Bash', 'x', 'Explore'));
  a.add(stop(T0 + 20, 'x'));
  a.add(start(T0 + 5, 'x', 'Explore'));
  const v = a.list(T0 + 30)[0];
  assert.equal(v.agents, 0);
  assert.deepEqual(v.subagents.map((r) => [r.id, r.endedAt !== undefined]), [['x', true]]);
});

test('regression: a duplicate start after the stop does not bring the subagent back', () => {
  const a = new Activity();
  a.add(start(T0, 'x', 'Explore'));
  a.add(stop(T0 + 10, 'x'));
  a.add(start(T0 + 11, 'x', 'Explore'));
  const v = a.list(T0 + 30)[0];
  assert.equal(v.agents, 0);
  assert.equal(v.subagents[0].endedAt, T0 + 10);
});

test('regression: a fork (no start) takes its own Agent call, so the next real subagent keeps its own description', () => {
  const a = new Activity();
  a.add(spawn(T0, undefined, 'FORK TASK'));
  a.add(inTool(T0 + 3000, 'f', 't1', 'Read', 'x', ''));
  a.add(spawn(T0 + 5000, undefined, 'REAL TASK'));
  a.add(start(T0 + 5100, 'g', 'general-purpose'));
  const byId = Object.fromEntries(a.list(T0 + 6000)[0].subagents.map((r) => [r.id, r.description]));
  assert.deepEqual(byId, { f: 'FORK TASK', g: 'REAL TASK' });
});

test('regression: a subagent with a tool running is kept through a long quiet time, one without is dropped', () => {
  const a = new Activity();
  a.add(spawn(T0, 'Explore', 'DESC'));
  a.add(start(T0 + 1, 'q', 'Explore'));
  a.add(inTool(T0 + 2, 'q', 't1', 'Bash', 'sleep', 'Explore'));
  a.add(start(T0 + 3, 'idle', 'Plan'));
  const later = a.list(T0 + 31 * 60_000)[0];
  assert.deepEqual(later.subagents.map((r) => r.id), ['q']);
  assert.equal(later.subagents[0].description, 'DESC');
  assert.equal(later.agents, 1);
  assert.equal(a.list(T0 + 4 * 3_600_000)[0].subagents.length, 0);
});

test('regression: a fake clock far in the past does not make the session vanish', () => {
  const a = new Activity();
  a.add({ ...base, at: 1000, kind: 'prompt' });
  assert.equal(a.list(2000).length, 1);
});

test("an Agent call that carries an agent id is the main agent's: no row for that id, and its tools count as the main agent's", () => {
  const a = new Activity();
  a.add({ ...base, at: T0, kind: 'tool', id: 'u1', tool: 'Agent', inAgent: true, agent: 'm1', agentType: 'main', spawn: { type: 'Explore', desc: 'D' } });
  a.add({ ...base, at: T0 + 1, kind: 'tool', id: 'b1', tool: 'Bash', text: 'ls', inAgent: true, agent: 'm1' });
  let v = a.list(T0 + 2)[0];
  assert.deepEqual(v.subagents, []);
  assert.equal(v.agents, 0);
  assert.equal(v.tool.count, 2);
  a.add({ ...base, at: T0 + 3, kind: 'toolDone', id: 'b1', inAgent: true, agent: 'm1' });
  assert.equal(a.list(T0 + 4)[0].tool.count, 1);
  a.add(start(T0 + 5, 'g', 'Explore'));
  v = a.list(T0 + 6)[0];
  assert.equal(v.subagents[0].description, 'D');
});

test('sessions keep a fixed order (newest first by first sight), whatever events arrive', () => {
  const a = new Activity();
  const ev = (session, at, kind = 'prompt') => ({ session, cwd: path.join(os.tmpdir(), session), at, kind });
  a.add(ev('old', T0));
  a.add(ev('mid', T0 + 10));
  a.add(ev('new', T0 + 20));
  const order = () => a.list(T0 + 5000).map((v) => v.session);
  assert.deepEqual(order(), ['new', 'mid', 'old']);
  // Activity in the oldest session, in a different order each time, does not move anything
  a.add({ ...ev('old', T0 + 100), kind: 'tool', id: 't1', tool: 'Bash' });
  assert.deepEqual(order(), ['new', 'mid', 'old']);
  a.add({ ...ev('mid', T0 + 200), kind: 'stop' });
  a.add({ ...ev('old', T0 + 300), kind: 'toolDone', id: 't1' });
  a.add({ ...ev('new', T0 + 50), kind: 'permission', text: 'x' }); // An older event arriving late
  assert.deepEqual(order(), ['new', 'mid', 'old']);
  // Events that reach the sessions in the reverse order of their start give the same order
  const b = new Activity();
  b.add(ev('new', T0 + 20));
  b.add(ev('mid', T0 + 10));
  b.add(ev('old', T0));
  assert.deepEqual(b.list(T0 + 5000).map((v) => v.session), ['new', 'mid', 'old']);
});

test('with too many sessions, the one that was active least recently is forgotten, not the oldest by start', () => {
  const a = new Activity();
  const ev = (session, at, kind = 'prompt') => ({ session, cwd: path.join(os.tmpdir(), session), at, kind });
  for (let i = 0; i < 5; i++) a.add(ev(`s${i}`, T0 + i));
  a.add(ev('s0', T0 + 100, 'toolDone')); // The oldest started is the most recently active
  a.add(ev('s5', T0 + 200));
  const ids = a.list(T0 + 5000).map((v) => v.session);
  assert.equal(ids.length, 5);
  assert.ok(ids.includes('s0') && ids.includes('s5') && !ids.includes('s1'));
});

test('subagent rows stay in start order, and a finished row keeps its slot until it times out', () => {
  const a = new Activity();
  a.add(start(T0, 'a1', 'Explore'));
  a.add(start(T0 + 1, 'a2', 'Plan'));
  a.add(start(T0 + 2, 'a3', 'Explore'));
  const ids = (now = T0 + 10) => a.list(now)[0].subagents.map((r) => r.id);
  assert.deepEqual(ids(), ['a1', 'a2', 'a3']);
  a.add(stop(T0 + 20, 'a1'));
  assert.deepEqual(ids(T0 + 30), ['a1', 'a2', 'a3']); // Done, but not moved below the running ones
  assert.equal(a.list(T0 + 30)[0].subagents[0].endedAt, T0 + 20);
  a.add(start(T0 + 40, 'a4', 'Plan'));
  assert.deepEqual(ids(T0 + 50), ['a1', 'a2', 'a3', 'a4']);
  assert.deepEqual(ids(T0 + 20 + 61_000), ['a2', 'a3', 'a4']); // Removed after the timeout
});

const pairing = () => {
  const { pairSessions } = require('../dist/groups.js');
  const NOW = 10_000_000;
  const mcp = (id, cwd, startedAt, connected = true) => ({ id, cwd, startedAt, connected });
  const hook = (session, cwd, startedAt, updatedAt = NOW) => ({ session, cwd, startedAt, updatedAt });
  return { pair: (sessions, activity) => pairSessions(sessions, activity, NOW), mcp, hook, NOW };
};

test('hook sessions are paired with the MCP session of the same project folder when it is the only one', () => {
  const { pair, mcp, hook } = pairing();
  const links = pair(
    [mcp('m1', 'C:\\Work\\app', 10), mcp('m2', 'C:/work/other', 30), mcp('gone', 'C:/work/third', 5, false)],
    [hook('h1', 'C:\\work\\app', 11), hook('h2', 'C:/work/other', 31), hook('h3', 'C:/work/third', 6), hook('h4', 'C:/work/fourth', 40)],
  );
  assert.deepEqual(links, { h1: 'm1', h2: 'm2' }); // Case and slashes do not matter; a finished MCP session or an unknown folder gets no pair
  assert.deepEqual(pair([mcp('m', undefined, 1)], [hook('h', 'C:/x', 1)]), {});
});

test('two sessions in the same folder stay unpaired, so activity never sits next to another Claude message box', () => {
  const { pair, mcp, hook, NOW } = pairing();
  // No hook session started near an MCP session, in either order
  assert.deepEqual(pair([mcp('m1', 'C:/p', 0), mcp('m2', 'C:/p', 900_000)], [hook('h2', 'C:/p', 600_000), hook('h1', 'C:/p', 400_000)]), {});
  // One hook session for two MCP sessions, and one MCP session for two hook sessions
  assert.deepEqual(pair([mcp('m1', 'C:/p', 0), mcp('m2', 'C:/p', 900_000)], [hook('h1', 'C:/p', 450_000)]), {});
  assert.deepEqual(pair([mcp('m1', 'C:/p', 0)], [hook('h1', 'C:/p', 5), hook('h2', 'C:/p', 6)]), {});
  // Sessions started within a minute of each other cannot be told apart either (a window reload brings them back in any order)
  assert.deepEqual(pair([mcp('m2', 'C:/p', NOW), mcp('m1', 'C:/p', NOW + 20)], [hook('h1', 'C:/p', 1), hook('h2', 'C:/p', 2)]), {});
});

test('after /clear the new hook session pairs only once the old one is gone, and an MCP restart does not mispair', () => {
  const { pair, mcp, hook, NOW } = pairing();
  const m = mcp('m1', 'C:/p', 0);
  assert.deepEqual(pair([m], [hook('old', 'C:/p', 0), hook('new', 'C:/p', 5_000_000)]), { old: 'm1' }); // The old one has not ended yet and started with the MCP session; the new one stays unpaired
  assert.deepEqual(pair([m], [hook('new', 'C:/p', 5_000_000)]), { new: 'm1' }); // SessionEnd removed it
  assert.deepEqual(pair([m], [hook('old', 'C:/p', 0, NOW - 31 * 60_000), hook('new', 'C:/p', 5_000_000)]), { new: 'm1' }); // Silent for 30 minutes: not live
  // The MCP server restarted (a new id) while the hook session lives on: they pair again, with no start-time claim
  assert.deepEqual(pair([mcp('m1b', 'C:/p', 8_000_000)], [hook('h', 'C:/p', 0)]), { h: 'm1b' });
  // A restart while the old connection still counts as connected is ambiguous
  assert.deepEqual(pair([mcp('m1', 'C:/p', 0), mcp('m1b', 'C:/p', 8_000_000)], [hook('h', 'C:/p', 4_000_000)]), {});
});

test('a start time within a minute resolves several sessions in one folder only when it is unique on both sides', () => {
  const { pair, mcp, hook } = pairing();
  const links = pair([mcp('m1', 'C:/p', 1_000), mcp('m2', 'C:/p', 900_000)], [hook('h1', 'C:/p', 1_500), hook('h2', 'C:/p', 900_400)]);
  assert.deepEqual(links, { h1: 'm1', h2: 'm2' });
});

test('an exact folder match wins over a parent or subfolder, which is used only when nothing matches exactly', () => {
  const { pair, mcp, hook } = pairing();
  // The hook runs in the subfolder app/src of the project; with an exact MCP session in app/src, the parent is not a candidate
  assert.deepEqual(pair([mcp('parent', 'C:/w/app', 1), mcp('sub', 'C:/w/app/src', 2)], [hook('h', 'C:/w/app/src', 3)]), { h: 'sub' });
  assert.deepEqual(pair([mcp('parent', 'C:/w/app', 1)], [hook('h', 'C:/w/app/src', 3)]), { h: 'parent' }); // Only a prefix match exists
  assert.deepEqual(pair([mcp('a', 'C:/w/app', 1), mcp('b', 'C:/w/app', 30_000)], [hook('h', 'C:/w/app/src', 3)]), {}); // Two prefix matches, both started near the hook
  assert.deepEqual(pair([mcp('a', 'C:/w/app', 1)], [hook('h', 'C:/w/apple', 3)]), {}); // Not a folder prefix
});

test('the hook reports the project folder (CLAUDE_PROJECT_DIR), which the activity keeps over the working folder', () => {
  const a = new Activity();
  a.add({ ...base, at: T0, kind: 'prompt', cwd: path.join(os.tmpdir(), 'proj', 'src') });
  assert.equal(a.list(T0 + 1)[0].folder, 'src');
  a.add({ ...base, at: T0 + 1, kind: 'prompt', cwd: path.join(os.tmpdir(), 'proj', 'src'), project: path.join(os.tmpdir(), 'proj') });
  const [v] = a.list(T0 + 2);
  assert.equal(v.folder, 'proj');
  assert.equal(v.cwd, path.join(os.tmpdir(), 'proj'));
  a.add({ ...base, at: T0 + 2, kind: 'prompt', cwd: path.join(os.tmpdir(), 'other') }); // A later cd does not change it
  assert.equal(a.list(T0 + 3)[0].folder, 'proj');
});

test('a late Stop or prompt does not empty the tool list of a newer tool, and a Stop replaces the totals', () => {
  const a = new Activity();
  a.add({ ...base, at: T0 + 10, kind: 'tool', id: 't', tool: 'Bash', text: 'ls' });
  a.add({ ...base, at: T0 + 5, kind: 'stop' }); // Older than the tool: it arrived late
  a.add({ ...base, at: T0 + 6, kind: 'prompt' });
  const [view] = a.list(T0 + 20);
  assert.equal(view.state, 'tool');
  assert.equal(view.tool?.name, 'Bash'); // The status bar reads this while the state is "tool"
  a.add({ ...base, at: T0 + 30, kind: 'tool', id: 'u', tool: 'Bash' });
  a.add({ ...base, at: T0 + 31, kind: 'prompt', usage: { context: 5, input: 100, output: 50 } });
  a.add({ ...base, at: T0 + 40, kind: 'stop', usage: { context: 9 } }); // Too large to count in full: the old totals are stale
  assert.deepEqual(a.list(T0 + 50)[0].usage, { context: 9 });
});

test('an event of a session that ended does not bring it back, and a new start does', () => {
  const a = new Activity();
  a.add({ ...base, at: T0 + 1, kind: 'start' });
  a.add({ ...base, at: T0 + 5, kind: 'end' });
  assert.equal(a.add({ ...base, at: T0 + 4, kind: 'stop' }), false);
  assert.equal(a.list(T0 + 10).length, 0);
  a.add({ ...base, at: T0 + 20, kind: 'start' });
  assert.equal(a.list(T0 + 30).length, 1);
});

test('over the session limit, those waiting for the user go first and the new session stays', () => {
  const a = new Activity();
  for (let i = 0; i < 5; i++) a.add({ session: `busy${i}`, cwd: base.cwd, at: T0 + i, kind: 'prompt' }); // thinking
  a.add({ session: 'idle', cwd: base.cwd, at: T0 + 10, kind: 'stop' });
  a.add({ session: 'new', cwd: base.cwd, at: T0 + 5, kind: 'prompt' }); // older than all the others
  const ids = a.list(T0 + 20).map((v) => v.session);
  assert.ok(ids.includes('new'));
  assert.ok(!ids.includes('idle'));
  assert.equal(ids.filter((id) => id.startsWith('busy')).length, 4);
});

/** The hook reads the developer's own environment; tests that look at it start from a clean one */
function withoutHookEnv(fn) {
  const names = ['CLAUDE_PROJECT_DIR', 'CLAUDE_PID'];
  const before = Object.fromEntries(names.map((n) => [n, process.env[n]]));
  for (const n of names) delete process.env[n];
  try {
    return fn();
  } finally {
    for (const n of names) if (before[n] === undefined) delete process.env[n]; else process.env[n] = before[n];
  }
}

test('hook: every event kind becomes the activity the status shows, and the transcript is read only where it is needed', () =>
  withoutHookEnv(() => {
    const asked = [];
    const usage = (full) => (asked.push(full), { context: 1 });
    const event = (hook_event_name, more = {}) => toActivity({ session_id: 's', hook_event_name, ...more }, usage);
    assert.equal(event('SessionStart').kind, 'start');
    assert.equal(event('SessionEnd').kind, 'end');
    assert.equal(event('UserPromptSubmit').kind, 'prompt');
    assert.equal(event('PreCompact').kind, 'compact');
    assert.deepEqual(asked, []); // None of those looks at the transcript
    const done = event('PostToolUse', { tool_name: 'Bash', tool_use_id: 't' });
    assert.deepEqual([done.kind, done.failed, done.id, done.usage], ['toolDone', undefined, 't', { context: 1 }]);
    assert.deepEqual(asked, [false]); // The context size only: cheap
    assert.equal(event('PostToolUse', { tool_name: 'Bash', agent_id: 'a1' }).usage, undefined); // Inside a subagent: not the main context
    assert.deepEqual(asked, [false]);
    const stop = event('Stop');
    assert.deepEqual([stop.kind, stop.failed, stop.usage], ['stop', undefined, { context: 1 }]);
    assert.deepEqual(asked, [false, true]); // The whole transcript, for the totals
    assert.equal(event('StopFailure').failed, true);
    assert.equal(event('Notification', { notification_type: 'idle_prompt' }).kind, 'idle');
    const permission = event('Notification', { notification_type: 'permission_prompt', message: 'x'.repeat(500) });
    assert.equal(permission.kind, 'permission');
    assert.ok(permission.text.length <= 200);
    assert.equal(event('Notification', { notification_type: 'auth_success' }), undefined);
    assert.equal(event('SomethingNew'), undefined);
    assert.equal(toActivity({ hook_event_name: 'Stop' }, usage), undefined); // No session
  }));

test('hook: the project folder and the process of Claude come from the environment, and the folder is cut', () =>
  withoutHookEnv(() => {
    process.env.CLAUDE_PROJECT_DIR = `C:/p/${'x'.repeat(2000)}`;
    process.env.CLAUDE_PID = '4321';
    const event = toActivity({ session_id: 's', hook_event_name: 'SessionStart', cwd: 'C:/elsewhere' });
    assert.equal(event.project.length, 1000);
    assert.equal(event.cwd, 'C:/elsewhere');
    assert.equal(event.pid, 4321);
  }));

test('readUsage: a response split over several lines is counted once, other lines are ignored, and the totals need the whole file', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'side-panel-usage-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const line = (o) => `${JSON.stringify(o)}\n`;
  const reply = (id, usage, more = {}) => line({ type: 'assistant', message: { id, usage }, ...more });
  const file = path.join(dir, 't.jsonl');
  fs.writeFileSync(
    file,
    reply('m1', { input_tokens: 10, cache_creation_input_tokens: 5, cache_read_input_tokens: 100, output_tokens: 7 }) +
      reply('m1', { input_tokens: 10, cache_creation_input_tokens: 5, cache_read_input_tokens: 100, output_tokens: 9 }) + // The same response, written again
      reply('side', { input_tokens: 999, output_tokens: 999 }, { isSidechain: true }) + // A subagent's own conversation
      line({ type: 'user', message: { id: 'u', usage: { input_tokens: 999 } } }) +
      reply('m2', { input_tokens: 20, cache_creation_input_tokens: -3, cache_read_input_tokens: 'x', output_tokens: 4 }),
  );
  // The context is as of the last response (negative and odd numbers count as 0); the totals count each response id once
  assert.deepEqual(readUsage(file, true), { context: 24, input: 10 + 5 + 100 + 20, output: 9 + 4 });
  assert.deepEqual(readUsage(file, false), { context: 24 }); // The cheap read has no totals
  assert.equal(readUsage(path.join(dir, 'none.jsonl'), true), undefined);
  assert.equal(readUsage(undefined, true), undefined);
  // A cheap read looks only at the end: a response far back is not seen, and the cut first line does not break it
  const far = path.join(dir, 'far.jsonl');
  fs.writeFileSync(far, reply('old', { input_tokens: 1, output_tokens: 1 }) + line({ type: 'user', text: 'x'.repeat(2 << 20) }));
  assert.equal(readUsage(far, false), undefined);
  assert.deepEqual(readUsage(far, true), { context: 2, input: 1, output: 1 });
  // Above the size limit even the full read gives no totals, because it does not read the whole file
  const huge = path.join(dir, 'huge.jsonl');
  fs.writeFileSync(huge, '');
  fs.truncateSync(huge, (64 << 20) + 1); // A sparse file
  fs.appendFileSync(huge, `\n${reply('big', { input_tokens: 3, output_tokens: 4 })}`);
  assert.deepEqual(readUsage(huge, true), { context: 7 });
});

test('the main agent: permission, idle, compacting and failure states, and the totals a later tool keeps', () => {
  const a = new Activity();
  const ev = (at, kind, more = {}) => a.add({ ...base, at: T0 + at, kind, ...more });
  const view = (at = 100) => a.list(T0 + at)[0];
  ev(1, 'prompt');
  ev(2, 'tool', { id: 't1', tool: 'Bash' });
  ev(3, 'permission', { text: 'Run rm?' });
  assert.deepEqual([view().state, view().asking], ['permission', 'Run rm?']);
  ev(4, 'toolDone', { id: 't1' }); // The last tool is over: Claude is thinking again, nobody is asked
  assert.deepEqual([view().state, view().asking], ['thinking', undefined]);
  ev(5, 'tool', { id: 't2', tool: 'Read' });
  ev(6, 'idle'); // A notification during a tool does not change it
  assert.equal(view().state, 'tool');
  ev(7, 'toolDone', { id: 't2' });
  ev(8, 'compact');
  assert.equal(view().state, 'compacting');
  ev(9, 'stop', { failed: true, usage: { context: 5, input: 100, output: 50 } });
  assert.deepEqual([view().state, view().failed], ['idle', true]);
  ev(10, 'prompt');
  assert.equal(view().failed, undefined);
  ev(11, 'toolDone', { id: 'x', usage: { context: 7 } });
  assert.deepEqual(view().usage, { context: 7, input: 100, output: 50 }); // A tool keeps the totals of the last stop
  ev(12, 'toolDone', { id: 'y', usage: { context: 1 } });
  ev(11, 'toolDone', { id: 'z', usage: { context: 99 } }); // Older than the last usage: ignored
  assert.equal(view().usage.context, 1);
  // A tool that is reported done before it starts leaves nothing running
  ev(20, 'toolDone', { id: 'early' });
  ev(21, 'tool', { id: 'early', tool: 'Bash' });
  assert.notEqual(view(30).state, 'tool');
  // A session nothing was heard from for 12 hours is dropped
  assert.equal(a.list(T0 + 13 * 3_600_000).length, 0);
});
