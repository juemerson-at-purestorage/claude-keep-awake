import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  parseHookInput,
  inFlightBackgroundTasks,
  isFiniteBackgroundTask,
  summarizeBackgroundTasks,
  shouldDeferRelease,
  TERMINAL_TASK_STATUSES,
  FINITE_TASK_TYPES,
} from '../../scripts/lib/core.mjs';

// Shape taken from Claude Code's own Stop hook schema: background_tasks is an optional array of
// { id, type, status, description, command?, agent_type?, server?, tool?, name? }, documented as
// "In-flight background work (running/pending + backgrounded) registered in this session".
const stop = (tasks) => ({
  hook_event_name: 'Stop',
  session_id: 'abc',
  stop_hook_active: false,
  ...(tasks === undefined ? {} : { background_tasks: tasks }),
});

const SHELL = { id: 't1', type: 'shell', status: 'running', description: 'long build', command: 'npm run build' };
const SUBAGENT = { id: 't2', type: 'subagent', status: 'pending', description: 'reviewing', agent_type: 'code-reviewer' };
const WORKFLOW = { id: 't3', type: 'workflow', status: 'running', description: 'review-changes', name: 'review-changes' };
const TEAMMATE = { id: 't4', type: 'teammate', status: 'running', description: '@reviewer' };
const MCP_TASK = { id: 't5', type: 'MCP task', status: 'running', description: 'indexing', server: 'codebase-memory', tool: 'index_repository' };
// A Monitor tool call polling an MCP server: the hook builder sets server/tool for these.
const MCP_MONITOR = { id: 't6', type: 'monitor', status: 'running', description: 'wait for CI', server: 'github', tool: 'get_workflow_run' };
// The websocket monitor Claude Code opens to watch a published artifact for live updates. It is
// created persistent with no timeout and stays `running` for the life of the session, and the
// hook builder adds no server/tool for it. Shape as observed in the Stop payload of Claude Code
// 2.1.274, the case that held a machine awake for the full backstop after an idle turn.
const ARTIFACT_WATCH = {
  id: 't7',
  type: 'monitor',
  status: 'running',
  description: 'live updates for artifact https://claude.ai/artifact/Bzy8Df6 (comments and edits)',
};
// Housekeeping kinds the binary can emit beyond the documented labels; no turn waits on them.
const DREAM = { id: 't8', type: 'dream', status: 'running', description: 'memory consolidation' };
const AUTO_MODE_SCAN = { id: 't9', type: 'auto-mode scan', status: 'running', description: 'scan' };

// --- parseHookInput ---

test('parseHookInput: valid object round-trips; junk and empties -> null', () => {
  assert.deepEqual(parseHookInput('{"a":1}'), { a: 1 });
  for (const raw of ['', undefined, null, 'not json', '[]', '"str"', '7', 'null']) {
    assert.equal(parseHookInput(raw), null, `expected ${JSON.stringify(raw)} -> null`);
  }
});

// --- inFlightBackgroundTasks ---

test('inFlightBackgroundTasks: running/pending/paused count as in flight', () => {
  const tasks = ['running', 'pending', 'paused'].map((status, i) => ({ id: `t${i}`, type: 'shell', status }));
  assert.equal(inFlightBackgroundTasks({ background_tasks: tasks }).length, 3);
});

test('inFlightBackgroundTasks: terminal statuses are filtered out', () => {
  const tasks = TERMINAL_TASK_STATUSES.map((status, i) => ({ id: `t${i}`, type: 'shell', status }));
  assert.deepEqual(inFlightBackgroundTasks({ background_tasks: tasks }), []);
});

test('inFlightBackgroundTasks: status matching is case- and whitespace-insensitive', () => {
  const tasks = [{ id: 'a', status: ' COMPLETED ' }, { id: 'b', status: 'Killed' }];
  assert.deepEqual(inFlightBackgroundTasks({ background_tasks: tasks }), []);
});

test('inFlightBackgroundTasks: an unknown status errs toward in flight', () => {
  // A status a future Claude Code adds must not be mistaken for "finished": staying awake is the
  // safe failure, sleeping mid-task is not.
  const tasks = [{ id: 'a', type: 'shell', status: 'throttled' }, { id: 'b', type: 'shell' }];
  assert.equal(inFlightBackgroundTasks({ background_tasks: tasks }).length, 2);
});

test('inFlightBackgroundTasks: absent field, empty array, or non-array -> []', () => {
  for (const input of [{}, null, undefined, { background_tasks: [] }, { background_tasks: 'nope' }]) {
    assert.deepEqual(inFlightBackgroundTasks(input), [], `expected ${JSON.stringify(input)} -> []`);
  }
});

test('inFlightBackgroundTasks: non-object entries are dropped', () => {
  assert.deepEqual(inFlightBackgroundTasks({ background_tasks: [null, 'x', 7] }), []);
});

// --- isFiniteBackgroundTask (the allowlist) ---

test('isFiniteBackgroundTask: the documented finite kinds are held for', () => {
  for (const t of [SHELL, SUBAGENT, WORKFLOW, TEAMMATE, MCP_TASK]) {
    assert.equal(isFiniteBackgroundTask(t), true, `expected ${t.type} to be finite`);
  }
});

test('isFiniteBackgroundTask: the allowlist and the fixtures agree on the labels', () => {
  // Guards against the constant and the tests drifting apart: every allowlisted label has a
  // fixture above, and nothing outside it is quietly relied on.
  const covered = [SHELL, SUBAGENT, WORKFLOW, TEAMMATE, MCP_TASK].map((t) => t.type.toLowerCase());
  assert.deepEqual([...FINITE_TASK_TYPES].sort(), [...covered].sort());
});

test('isFiniteBackgroundTask: a monitor naming its MCP server or tool is finite', () => {
  assert.equal(isFiniteBackgroundTask(MCP_MONITOR), true);
  assert.equal(isFiniteBackgroundTask({ type: 'monitor', status: 'running', server: 'github' }), true);
  assert.equal(isFiniteBackgroundTask({ type: 'monitor', status: 'running', tool: 'get_workflow_run' }), true);
});

test('isFiniteBackgroundTask: a monitor with neither server nor tool is a perpetual watch', () => {
  assert.equal(isFiniteBackgroundTask(ARTIFACT_WATCH), false);
  // Blank strings are not names.
  assert.equal(isFiniteBackgroundTask({ type: 'monitor', status: 'running', server: '', tool: '  ' }), false);
  // Nor are non-strings.
  assert.equal(isFiniteBackgroundTask({ type: 'monitor', status: 'running', server: 7, tool: null }), false);
});

test('isFiniteBackgroundTask: label matching is case- and whitespace-insensitive', () => {
  assert.equal(isFiniteBackgroundTask({ type: ' Shell ', status: 'running' }), true);
  assert.equal(isFiniteBackgroundTask({ type: 'mcp  TASK', status: 'running' }), true);
  assert.equal(isFiniteBackgroundTask({ type: 'MONITOR', status: 'running', tool: 'x' }), true);
});

test('isFiniteBackgroundTask: housekeeping, unknown labels, and junk are not held for', () => {
  for (const t of [DREAM, AUTO_MODE_SCAN, { type: 'monitor_ws', status: 'running' }, { type: 'cloud session', status: 'running' }, { status: 'running' }, {}, null, 'shell', 7]) {
    assert.equal(isFiniteBackgroundTask(t), false, `expected ${JSON.stringify(t)} not to be finite`);
  }
});

// --- shouldDeferRelease ---

test('shouldDeferRelease: Stop with in-flight work defers and reports the tasks', () => {
  const { defer, tasks, ignored } = shouldDeferRelease(stop([SHELL, SUBAGENT]));
  assert.equal(defer, true);
  assert.equal(tasks.length, 2);
  assert.deepEqual(ignored, []);
});

test('shouldDeferRelease: every allowlisted kind defers on its own', () => {
  for (const t of [SHELL, SUBAGENT, WORKFLOW, TEAMMATE, MCP_TASK, MCP_MONITOR]) {
    assert.equal(shouldDeferRelease(stop([t])).defer, true, `expected ${t.type} to defer`);
  }
});

test('shouldDeferRelease: an artifact live-updates watch alone releases (the idle-session case)', () => {
  // The bug this guards: a session that published an artifact carries this watch on every
  // Stop for the rest of its life. Holding for it kept a machine awake for the full 8h backstop
  // after the last turn ended.
  const { defer, tasks, ignored } = shouldDeferRelease(stop([ARTIFACT_WATCH]));
  assert.equal(defer, false);
  assert.deepEqual(tasks, []);
  assert.deepEqual(ignored, [ARTIFACT_WATCH]);
});

test('shouldDeferRelease: an artifact watch does not mask real work beside it', () => {
  const { defer, tasks, ignored } = shouldDeferRelease(stop([ARTIFACT_WATCH, SHELL]));
  assert.equal(defer, true);
  assert.deepEqual(tasks, [SHELL]);
  assert.deepEqual(ignored, [ARTIFACT_WATCH]);
});

test('shouldDeferRelease: housekeeping and unknown labels release and are reported as ignored', () => {
  const unknown = { id: 'u', type: 'something new', status: 'running', description: 'future kind' };
  const { defer, tasks, ignored } = shouldDeferRelease(stop([DREAM, AUTO_MODE_SCAN, unknown]));
  assert.equal(defer, false);
  assert.deepEqual(tasks, []);
  assert.equal(ignored.length, 3);
});

test('shouldDeferRelease: a finished finite task is neither held for nor reported as ignored', () => {
  const done = { ...SHELL, status: 'completed' };
  const { defer, tasks, ignored } = shouldDeferRelease(stop([done]));
  assert.equal(defer, false);
  assert.deepEqual(tasks, []);
  assert.deepEqual(ignored, []);
});

test('shouldDeferRelease: Stop with nothing in flight releases', () => {
  assert.equal(shouldDeferRelease(stop([])).defer, false);
  assert.equal(shouldDeferRelease(stop([{ id: 'a', status: 'completed' }])).defer, false);
});

test('shouldDeferRelease: Stop from an older Claude Code (no field) releases as before', () => {
  assert.equal(shouldDeferRelease(stop(undefined)).defer, false);
});

test('shouldDeferRelease: SessionEnd ALWAYS releases, even with work in flight', () => {
  // The session is gone, so nothing will ever come back to release the holder. Deferring here
  // would strand it until the max-lifetime backstop.
  const input = { ...stop([SHELL]), hook_event_name: 'SessionEnd' };
  assert.equal(shouldDeferRelease(input).defer, false);
});

test('shouldDeferRelease: unknown/absent hook_event_name releases (manual run, future events)', () => {
  assert.equal(shouldDeferRelease({ background_tasks: [SHELL] }).defer, false);
  assert.equal(shouldDeferRelease({ hook_event_name: 'SubagentStop', background_tasks: [SHELL] }).defer, false);
  assert.deepEqual(shouldDeferRelease(null), { defer: false, tasks: [], ignored: [] });
});

// --- summarizeBackgroundTasks (log line only; must never forge log lines) ---

test('summarizeBackgroundTasks: prefers command, falls back to description', () => {
  assert.equal(summarizeBackgroundTasks([SHELL]), 'shell(running): npm run build');
  assert.equal(summarizeBackgroundTasks([SUBAGENT]), 'subagent(pending): reviewing');
});

test('summarizeBackgroundTasks: collapses newlines so a description cannot forge a log line', () => {
  const out = summarizeBackgroundTasks([{ type: 'shell', status: 'running', command: 'a\nkeep-awake: fake' }]);
  assert.ok(!out.includes('\n'));
  assert.equal(out, 'shell(running): a keep-awake: fake');
});

test('summarizeBackgroundTasks: caps the list and counts the remainder', () => {
  const many = Array.from({ length: 5 }, (_, i) => ({ type: 'shell', status: 'running', command: `c${i}` }));
  assert.equal(summarizeBackgroundTasks(many), 'shell(running): c0, shell(running): c1, shell(running): c2, +2 more');
});

test('summarizeBackgroundTasks: tolerates missing fields and non-arrays', () => {
  assert.equal(summarizeBackgroundTasks([{}]), 'task(?)');
  assert.equal(summarizeBackgroundTasks(null), '');
});
