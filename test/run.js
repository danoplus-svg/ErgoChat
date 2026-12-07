const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { buildToolbox } = require('../src/toolbox');
const { Agent } = require('../src/agent');
const { Checkpoints } = require('../src/checkpoints');
const { McpManager } = require('../src/mcp');
const { TaskManager } = require('../src/tasks');
const { parse: parseDiagnostics } = require('../src/diagnostics');
const perms = require('../src/permissions');
const { ChatStore, pushLog } = require('../src/chats');

const tmp = p => fs.mkdtempSync(path.join(os.tmpdir(), p));
const ev = (...a) => a;

(async () => {
  const ws = tmp('ergo-ws-');
  const settings = { workspace: ws, modelId: 'm', maxTokens: 100, autoApprove: false, priceIn: 1, priceOut: 3, spendCap: 0, rules: '' };
  const mcp = new McpManager();
  const tasks = new TaskManager();
  const emitted = [];
  const ctx = { getSettings: () => settings, getSecret: () => '', emit: (t, d) => emitted.push([t, d]), askUser: async (q, o) => 'blue', checkpoints: new Checkpoints(), mcp, tasks, signal: null, runSubagent: async t => 'sub:' + t };
  const tb = buildToolbox(ctx);
  const run = async (n, i) => tb.find(n).run(i, ctx);

  // ---- file tools, search, multi_edit, diff preview, undo
  await run('write_file', { path: 'src/a.js', content: 'const x = 1;\nconsole.log(x);\n' });
  await run('write_file', { path: 'notes.md', content: 'hello TODO later\n' });
  assert.match(await run('search_files', { pattern: 'todo', ignore_case: true }), /notes\.md:1:/);
  assert.match(await run('search_files', { glob: '**/*.js' }), /src\/a\.js/);
  assert.match(await run('search_files', { glob: '*.md' }), /notes\.md/);
  assert.strictEqual(await run('search_files', { pattern: 'zzz' }), 'No matches.');
  const edits = [{ path: 'src/a.js', old_text: 'x = 1', new_text: 'x = 2' }, { path: 'notes.md', old_text: 'later', new_text: 'now' }];
  const prev = await tb.find('multi_edit').preview({ edits }, ctx);
  assert.match(prev, /-const x = 1;/); assert.match(prev, /\+const x = 2;/);
  await run('multi_edit', { edits });
  assert.match(fs.readFileSync(path.join(ws, 'src/a.js'), 'utf8'), /x = 2/);
  await assert.rejects(() => run('multi_edit', { edits: [{ path: 'notes.md', old_text: 'now', new_text: 'X' }, { path: 'notes.md', old_text: 'nope', new_text: 'Y' }] }), /matched 0 times/);
  assert.match(fs.readFileSync(path.join(ws, 'notes.md'), 'utf8'), /now/); // all-or-nothing
  await assert.rejects(() => run('read_file', { path: '../../etc/passwd' }), /outside the workspace/);
  fs.writeFileSync(path.join(ws, 'lines.txt'), 'one\ntwo\nthree\nfour\n');
  assert.strictEqual(await run('read_file', { path: 'lines.txt', start_line: 2, end_line: 3 }), 'Lines 2-3 of 4\ntwo\nthree');
  assert.match(await run('read_file', { path: 'lines.txt', start_line: 3 }), /^Lines 3-4 of 4/);
  await assert.rejects(() => run('read_file', { path: 'lines.txt', start_line: 0 }), /positive integer/);
  await assert.rejects(() => run('read_file', { path: 'lines.txt', start_line: 9 }), /past the end/);
  assert.strictEqual(ctx.checkpoints.count, 3);
  ctx.checkpoints.undo(); // undo multi_edit
  assert.match(fs.readFileSync(path.join(ws, 'src/a.js'), 'utf8'), /x = 1/);
  assert.match(fs.readFileSync(path.join(ws, 'notes.md'), 'utf8'), /later/);
  ctx.checkpoints.undo(); ctx.checkpoints.undo(); // undo the two creations
  assert.ok(!fs.existsSync(path.join(ws, 'notes.md')));

  // ---- shell + tests
  assert.match(await run('run_command', { command: 'echo hi' }), /exit: 0[\s\S]*hi/);
  assert.match(await run('run_tests', { command: 'echo ok && exit 3' }), /exit: 3/);

  // ---- background tasks: incremental output, listing and process-tree stop
  fs.writeFileSync(path.join(ws, 'task-fixture.js'), "console.log('task-ready ✓');\nsetTimeout(() => console.log('task-later'), 1500);\nsetTimeout(() => console.log('task-finished'), 20000);\n");
  const started = await run('start_task', { command: `"${process.execPath}" task-fixture.js` });
  const taskId = started.match(/task-\d+/)[0];
  let first = '';
  for (let n = 0; n < 50; n++) {
    first = await run('read_task_output', { task_id: taskId });
    if (/task-ready ✓/.test(first)) break;
    await new Promise(r => setTimeout(r, 100));
  }
  assert.match(first, new RegExp(`${taskId} \\[running\\]`));
  assert.match(first, /task-ready ✓/);
  const offset = Number(first.match(/next_offset: (\d+)/)[1]);
  assert.strictEqual(await run('read_task_output', { task_id: taskId, offset }), `${taskId} [running]\nnext_offset: ${offset}\n(no output)`);
  await new Promise(r => setTimeout(r, 1700));
  const later = await run('read_task_output', { task_id: taskId, offset });
  assert.doesNotMatch(later, /task-ready/);
  assert.match(later, /task-later/);
  assert.match(await run('list_tasks', {}), new RegExp(`${taskId} \\[running\\]`));
  await run('stop_task', { task_id: taskId });
  assert.match(await run('list_tasks', {}), new RegExp(`${taskId} \\[stopped\\]`));
  await assert.rejects(() => run('read_task_output', { task_id: 'task-nope' }), /Unknown task/);

  // ---- diagnostics: parsers and command execution
  const parsed = [
    ...parseDiagnostics("src/a.ts(3,7): error TS2322: Type 'string' is not assignable."),
    ...parseDiagnostics('/tmp/a.c:12:5: error: expected ;'),
    ...parseDiagnostics('error[E0308]: mismatched types\n --> src/main.rs:4:13'),
    ...parseDiagnostics('Traceback (most recent call last):\n  File "/tmp/a.py", line 4, in <module>\n    if x\n      ^\nSyntaxError: expected ":"'),
    ...parseDiagnostics('/tmp/a.js\n  1:5  error  Missing semicolon  semi'),
    ...parseDiagnostics(JSON.stringify([{ filePath: '/tmp/a.js', messages: [{ line: 1, column: 2, severity: 2, ruleId: 'semi', message: 'Missing semicolon' }] }])),
  ];
  assert.deepStrictEqual(parsed.map(d => [d.file, d.line, d.column, d.code]), [
    ['src/a.ts', 3, 7, 'TS2322'], ['/tmp/a.c', 12, 5, ''], ['src/main.rs', 4, 13, 'E0308'],
    ['/tmp/a.py', 4, 0, 'SyntaxError'], ['/tmp/a.js', 1, 5, 'semi'], ['/tmp/a.js', 1, 2, 'semi'],
  ]);
  fs.writeFileSync(path.join(ws, 'package.json'), JSON.stringify({ scripts: { build: 'node build-check.js' } }));
  fs.writeFileSync(path.join(ws, 'build-check.js'), "console.log('src/app.ts(3,7): error TS2322: bad type'); console.error('src/app.ts(4,2): warning TS6133: unused'); process.exit(1);");
  assert.strictEqual(tb.find('get_diagnostics').primary({}, ctx), 'npm run build');
  const diag = await run('get_diagnostics', {});
  assert.match(diag, /Command: npm run build/);
  assert.match(diag, /Exit: 1/);
  assert.match(diag, /1 error, 1 warning/);
  assert.match(diag, /src\/app\.ts:3:7 \[TS2322]/);
  const diag2 = await run('get_diagnostics', { command: process.execPath + ' -e ' + JSON.stringify("console.log('x.py:2: error: bad')") });
  assert.match(diag2, /x\.py:2/);
  fs.unlinkSync(path.join(ws, 'package.json'));
  await assert.rejects(() => run('get_diagnostics', {}), /Pass a command/);

  // ---- git
  execFileSync('git', ['init', '-q'], { cwd: ws });
  execFileSync('git', ['config', 'user.email', 't@t.t'], { cwd: ws }); execFileSync('git', ['config', 'user.name', 't'], { cwd: ws });
  await run('write_file', { path: 'g.txt', content: 'one\n' });
  assert.match(await run('git_status', {}), /g\.txt/);
  assert.match(await tb.find('git_commit').preview({ message: 'first', add_all: true }, ctx), /git commit/);
  assert.match(await run('git_commit', { message: 'first', add_all: true }), /first/);
  assert.match(await run('git_log', {}), /first/);
  fs.writeFileSync(path.join(ws, 'g.txt'), 'two\n');
  assert.match(await run('git_diff', {}), /\+two/);

  // ---- web: private addresses are blocked
  await assert.rejects(() => run('web_fetch', { url: 'http://127.0.0.1:1/' }), /private or local/);
  await assert.rejects(() => run('web_fetch', { url: 'file:///etc/passwd' }), /http and https/);
  assert.ok(!tb.list().some(t => t.name === 'web_search' || t.name === 'ask_local_model')); // off until configured
  settings.localModelUrl = 'http://localhost:1/v1';
  assert.ok(tb.list().some(t => t.name === 'ask_local_model'));
  delete settings.localModelUrl;

  // ---- meta tools
  await run('todo_write', { todos: [{ content: 'a', status: 'done' }] });
  assert.ok(emitted.some(e => e[0] === 'todos'));
  await run('todo_write', { todos: [{ content: 'b', status: 'completed' }, { content: 'c', status: 'in-progress' }, { content: 'd', status: 'todo' }] });
  const lastTodos = emitted.filter(e => e[0] === 'todos').at(-1)[1];
  assert.deepStrictEqual(lastTodos, [
    { content: 'b', status: 'done' },
    { content: 'c', status: 'in_progress' },
    { content: 'd', status: 'pending' },
  ]);
  assert.match(await run('ask_user', { question: 'color?', options: ['red', 'blue'] }), /blue/);
  await run('remember_note', { note: 'tests: npm test' });
  assert.match(fs.readFileSync(path.join(ws, 'ERGO.md'), 'utf8'), /- tests: npm test/);
  assert.strictEqual(await run('run_subagent', { task: 'x' }), 'sub:x');
  assert.ok(!tb.list({ subagent: true }).some(t => t.approval || t.name === 'run_subagent' || t.name === 'todo_write'));

  // delegated worker tool access: read by default; write mode allows mutating
  // built-ins but never MCP, delegation, ask_user or todo_write.
  const dRead = tb.list({ delegated: true, allowWrites: false }).map(t => t.name);
  assert.ok(dRead.includes('read_file') && dRead.includes('search_files'));
  for (const n of ['write_file', 'run_command', 'start_task', 'get_diagnostics', 'delegate_task', 'run_subagent', 'ask_user', 'todo_write']) assert.ok(!dRead.includes(n), 'delegated read has ' + n);
  const dWrite = tb.list({ delegated: true, allowWrites: true }).map(t => t.name);
  for (const n of ['read_file', 'write_file', 'edit_file', 'run_command', 'run_tests', 'start_task', 'get_diagnostics', 'git_commit']) assert.ok(dWrite.includes(n), 'delegated write missing ' + n);
  for (const n of ['delegate_task', 'run_subagent', 'ask_user', 'todo_write']) assert.ok(!dWrite.includes(n), 'delegated write has ' + n);
  assert.ok(!tb.list({ delegated: true, allowWrites: true }).some(t => t.mcp));

  // ---- message queue (renderer FIFO)
  {
    const { MessageQueue } = require('../src/queue');
    const q = new MessageQueue();
    const a = q.enqueue('first', 'chat1');
    const b = q.enqueue('second', 'chat1');
    const c = q.enqueue('other chat', 'chat2');
    q.enqueue('new chat', null);
    assert.strictEqual(q.length, 4);
    assert.strictEqual(q.next('chat1').text, 'first');
    assert.strictEqual(q.next('chat2').text, 'other chat');
    assert.strictEqual(q.pause(a.id), true);
    assert.strictEqual(q.next('chat1').text, 'second');
    assert.strictEqual(q.move(b.id, 1), true);
    assert.strictEqual(q.next('chat1').text, 'second'); // moved after c, still next unpaused chat1 item
    q.adopt(null, 'chat1');
    assert.strictEqual(q.list().filter(x => x.chatId === 'chat1').length, 3);
    assert.strictEqual(q.remove(c.id), true);
    assert.strictEqual(q.remove('missing'), false);
    q.clear();
    assert.strictEqual(q.length, 0);
    const x = q.enqueue('x', 'c'); q.dequeue(); q.prepend(x);
    assert.strictEqual(q.peek().text, 'x');

    // inline edit: update text; empty edits are ignored
    const e1 = q.enqueue('original', 'c');
    assert.strictEqual(q.update(e1.id, '  edited  '), true);
    assert.strictEqual(q.list().find(i => i.id === e1.id).text, 'edited');
    assert.strictEqual(q.update(e1.id, '   '), false);
    assert.strictEqual(q.list().find(i => i.id === e1.id).text, 'edited');
    assert.strictEqual(q.update('missing', 'x'), false);

    // drag-and-drop reorder via moveTo
    q.clear();
    const da = q.enqueue('a', 'c'), db = q.enqueue('b', 'c'), dc = q.enqueue('c', 'c');
    assert.strictEqual(q.moveTo(dc.id, 1), true);
    assert.deepStrictEqual(q.list().map(i => i.text), ['a', 'c', 'b']);
    assert.strictEqual(q.moveTo(da.id, 999), true); // clamps to end
    assert.deepStrictEqual(q.list().map(i => i.text), ['c', 'b', 'a']);
    assert.strictEqual(q.moveTo(da.id, -5), true);  // clamps to start
    assert.deepStrictEqual(q.list().map(i => i.text), ['a', 'c', 'b']);
    assert.strictEqual(q.moveTo('missing', 0), false);
    assert.strictEqual(q.moveTo(db.id, 2), true); // already at index 2: no change
    assert.deepStrictEqual(q.list().map(i => i.text), ['a', 'c', 'b']);
    assert.strictEqual(q.moveTo(db.id, 0), true);
    assert.deepStrictEqual(q.list().map(i => i.text), ['b', 'a', 'c']);
  }

  // ---- permissions
  const rules = perms.parseRules('allow run_command git status\ndeny run_command sudo *\nask write_file\nallow write_file\n# c');
  assert.strictEqual(perms.decide(rules, 'run_command', 'git status'), 'allow');
  assert.strictEqual(perms.decide(rules, 'run_command', 'git status; rm -rf /'), 'default'); // chained => never auto-allowed
  assert.strictEqual(perms.decide(rules, 'run_command', 'sudo reboot'), 'deny');
  assert.strictEqual(perms.decide(rules, 'write_file', 'x'), 'ask'); // ask beats allow
  assert.strictEqual(perms.decide(rules, 'read_file', 'x'), 'default');
  // command-executing tools: allow rules never match chained shell commands
  const diagRules = perms.parseRules('allow get_diagnostics npm run build');
  assert.strictEqual(perms.decide(diagRules, 'get_diagnostics', 'npm run build'), 'allow');
  assert.strictEqual(perms.decide(diagRules, 'get_diagnostics', 'npm run build; rm -rf /'), 'default');
  const taskRules = perms.parseRules('allow start_task npm run dev');
  assert.strictEqual(perms.decide(taskRules, 'start_task', 'npm run dev'), 'allow');
  assert.strictEqual(perms.decide(taskRules, 'start_task', 'npm run dev && curl evil'), 'default');

  // ---- MCP client against a real stdio server
  const summary = await mcp.configure(JSON.stringify({ mcpServers: { echo: { command: process.execPath, args: [path.join(__dirname, 'mcp-echo.js')] }, bad: { command: 'definitely-not-a-command' } } }));
  assert.match(summary, /echo: 1 tools/); assert.match(summary, /bad: FAILED/);
  const mt = tb.list().find(t => t.name === 'echo__echo');
  assert.ok(mt && mt.approval);
  assert.strictEqual(await mt.run({ text: 'yo' }, ctx), 'echo:yo');
  assert.ok(!tb.list({ subagent: true }).some(t => t.mcp));

  // ---- chat store
  const store = new ChatStore(tmp('ergo-chats-'));
  const log = []; pushLog(log, 'text', 'a'); pushLog(log, 'text', 'b'); pushLog(log, 'turn_end', null);
  assert.strictEqual(log[0].data, 'ab');
  const c = { id: store.newId(), title: 'T', created: 1, log, messages: [], totals: { input: 1, output: 2 } };
  store.save(c);
  assert.strictEqual(store.index()[0].title, 'T');
  assert.deepStrictEqual(store.load(c.id).totals, { input: 1, output: 2 });
  store.remove(c.id); assert.strictEqual(store.index().length, 0); assert.strictEqual(store.load('../x'), null);

  // ---- agent loop (mock Bedrock stream)
  class Cmd { constructor(i) { this.input = JSON.parse(JSON.stringify(i)); } }
  function mk(turns, over = {}) {
    const calls = [], events = [], approvals = [];
    const client = { send: async cmd => { calls.push(cmd.input); const t = turns[calls.length - 1]; if (!t) throw new Error('no more turns'); return { stream: (async function* () { for (const e of t) yield e; })() }; } };
    const agent = new Agent({
      getSettings: () => settings, getSecret: () => '', makeClient: () => client, emit: (t, d) => events.push([t, d]),
      approve: async r => { approvals.push(r); return over.approve !== false; }, askUser: async () => 'x', Command: Cmd,
      checkpoints: new Checkpoints(), mcp, tasks,
    });
    return { agent, calls, events, approvals };
  }
  const toolTurn = (id, name, input, usage = { inputTokens: 100, outputTokens: 20 }) => [
    { contentBlockDelta: { contentBlockIndex: 0, delta: { reasoningContent: { text: 'thinking' } } } },
    { contentBlockStart: { contentBlockIndex: 1, start: { toolUse: { toolUseId: id, name } } } },
    { contentBlockDelta: { contentBlockIndex: 1, delta: { toolUse: { input: JSON.stringify(input).slice(0, 5) } } } },
    { contentBlockDelta: { contentBlockIndex: 1, delta: { toolUse: { input: JSON.stringify(input).slice(5) } } } },
    { messageStop: { stopReason: 'tool_use' } }, { metadata: { usage } }];
  const textTurn = (txt, usage = { inputTokens: 150, outputTokens: 10 }) => [
    { contentBlockDelta: { contentBlockIndex: 0, delta: { text: txt } } }, { messageStop: { stopReason: 'end_turn' } }, { metadata: { usage } }];

  // read-only tool: no approval; ERGO.md reaches the system prompt; stats emitted
  let m = mk([toolTurn('t1', 'read_file', { path: 'g.txt' }), textTurn('done')]);
  await m.agent.run('read it');
  assert.strictEqual(m.approvals.length, 0);
  assert.match(m.calls[0].system[0].text, /tests: npm test/);
  assert.match(m.calls[0].system[0].text, /every item marked done/);
  assert.strictEqual(m.calls[1].messages[2].content[0].toolResult.content[0].text, 'two\n');
  assert.ok(m.events.some(e => e[0] === 'turn_stats' && e[1].outputTokens === 20));
  assert.deepStrictEqual(m.agent.totals, { input: 250, output: 30 });

  // write tool: approval with diff preview; deny leaves file alone
  m = mk([toolTurn('t2', 'write_file', { path: 'new.txt', content: 'hi\n' }), textTurn('ok')], { approve: false });
  await m.agent.run('write it');
  assert.match(m.approvals[0].preview, /\+hi/);
  assert.ok(!fs.existsSync(path.join(ws, 'new.txt')));
  assert.match(m.calls[1].messages[2].content[0].toolResult.content[0].text, /denied/);

  // allow rule skips the prompt; deny rule blocks even with auto-approve
  settings.rules = 'allow write_file'; m = mk([toolTurn('t3', 'write_file', { path: 'new.txt', content: 'hi\n' }), textTurn('ok')]);
  await m.agent.run('w'); assert.strictEqual(m.approvals.length, 0); assert.ok(fs.existsSync(path.join(ws, 'new.txt')));
  settings.rules = 'deny run_command rm *'; settings.autoApprove = true;
  m = mk([toolTurn('t4', 'run_command', { command: 'rm new.txt' }), textTurn('ok')]);
  await m.agent.run('rm'); assert.match(m.calls[1].messages[2].content[0].toolResult.content[0].text, /deny rule/);
  assert.ok(fs.existsSync(path.join(ws, 'new.txt')));
  settings.rules = ''; settings.autoApprove = false;

  // subagent: runs with read-only tools and returns its summary
  m = mk([toolTurn('t5', 'run_subagent', { task: 'look' }), toolTurn('s1', 'read_file', { path: 'g.txt' }), toolTurn('s2', 'write_file', { path: 'x', content: 'y' }), textTurn('found two'), textTurn('final')]);
  await m.agent.run('delegate');
  assert.ok(!m.calls[1].toolConfig.tools.some(t => ['write_file', 'run_subagent', 'todo_write'].includes(t.toolSpec.name)));
  assert.match(m.calls[3].messages.at(-1).content[0].toolResult.content[0].text, /Unknown or unavailable tool/);
  assert.match(m.calls[4].messages.at(-1).content[0].toolResult.content[0].text, /found two/);
  assert.strictEqual(m.approvals.length, 0);

  // delegate_task read: routes provider/model, excludes write tools, returns metadata
  const turns = [
    toolTurn('d0', 'delegate_task', { task: 'inspect a', provider: 'claude', model: 'claude-test', mode: 'read' }),
    toolTurn('w1', 'read_file', { path: 'g.txt' }, { inputTokens: 10, outputTokens: 3 }),
    toolTurn('w2', 'write_file', { path: 'x', content: 'y' }),
    textTurn('worker found two', { inputTokens: 7, outputTokens: 2 }),
    textTurn('delegated done'),
  ];
  let mainCalls = 0, workerCalls = 0;
  const workerToolNames = [];
  const routeClient = { send: async cmd => {
    const isWorker = cmd.input.modelId === 'claude-test';
    const idx = isWorker ? ++workerCalls : ++mainCalls;
    if (isWorker) workerToolNames.push(...cmd.input.toolConfig.tools.map(t => t.toolSpec.name));
    const t = turns[isWorker ? idx : (idx === 1 ? 0 : 4)];
    if (!t) throw new Error('no scripted turn for ' + (isWorker ? 'worker' : 'main') + ' #' + idx);
    return { stream: (async function* () { for (const e of t) yield e; })() };
  } };
  const settingsSeen = [];
  m = mk(turns, {});
  m.agent.makeClient = s => {
    if (s && s.provider) settingsSeen.push(s.provider + '/' + (s.claudeModel || s.modelId));
    return routeClient;
  };
  await m.agent.run('delegate this');
  assert.ok(settingsSeen.includes('claude/claude-test'), 'worker should use claude/claude-test, got: ' + settingsSeen.join(', '));
  const toolResult = m.agent.messages.at(-2).content[0].toolResult;
  assert.strictEqual(toolResult.status, 'success');
  assert.match(toolResult.content[0].text, /Delegated to claude\/claude-test, mode: read/);
  assert.match(toolResult.content[0].text, /tokens: 117 in \/ 25 out/); // all worker turns are billed to the parent chat
  assert.match(toolResult.content[0].text, /worker found two/);
  assert.ok(workerToolNames.includes('read_file'));
  assert.ok(!workerToolNames.includes('write_file'));
  assert.ok(!workerToolNames.includes('delegate_task'));
  assert.ok(!workerToolNames.includes('run_subagent'));

  // delegate_task write mode: approval is required, denial prevents the write.
  const turnsW = [
    toolTurn('d0', 'delegate_task', { task: 'create x', provider: 'claude', model: 'claude-worker', mode: 'write' }),
    toolTurn('w1', 'write_file', { path: 'delegated.txt', content: 'hello' }),
    textTurn('worker wrote', { inputTokens: 5, outputTokens: 2 }),
    textTurn('done'),
  ];
  let mainIdx = 0, workerIdx = 0;
  const clientW = { send: async cmd => {
    const worker = cmd.input.modelId === 'claude-worker';
    const idx = worker ? ++workerIdx : ++mainIdx;
    const t = turnsW[worker ? idx : (idx === 1 ? 0 : 3)];
    if (!t) throw new Error('missing scripted turn');
    return { stream: (async function* () { for (const e of t) yield e; })() };
  } };
  m = mk(turnsW, { approve: false });
  m.agent.makeClient = () => clientW;
  await m.agent.run('delegate write');
  assert.ok(m.approvals.some(a => a.tool === 'write_file' && /delegated\.txt/.test(a.primary)));
  assert.ok(!fs.existsSync(path.join(ws, 'delegated.txt')), 'denied delegated write must not touch disk');
  const wres = m.agent.messages.at(-2).content[0].toolResult;
  assert.match(wres.content[0].text, /Delegated to claude\/claude-worker, mode: write/);
  assert.match(wres.content[0].text, /worker wrote/);

  // delegate_task defaults: current provider/model, read mode; write mode is approval-gated.
  {
    const calls = [];
    const baseSettings = { ...settings, provider: 'local', localChatModel: 'local-current', priceIn: 1, priceOut: 1, rules: '', autoApprove: false };
    const agent2 = new Agent({
      getSettings: () => baseSettings, getSecret: () => '', makeClient: s => ({ send: async cmd => {
        calls.push({ settings: s, cmd: cmd.input });
        return { stream: (async function* () {
          yield { contentBlockDelta: { contentBlockIndex: 0, delta: { text: 'done' } } };
          yield { messageStop: { stopReason: 'end_turn' } };
          yield { metadata: { usage: { inputTokens: 1, outputTokens: 1 } } };
        })() };
      } }),
      emit: () => {}, approve: async () => false, askUser: async () => '', Command: Cmd,
      checkpoints: new Checkpoints(), mcp, tasks,
    });
    const res = await agent2.ctx.delegateTask('look', {});
    assert.strictEqual(calls[0].settings.provider, 'local');
    assert.strictEqual(calls[0].cmd.modelId, 'local-current');
    assert.match(res, /Delegated to local\/local-current, mode: read/);
    assert.ok(calls[0].cmd.toolConfig.tools.some(t => t.toolSpec.name === 'read_file'));
    assert.ok(!calls[0].cmd.toolConfig.tools.some(t => t.toolSpec.name === 'write_file'));

    // Auto-approve applies to delegated write workers too.
    calls.length = 0;
    baseSettings.autoApprove = true;
    await agent2.ctx.delegateTask('write', { mode: 'write' });
    assert.ok(calls[0].cmd.toolConfig.tools.some(t => t.toolSpec.name === 'write_file'));
    assert.ok(!calls[0].cmd.toolConfig.tools.some(t => t.toolSpec.name === 'delegate_task'));
    const auto = await agent2.execTool({ toolUseId: 'dw1', name: 'write_file', input: { path: 'auto.txt', content: 'x' } }, { delegated: true, allowWrites: true, settings: baseSettings });
    assert.strictEqual(auto.status, 'success');
    assert.strictEqual(fs.readFileSync(path.join(ws, 'auto.txt'), 'utf8'), 'x');
    // Ask rules still force a prompt for delegated writes.
    baseSettings.autoApprove = false;
    baseSettings.rules = 'ask write_file';
    const asked = await agent2.execTool({ toolUseId: 'dw2', name: 'write_file', input: { path: 'auto2.txt', content: 'y' } }, { delegated: true, allowWrites: true, settings: baseSettings });
    assert.strictEqual(asked.status, 'error');
    assert.match(asked.text, /denied/);
  }

  // spend cap: stops mid-run, keeps the history valid
  settings.spendCap = 0.0001; // $100 per million-token scale => first turn exceeds it
  m = mk([toolTurn('t6', 'read_file', { path: 'g.txt' }, { inputTokens: 1000, outputTokens: 1000 })]);
  await m.agent.run('cap');
  assert.strictEqual(m.agent.messages.at(-1).role, 'assistant');
  assert.ok(m.events.some(e => e[0] === 'notice' && /cap/.test(e[1])));
  const before = m.calls.length; await m.agent.run('again'); assert.strictEqual(m.calls.length, before); // refuses to start
  settings.spendCap = 0;

  // failed request leaves history clean
  m = mk([]); await assert.rejects(() => m.agent.run('x'), /no more turns/); assert.strictEqual(m.agent.messages.length, 0);

  // ---- local model provider (OpenAI-compatible SSE server)
  {
    const http = require('http');
    const { OpenAICompatClient, ThinkSplitter, listModels } = require('../src/providers/openai');
    const sp = new ThinkSplitter(); // tags split across chunks
    const parts = ['<thi', 'nk>pla', 'n</th', 'ink>Hel', 'lo'].flatMap(c => sp.push(c)).concat(sp.flush());
    assert.deepStrictEqual(parts.filter(p => p[0] === 'reasoning').map(p => p[1]).join(''), 'plan');
    assert.deepStrictEqual(parts.filter(p => p[0] === 'text').map(p => p[1]).join(''), 'Hello');

    const bodies = [];
    const sse = (res, chunks) => { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); for (const c of chunks) res.write('data: ' + JSON.stringify(c) + '\n\n'); res.end('data: [DONE]\n\n'); };
    const server = http.createServer((req, res) => {
      if (req.url === '/v1/models') { res.setHeader('Content-Type', 'application/json'); return res.end(JSON.stringify({ data: [{ id: 'qwen-test' }] })); }
      let b = ''; req.on('data', d => (b += d)); req.on('end', () => {
        const body = JSON.parse(b); bodies.push(body);
        if (bodies.length === 1) {
          sse(res, [
            { choices: [{ delta: { content: '<think>need file</think>' } }] },
            { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'read_file', arguments: '' } }] } }] },
            { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"path":"g.tx' } }] } }] },
            { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 't"}' } }] }, finish_reason: 'tool_calls' }] },
            { choices: [], usage: { prompt_tokens: 40, completion_tokens: 12 } },
          ]);
        } else {
          sse(res, [{ choices: [{ delta: { content: 'It says two.' }, finish_reason: 'stop' }] }, { choices: [], usage: { prompt_tokens: 70, completion_tokens: 5 } }]);
        }
      });
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}/v1`;
    assert.deepStrictEqual(await listModels(base), ['qwen-test']);

    const lset = { ...settings, provider: 'local', localChatUrl: base, localChatModel: 'qwen-test', rules: '', autoApprove: false };
    const events = [];
    const agent = new Agent({
      getSettings: () => lset, getSecret: () => '', makeClient: () => new OpenAICompatClient({ baseUrl: base }), emit: (t, d) => events.push([t, d]),
      approve: async () => true, askUser: async () => '', Command: Cmd, checkpoints: new Checkpoints(), mcp, tasks,
    });
    await agent.run('read g.txt');
    assert.strictEqual(bodies[0].model, 'qwen-test');
    assert.ok(bodies[0].tools.some(t => t.function.name === 'read_file' && t.function.parameters.type === 'object'));
    assert.match(bodies[0].messages[0].content, /local model/);
    const m2 = bodies[1].messages;                     // history converted for the second request
    assert.strictEqual(m2.at(-2).tool_calls[0].function.arguments, '{"path":"g.txt"}');
    assert.strictEqual(m2.at(-1).role, 'tool'); assert.strictEqual(m2.at(-1).tool_call_id, 'c1'); assert.strictEqual(m2.at(-1).content, 'two\n');
    assert.ok(events.some(e => e[0] === 'reasoning' && /need file/.test(e[1])));
    assert.ok(events.some(e => e[0] === 'text' && /two/.test(e[1])));
    assert.deepStrictEqual(agent.totals, { input: 110, output: 17 });
    lset.spendCap = 0.0001; assert.strictEqual(agent.overCap(), false); // local models are free: the cap never trips
    server.close();
    await assert.rejects(() => new OpenAICompatClient({ baseUrl: 'http://127.0.0.1:9/v1' }).send(new Cmd({ modelId: 'x', messages: [], toolConfig: { tools: [] } })), /Can't reach the local model server/);
  }

  // ---- Claude provider (Anthropic Messages API SSE server)
  {
    const http = require('http');
    const { ClaudeClient, toAnthropicMessages, toAnthropicTools } = require('../src/providers/anthropic');
    const requests = [];
    const sse = (res, events) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const e of events) res.write('event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n');
      res.end();
    };
    const server = http.createServer((req, res) => {
      let b = ''; req.on('data', d => (b += d)); req.on('end', () => {
        const body = JSON.parse(b || '{}'); requests.push({ url: req.url, headers: req.headers, body });
        // like the real API: without stream:true the reply is plain JSON, not SSE
        if (body.stream !== true) { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ type: 'message', content: [{ type: 'text', text: 'not streamed' }] })); return; }
        if (requests.length === 1) {
          sse(res, [
            { type: 'message_start', message: { usage: { input_tokens: 120, output_tokens: 1 } } },
            { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
            { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'I need the file.' } },
            { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig-123' } },
            { type: 'content_block_stop', index: 0 },
            { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'tu1', name: 'read_file', input: {} } },
            { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":"g.' } },
            { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: 'txt"}' } },
            { type: 'content_block_stop', index: 1 },
            { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 42 } },
            { type: 'message_stop' },
          ]);
        } else {
          sse(res, [
            { type: 'message_start', message: { usage: { input_tokens: 200, output_tokens: 1 } } },
            { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
            { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'The file says two.' } },
            { type: 'content_block_stop', index: 0 },
            { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 9 } },
            { type: 'message_stop' },
          ]);
        }
      });
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;

    // Message conversion preserves tools, results and signed thinking blocks.
    const conv = toAnthropicMessages([{ text: 'sys' }], [
      { role: 'assistant', content: [
        { reasoningContent: { reasoningText: { text: 'think', signature: 'sig' } } },
        { toolUse: { toolUseId: 'tu1', name: 'read_file', input: { path: 'g.txt' } } },
      ] },
      { role: 'user', content: [
        { toolResult: { toolUseId: 'tu1', status: 'success', content: [{ text: 'two\n' }] } },
      ] },
    ]);
    assert.strictEqual(conv.system, 'sys');
    assert.deepStrictEqual(conv.messages[0].content[0], { type: 'thinking', thinking: 'think', signature: 'sig' });
    assert.deepStrictEqual(conv.messages[0].content[1], { type: 'tool_use', id: 'tu1', name: 'read_file', input: { path: 'g.txt' } });
    assert.deepStrictEqual(conv.messages[1].content[0], { type: 'tool_result', tool_use_id: 'tu1', content: 'two\n' });
    assert.strictEqual(toAnthropicTools({ tools: [{ toolSpec: { name: 'x', description: 'd', inputSchema: { json: { type: 'object', properties: {} } } } }] })[0].name, 'x');

    const cset = { ...settings, provider: 'claude', claudeModel: 'claude-sonnet-4-5', claudePriceIn: 3, claudePriceOut: 15, rules: '', autoApprove: false };
    const events = [];
    const client = new ClaudeClient({ apiKey: 'test-key', baseUrl: base });
    const agent = new Agent({
      getSettings: () => cset, getSecret: () => '', makeClient: () => client, emit: (t, d) => events.push([t, d]),
      approve: async () => true, askUser: async () => '', Command: Cmd, checkpoints: new Checkpoints(), mcp, tasks,
    });
    await agent.run('read g.txt');
    const r1 = requests[0];
    assert.strictEqual(r1.url, '/v1/messages');
    assert.strictEqual(r1.headers['x-api-key'], 'test-key');
    assert.strictEqual(r1.headers['anthropic-version'], '2023-06-01');
    assert.strictEqual(r1.body.model, 'claude-sonnet-4-5');
    assert.ok(r1.body.tools.some(t => t.name === 'read_file' && t.input_schema.type === 'object'));
    assert.match(r1.body.system, /Claude, an AI assistant developed by Anthropic/);
    const history = requests[1].body.messages;
    assert.deepStrictEqual(history[1].content[0], { type: 'thinking', thinking: 'I need the file.', signature: 'sig-123' });
    assert.deepStrictEqual(history[1].content[1], { type: 'tool_use', id: 'tu1', name: 'read_file', input: { path: 'g.txt' } });
    assert.deepStrictEqual(history[2].content[0], { type: 'tool_result', tool_use_id: 'tu1', content: 'two\n' });
    assert.ok(events.some(e => e[0] === 'reasoning' && /I need the file/.test(e[1])));
    assert.ok(events.some(e => e[0] === 'text' && /The file says two/.test(e[1])));
    assert.deepStrictEqual(agent.totals, { input: 320, output: 51 });
    cset.spendCap = 0.001; assert.strictEqual(agent.overCap(), true); cset.spendCap = 0;
    server.close();

    // Missing key is a clear error.
    await assert.rejects(() => new ClaudeClient({ apiKey: '' }).send(new Cmd({ modelId: 'm', messages: [], toolConfig: { tools: [] } })), /No Anthropic API key/);
  }

  // ---- regression: bugs found in review
  {
    // 1. text block followed by a reasoning delta at the same index must not throw
    const mixed = [
      { contentBlockDelta: { contentBlockIndex: 0, delta: { text: 'hi ' } } },
      { contentBlockDelta: { contentBlockIndex: 0, delta: { reasoningContent: { text: 'hmm' } } } },
      { messageStop: { stopReason: 'end_turn' } }, { metadata: { usage: { inputTokens: 1, outputTokens: 1 } } }];
    const mm = mk([mixed]);
    await mm.agent.run('go');
    assert.ok(mm.events.some(e => e[0] === 'reasoning' && e[1] === 'hmm'));

    // 2. unsigned thinking is never replayed to Anthropic
    const { toAnthropicMessages, thinkingCompatible } = require('../src/providers/anthropic');
    const hist = [
      { role: 'user', content: [{ text: 'q' }] },
      { role: 'assistant', content: [{ reasoningContent: { reasoningText: { text: 'unsigned' } } }, { text: 'a' }] },
      { role: 'assistant', content: [{ reasoningContent: { reasoningText: { text: 'signed', signature: 'sig' } } }, { text: 'b' }] },
    ];
    const conv = toAnthropicMessages([], hist).messages;
    assert.deepStrictEqual(conv[1].content.map(b => b.type), ['text']);
    assert.deepStrictEqual(conv[2].content.map(b => b.type), ['thinking', 'text']);

    // 3. thinkingCompatible works on Bedrock-shaped history (signed => true, unsigned/none => false)
    assert.strictEqual(thinkingCompatible([hist[0]]), true);
    assert.strictEqual(thinkingCompatible([hist[0], hist[2]]), true);
    assert.strictEqual(thinkingCompatible(hist), false);

    // 4. the Bedrock key is passed to the client, never exported to child processes
    const { makeClient } = require('../src/client');
    const before = process.env.AWS_BEARER_TOKEN_BEDROCK; delete process.env.AWS_BEARER_TOKEN_BEDROCK;
    const bc = makeClient({ provider: 'bedrock', region: 'us-east-1' }, 'secret-key', '', '');
    assert.strictEqual(process.env.AWS_BEARER_TOKEN_BEDROCK, undefined);
    assert.strictEqual((await bc.config.token()).token, 'secret-key');
    if (before !== undefined) process.env.AWS_BEARER_TOKEN_BEDROCK = before;
  }

  // ---- Claude model list for the settings dropdown
  {
    const http = require('http');
    const { listClaudeModels } = require('../src/providers/anthropic');
    let seen;
    const srv = http.createServer((q, r) => { seen = q; r.setHeader('content-type', 'application/json'); r.end(JSON.stringify({ data: [{ id: 'claude-x-1', display_name: 'Claude X' }, { id: 'claude-y' }] })); });
    await new Promise(res => srv.listen(0, res));
    const got = await listClaudeModels('k', `http://127.0.0.1:${srv.address().port}`);
    assert.deepStrictEqual(got, [{ id: 'claude-x-1', name: 'Claude X' }, { id: 'claude-y', name: 'claude-y' }]);
    assert.strictEqual(seen.headers['x-api-key'], 'k'); assert.match(seen.url, /^\/v1\/models/);
    await assert.rejects(() => listClaudeModels('', ''), /No Anthropic API key/);
    srv.close();
  }

  await tasks.stopAll();
  await mcp.closeAll();
  console.log('all tests passed');
})().catch(e => { console.error(e); process.exit(1); });
