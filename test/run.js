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

  // ---- attachments: helpers, limits, provider conversion, PDF text, persistence, no base64 in logs
  {
    const http = require('http');
    const A = require('../src/attachments');
    const { extractPdfText } = require('../src/pdf');
    const { toAnthropicMessages, ClaudeClient } = require('../src/providers/anthropic');
    const { toOpenAIMessages, documentTexts, OpenAICompatClient } = require('../src/providers/openai');
    const { BedrockClient, toConverseMessages, friendlyError } = require('../src/providers/bedrock');
    const { ConverseStreamCommand } = require('@aws-sdk/client-bedrock-runtime');
    const { MessageQueue } = require('../src/queue');
    const L = A.LIMITS;

    // A tiny hand-built PDF: one page per string ('' = a page with no text, like a scan).
    // padBytes adds an unused stream so the file can be made large.
    function makePdf(pages, padBytes = 0) {
      const objs = [];
      const add = o => { objs.push(o); return objs.length; };
      const font = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
      if (padBytes) add(`<< /Length ${padBytes} >>\nstream\n${'x'.repeat(padBytes)}\nendstream`);
      const pagesId = objs.length + 1 + pages.length * 2;
      const kids = [];
      for (const t of pages) {
        const stream = t ? `BT /F1 18 Tf 40 100 Td (${t.replace(/([()\\])/g, '\\$1')}) Tj ET` : '0 0 m 10 10 l S';
        const c = add(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
        kids.push(add(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 300 200] /Contents ${c} 0 R /Resources << /Font << /F1 ${font} 0 R >> >> >>`));
      }
      add(`<< /Type /Pages /Kids [${kids.map(k => k + ' 0 R').join(' ')}] /Count ${kids.length} >>`);
      const cat = add(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`);
      let out = '%PDF-1.4\n'; const offs = [];
      objs.forEach((o, i) => { offs.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
      const xref = out.length;
      out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + offs.map(o => String(o).padStart(10, '0') + ' 00000 n \n').join('');
      out += `trailer\n<< /Size ${objs.length + 1} /Root ${cat} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
      return Buffer.from(out, 'latin1');
    }
    const PNG_HEAD = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const fakeImage = (head, n) => Buffer.concat([head, require('crypto').randomBytes(n)]).toString('base64');
    const pngB64 = fakeImage(PNG_HEAD, 600);
    const jpgB64 = fakeImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0]), 300);
    const pdfBuf = makePdf(['Hello PDF world', 'Second page (x)']);
    const pdfB64 = pdfBuf.toString('base64');
    const scanB64 = makePdf(['']).toString('base64');

    // classification by extension, MIME type and content
    assert.deepStrictEqual(['a.PNG', 'b.jpg', 'c.webp', 'd.gif'].map(n => A.classify(n, '')), ['image', 'image', 'image', 'image']);
    assert.deepStrictEqual(['x.pdf', 'a.md', 'a.rs', 'Makefile', '.gitignore', 'q.sql'].map(n => A.classify(n, '')), ['pdf', 'text', 'text', 'text', 'text', 'text']);
    assert.strictEqual(A.classify('noext', 'text/plain'), 'text');
    assert.strictEqual(A.classify('scan', 'application/pdf'), 'pdf');
    assert.strictEqual(A.classify('a.docx', ''), 'unsupported');
    assert.strictEqual(A.classify('a.bmp', 'image/bmp'), 'unsupported');
    assert.strictEqual(A.classify('data.zzz', ''), 'unknown');
    assert.strictEqual(A.sniffImageFormat(PNG_HEAD), 'png');
    assert.strictEqual(A.sniffImageFormat(Buffer.from('GIF89a..')), 'gif');
    assert.strictEqual(A.sniffImageFormat(Buffer.from('RIFF0000WEBPVP8 ')), 'webp');
    assert.strictEqual(A.sniffImageFormat(Buffer.from('hello world!')), null);
    assert.strictEqual(A.isPdf(pdfBuf), true);
    assert.strictEqual(A.isPdf(Buffer.from('not a pdf')), false);

    // NUL bytes mean binary; unknown types must be valid UTF-8
    assert.strictEqual(A.hasNul(Buffer.from([65, 0, 66])), true);
    assert.strictEqual(A.hasNul(Buffer.from('plain text')), false);
    assert.strictEqual(A.looksLikeText(Buffer.from('héllo ✓')), true);
    assert.strictEqual(A.looksLikeText(Buffer.from([0xff, 0xfe, 0x80])), false);
    assert.strictEqual(A.looksLikeText(Buffer.from('aé').subarray(0, 2)), true);   // cut inside a character: still text

    // text inlining: fenced block labeled with the file name
    const block = A.textFileBlock('notes.md', '# Title\nbody');
    assert.strictEqual(block, 'Attached file: notes.md\n```md\n# Title\nbody\n```');
    assert.match(A.textFileBlock('a.txt', 'has ``` inside'), /^Attached file: a\.txt\n````\nhas ``` inside\n````$/);   // longer fence
    assert.strictEqual(A.safeName('../../etc/pass`wd\n.txt'), "pass'wd .txt");
    // truncation at 100 KB, never inside a character, with a clear marker
    const bigBytes = Buffer.from('é'.repeat(80000));   // 160 KB of two-byte characters
    const dec = A.decodeText(bigBytes.subarray(0, L.textBytes), bigBytes.length);
    assert.strictEqual(dec.truncated, true);
    assert.ok(Buffer.byteLength(dec.text) <= L.textBytes);
    assert.ok(!dec.text.includes('�'));
    assert.deepStrictEqual(A.decodeText(Buffer.from('﻿short'), 8), { text: 'short', truncated: false });
    const cut = A.truncateUtf8('é'.repeat(80000), L.textBytes);
    assert.strictEqual(cut.truncated, true); assert.strictEqual(Buffer.byteLength(cut.text), L.textBytes);
    assert.deepStrictEqual(A.truncateUtf8('small', L.textBytes), { text: 'small', truncated: false });

    // Bedrock document names: letters, digits, single spaces, hyphens, parentheses, square brackets
    assert.strictEqual(A.sanitizeDocName('Q3  report_v2.final (draft) [1].pdf'), 'Q3 report v2 final (draft) [1] pdf');
    assert.strictEqual(A.sanitizeDocName('日本語'), 'document');
    assert.strictEqual(A.sanitizeDocName('../a/b\\weird   name!!.pdf'), 'weird name pdf');
    assert.match(A.sanitizeDocName('x'.repeat(500) + ' __ $$ a'), /^[A-Za-z0-9\-()[\]]+( [A-Za-z0-9\-()[\]]+)*$/);

    // main-process validation: builds blocks, enforces every limit
    const ok = A.normalizeAttachments([
      { kind: 'text', name: 'big.log', text: 'é'.repeat(80000), size: 160000 },
      { kind: 'image', name: 'shot.png', data: pngB64, thumb: 'data:image/png;base64,AAAA' },
      { kind: 'pdf', name: 'Q3 report_v2.pdf', data: pdfB64 },
      { kind: 'text', name: 'a.py', text: 'print(1)\n' },
    ]);
    assert.ok(!ok.error, ok.error);
    assert.deepStrictEqual(ok.blocks.map(b => Object.keys(b)[0]), ['image', 'document', 'text', 'text']);
    assert.deepStrictEqual(ok.blocks[0], { image: { format: 'png', source: { bytes: pngB64 } } });
    assert.deepStrictEqual(ok.blocks[1], { document: { format: 'pdf', name: 'Q3 report v2', source: { bytes: pdfB64 } } });
    assert.match(ok.blocks[2].text, /^Attached file: big\.log\n```\n/);
    assert.match(ok.blocks[2].text, /\n\[truncated\] Only the first 100 KB of 156 KB of big\.log is included\.$/);
    assert.ok(Buffer.byteLength(ok.blocks[2].text) < L.textBytes + 200);
    assert.strictEqual(ok.blocks[3].text, 'Attached file: a.py\n```py\nprint(1)\n```');
    assert.deepStrictEqual(ok.meta.map(m => [m.kind, m.name, !!m.truncated, !!m.thumb]), [['text', 'big.log', true, false], ['image', 'shot.png', false, true], ['pdf', 'Q3 report_v2.pdf', false, false], ['text', 'a.py', false, false]]);
    assert.strictEqual(ok.meta[1].size, 608);
    assert.deepStrictEqual(A.normalizeAttachments(undefined), { blocks: [], meta: [] });
    const bad = list => A.normalizeAttachments(list).error;
    assert.match(bad([{ kind: 'text', name: 'bin.txt', text: 'a\u0000b' }]), /binary file \(it contains NUL bytes\)/);
    assert.match(bad([{ kind: 'text', name: 'e.txt', text: '' }]), /"e\.txt" is empty/);
    assert.match(bad(Array.from({ length: 11 }, (_, i) => ({ kind: 'text', name: i + '.txt', text: 'x' }))), /Too many attachments \(11\)\. The limit is 10/);
    assert.match(bad([{ kind: 'image', name: 'x.png', data: Buffer.from('plain text, not an image').toString('base64') }]), /not a PNG, JPEG, GIF or WebP image/);
    assert.match(bad([{ kind: 'image', name: 'x.png', data: 'not base64!' }]), /could not be read/);
    assert.match(bad([{ kind: 'image', name: 'huge.png', data: Buffer.concat([PNG_HEAD, Buffer.alloc(L.imageBytes)]).toString('base64') }]), /"huge\.png" is 5\.0 MB\. Images can be up to 5\.0 MB each/);
    assert.match(bad([{ kind: 'pdf', name: 'fake.pdf', data: Buffer.from('hello').toString('base64') }]), /does not look like a valid PDF/);
    assert.match(bad([{ kind: 'pdf', name: 'big.pdf', data: Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(L.pdfBytes)]).toString('base64') }]), /PDFs can be up to 20 MB each/);
    assert.match(bad([{ kind: 'exe', name: 'a.exe', data: 'AAAA' }]), /not a supported attachment type/);
    assert.match(bad('nope'), /could not be read/);
    const fourMb = Buffer.concat([PNG_HEAD, Buffer.alloc(4.5 * 1024 * 1024)]).toString('base64');
    assert.match(bad(Array.from({ length: 5 }, (_, i) => ({ kind: 'image', name: i + '.png', data: fourMb }))), /add up to 23 MB\. The limit is 20 MB per message/);
    // a thumbnail that is not a small image data URL is dropped, not stored
    assert.ok(!A.normalizeAttachments([{ kind: 'image', name: 'x.png', data: pngB64, thumb: 'javascript:alert(1)' }]).meta[0].thumb);
    assert.ok(!A.normalizeAttachments([{ kind: 'image', name: 'x.png', data: pngB64, thumb: 'data:image/png;base64,' + 'A'.repeat(L.thumbChars) }]).meta[0].thumb);

    // user message content: attachments first, then the typed text; attachments alone are allowed
    assert.deepStrictEqual(A.buildUserContent('hi', []), [{ text: 'hi' }]);
    assert.deepStrictEqual(A.buildUserContent('', ok.blocks.slice(0, 1)), [ok.blocks[0]]);
    const userMsg = { role: 'user', content: A.buildUserContent('What is this?', ok.blocks) };
    const history = [userMsg, { role: 'assistant', content: [{ text: 'A picture.' }] }];

    // PDF text extraction (main process), including a scanned PDF with no text layer
    const pt = await extractPdfText(pdfB64);
    assert.deepStrictEqual(pt, { text: 'Hello PDF world\nSecond page (x)', pages: 2, hasText: true });
    assert.strictEqual((await extractPdfText(pdfBuf)).text, pt.text);
    const scan = await extractPdfText(scanB64);
    assert.strictEqual(scan.hasText, false); assert.strictEqual(scan.pages, 1);
    assert.match((await extractPdfText(Buffer.from('%PDF-1.4 garbage'))).error, /damaged or not a valid PDF/);
    assert.strictEqual(A.pdfTextBlock('r.pdf', pt), 'Text extracted from PDF (2 pages): r.pdf\n```\nHello PDF world\nSecond page (x)\n```');
    assert.match(A.pdfTextBlock('s.pdf', scan), /"s\.pdf" has no text layer \(it looks like a scanned document\)/);
    const longPdf = A.pdfTextBlock('l.pdf', { text: 'word '.repeat(40000), pages: 9, hasText: true });
    assert.match(longPdf, /\[truncated\] Only the first 100 KB of 195 KB/);

    // Claude (Anthropic Messages API): base64 image and document blocks before the text
    const conv = toAnthropicMessages([], history).messages;
    assert.deepStrictEqual(conv[0].content[0], { type: 'image', source: { type: 'base64', media_type: 'image/png', data: pngB64 } });
    assert.deepStrictEqual(conv[0].content[1], { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pdfB64 } });
    assert.strictEqual(conv[0].content[2].type, 'text');
    assert.match(conv[0].content[2].text, /^Attached file: big\.log[\s\S]*Attached file: a\.py[\s\S]*\nWhat is this\?$/);
    assert.strictEqual(conv[0].content.length, 3);
    assert.deepStrictEqual(toAnthropicMessages([], [{ role: 'user', content: [{ image: { format: 'jpeg', source: { bytes: jpgB64 } } }] }]).messages,
      [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: jpgB64 } }] }]);

    // One mock HTTP server for the Claude and local-model request bodies.
    const bodies = [];
    let failWith = null;
    const server = http.createServer((req, res) => {
      let b = ''; req.on('data', d => (b += d)); req.on('end', () => {
        bodies.push({ url: req.url, body: JSON.parse(b) });
        if (failWith) { res.writeHead(failWith.status, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify(failWith.body)); }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        if (req.url === '/v1/messages') {
          for (const e of [
            { type: 'message_start', message: { usage: { input_tokens: 5, output_tokens: 1 } } },
            { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
            { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
          ]) res.write('data: ' + JSON.stringify(e) + '\n\n');
          res.end();
        } else {
          res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }) + '\n\n');
          res.end('data: [DONE]\n\n');
        }
      });
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const drain = async res => { for await (const _ of res.stream) { /* consume */ } };
    const cmdFor = messages => new Cmd({ modelId: 'm', messages, system: [{ text: 'sys' }], toolConfig: { tools: [] } });

    await drain(await new ClaudeClient({ apiKey: 'k', baseUrl: origin }).send(cmdFor(history)));
    const cbody = bodies.at(-1).body;
    assert.deepStrictEqual(cbody.messages[0].content.map(b => b.type), ['image', 'document', 'text']);
    assert.strictEqual(cbody.messages[0].content[0].source.data, pngB64);
    assert.strictEqual(cbody.messages[0].content[1].source.media_type, 'application/pdf');

    // Local OpenAI-compatible models: image_url parts; PDFs arrive as extracted text
    assert.strictEqual(toOpenAIMessages([], [{ role: 'user', content: [{ text: 'plain' }] }])[0].content, 'plain');   // unchanged without images
    const docTexts = await documentTexts(history);
    const om = toOpenAIMessages([{ text: 'sys' }], history, { docTexts });
    assert.strictEqual(om[1].role, 'user');
    assert.ok(Array.isArray(om[1].content));
    assert.deepStrictEqual(om[1].content.map(p => p.type), ['text', 'image_url']);
    assert.deepStrictEqual(om[1].content[1], { type: 'image_url', image_url: { url: 'data:image/png;base64,' + pngB64 } });
    assert.match(om[1].content[0].text, /Text extracted from PDF \(2 pages\): Q3 report v2\n```\nHello PDF world/);
    assert.match(om[1].content[0].text, /What is this\?$/);
    assert.ok(!JSON.stringify(om).includes(pdfB64.slice(0, 60)), 'the PDF file itself is never sent to a local model');
    assert.deepStrictEqual(toOpenAIMessages([], [{ role: 'user', content: [{ image: { format: 'webp', source: { bytes: 'QUJD' } } }] }])[0].content,
      [{ type: 'image_url', image_url: { url: 'data:image/webp;base64,QUJD' } }]);
    const pdfOnly = [{ role: 'user', content: [{ document: { format: 'pdf', name: 'scan', source: { bytes: scanB64 } } }, { text: 'read it' }] }];
    const scanMsg = toOpenAIMessages([], pdfOnly, { docTexts: await documentTexts(pdfOnly) })[0];
    assert.strictEqual(typeof scanMsg.content, 'string');   // no images: content stays a string
    assert.match(scanMsg.content, /"scan" has no text layer[\s\S]*read it$/);

    const local = new OpenAICompatClient({ baseUrl: origin + '/v1' });
    await drain(await local.send(cmdFor(history)));
    const lbody = bodies.at(-1).body;
    assert.strictEqual(lbody.messages[1].content[1].image_url.url, 'data:image/png;base64,' + pngB64);
    assert.match(lbody.messages[1].content[0].text, /Hello PDF world/);
    // an image-related server error becomes a clear hint, without any file data in it
    failWith = { status: 400, body: { error: { message: 'This model does not support image input.' } } };
    const lerr = await local.send(cmdFor(history)).catch(e => e);
    assert.match(lerr.message, /^This local model may not support images\. Use a vision-capable model\./);
    assert.ok(!lerr.message.includes(pngB64.slice(40, 100)));
    // the same server error without images in the chat keeps the normal message
    const lerr2 = await local.send(cmdFor([{ role: 'user', content: [{ text: 'hi' }] }])).catch(e => e);
    assert.match(lerr2.message, /^Local model server error HTTP 400/);
    failWith = { status: 413, body: { error: { type: 'request_too_large', message: 'Request exceeds the maximum size' } } };
    await assert.rejects(() => new ClaudeClient({ apiKey: 'k', baseUrl: origin }).send(cmdFor(history)), /too large[\s\S]*32 MB per request/);
    failWith = null;
    server.close();

    // local models: the agent tells the user when an attached PDF has no text layer
    {
      const lset = { ...settings, provider: 'local', localChatModel: 'q', rules: '' };
      const notes = [];
      const agentL = new Agent({
        getSettings: () => lset, getSecret: () => '', emit: (t, d) => { if (t === 'notice') notes.push(d); }, approve: async () => true, askUser: async () => '',
        makeClient: () => ({ send: async () => ({ stream: (async function* () { for (const e of textTurn('ok')) yield e; })() }) }),
        Command: Cmd, checkpoints: new Checkpoints(), mcp, tasks,
      });
      await agentL.run('read it', undefined, A.normalizeAttachments([{ kind: 'pdf', name: 'scan.pdf', data: scanB64 }, { kind: 'pdf', name: 'good.pdf', data: pdfB64 }]).blocks);
      assert.strictEqual(notes.length, 1);
      assert.match(notes[0], /The PDF "scan" has no text layer/);
    }

    // Bedrock Converse: raw bytes at the request boundary only, safe unique document names
    const twoDocs = [{ role: 'user', content: [
      { image: { format: 'png', source: { bytes: pngB64 } } },
      { document: { format: 'pdf', name: 'Q3 report v2', source: { bytes: pdfB64 } } },
      { document: { format: 'pdf', name: 'Q3 report v2', source: { bytes: scanB64 } } },
    ] }];
    const cm = toConverseMessages(twoDocs);
    assert.ok(Buffer.isBuffer(cm[0].content[0].image.source.bytes));
    assert.strictEqual(cm[0].content[0].image.format, 'png');
    assert.ok(cm[0].content[0].image.source.bytes.equals(Buffer.from(pngB64, 'base64')));
    assert.ok(cm[0].content[1].document.source.bytes.equals(pdfBuf));
    assert.deepStrictEqual(cm[0].content.slice(1, 3).map(b => [b.document.format, b.document.name]), [['pdf', 'Q3 report v2'], ['pdf', 'Q3 report v2 (2)']]);
    assert.deepStrictEqual(cm[0].content[3], { text: 'See the attached document.' });   // Converse needs text next to a document
    assert.strictEqual(typeof twoDocs[0].content[0].image.source.bytes, 'string');     // the chat history is not modified
    const plainMsgs = [{ role: 'user', content: [{ text: 'hi' }] }];
    assert.strictEqual(toConverseMessages(plainMsgs)[0], plainMsgs[0]);

    const sentCmds = [];
    let innerFail = null, streamFail = null;
    const inner = { config: { marker: 1 }, send: async cmd => {
      sentCmds.push(cmd);
      if (innerFail) throw innerFail;
      return { $metadata: {}, stream: (async function* () { if (streamFail) throw streamFail; for (const e of textTurn('ok')) yield e; })() };
    } };
    const bc = new BedrockClient({}, inner);
    assert.strictEqual(bc.config.marker, 1);
    const plainCmd = new ConverseStreamCommand({ modelId: 'm', messages: plainMsgs });
    await drain(await bc.send(plainCmd));
    assert.strictEqual(sentCmds.at(-1), plainCmd);   // no attachments: the command passes through untouched
    await drain(await bc.send(new ConverseStreamCommand({ modelId: 'm', messages: history })));
    const bin = sentCmds.at(-1).input;
    assert.ok(sentCmds.at(-1) instanceof ConverseStreamCommand);
    assert.strictEqual(bin.modelId, 'm');
    assert.ok(bin.messages[0].content[0].image.source.bytes instanceof Uint8Array);
    assert.ok(Buffer.from(bin.messages[0].content[1].document.source.bytes).equals(pdfBuf));
    assert.strictEqual(bin.messages[0].content[1].document.name, 'Q3 report v2');
    assert.strictEqual(typeof history[0].content[0].image.source.bytes, 'string');
    // the real AWS SDK serializer accepts the converted blocks (request captured before any network use)
    {
      let wire;
      const real = new BedrockClient({ region: 'us-east-1', token: { token: 'k' }, authSchemePreference: ['httpBearerAuth'], maxAttempts: 1,
        requestHandler: { handle: async req => { wire = req; throw Object.assign(new Error('stop before the network'), { name: 'StopError' }); } } });
      await assert.rejects(() => real.send(new ConverseStreamCommand({ modelId: 'm', messages: twoDocs })), /stop before the network/);
      assert.strictEqual(wire.path, '/model/m/converse-stream');
      const wc = JSON.parse(new TextDecoder().decode(wire.body)).messages[0].content;
      assert.strictEqual(wc[0].image.format, 'png');
      assert.strictEqual(wc[0].image.source.bytes, pngB64);
      assert.deepStrictEqual([wc[1].document.format, wc[1].document.name, wc[1].document.source.bytes], ['pdf', 'Q3 report v2', pdfB64]);
      assert.strictEqual(wc[2].document.name, 'Q3 report v2 (2)');
    }
    // models that reject attachments: a clear message, at request time or mid-stream
    const vex = msg => Object.assign(new Error(msg), { name: 'ValidationException' });
    innerFail = vex("This model doesn't support the image content block that you provided.");
    await assert.rejects(() => bc.send(new ConverseStreamCommand({ modelId: 'm', messages: history })), e => /^This model doesn't accept images\. Choose a different model or remove the attachment\./.test(e.message));
    innerFail = null; streamFail = vex('This model does not support documents.');
    await assert.rejects(async () => drain(await bc.send(new ConverseStreamCommand({ modelId: 'm', messages: history }))), e => /^This model doesn't accept PDFs\. Choose a different model or remove the attachment\./.test(e.message));
    streamFail = null;
    const throttled = Object.assign(new Error('Too many requests about images'), { name: 'ThrottlingException' });
    assert.strictEqual(friendlyError(throttled, { images: true }), throttled);                       // other errors are untouched
    const otherVal = vex('max tokens too high');
    assert.strictEqual(friendlyError(otherVal, { images: true, documents: true }), otherVal);
    // a PDF above Bedrock's per-document size goes as extracted text instead of as a file
    const bigPdfB64 = makePdf(['Large file text'], 4.6 * 1024 * 1024).toString('base64');
    await drain(await bc.send(new ConverseStreamCommand({ modelId: 'm', messages: [{ role: 'user', content: [{ document: { format: 'pdf', name: 'big', source: { bytes: bigPdfB64 } } }, { text: 'sum' }] }] })));
    const bigIn = sentCmds.at(-1).input.messages[0].content;
    assert.ok(!bigIn.some(b => b.document));
    assert.match(bigIn[0].text, /Text extracted from PDF \(1 page\): big\n```\nLarge file text/);

    // agent: attachments become part of the user message; history is dropped on failure as before
    m = mk([textTurn('I see it')]);
    await m.agent.run('What is this?', undefined, ok.blocks);
    assert.deepStrictEqual(m.calls[0].messages[0].content.map(b => Object.keys(b)[0]), ['image', 'document', 'text', 'text', 'text']);
    assert.strictEqual(m.calls[0].messages[0].content[0].image.source.bytes, pngB64);
    assert.strictEqual(m.calls[0].messages[0].content.at(-1).text, 'What is this?');
    assert.match(m.calls[0].system[0].text, /only when the user attaches them/);
    m = mk([textTurn('an image')]);
    await m.agent.run('', undefined, ok.blocks.slice(0, 1));       // attachments only, no typed text
    assert.deepStrictEqual(m.agent.messages[0].content, [ok.blocks[0]]);
    m = mk([]); await assert.rejects(() => m.agent.run('x', undefined, ok.blocks), /no more turns/); assert.strictEqual(m.agent.messages.length, 0);

    // persistence: image and document blocks survive a save/load round trip as base64 strings
    const store2 = new ChatStore(tmp('ergo-chats-att-'));
    const savedLog = []; pushLog(savedLog, 'user', { text: 'What is this?', attachments: ok.meta }); pushLog(savedLog, 'text', 'A picture.');
    const chat2 = { id: store2.newId(), title: A.attachmentTitle(ok.meta), created: 1, log: savedLog, messages: history, totals: { input: 1, output: 1 } };
    store2.save(chat2);
    const loaded = store2.load(chat2.id);
    assert.deepStrictEqual(loaded.messages, history);
    assert.strictEqual(loaded.messages[0].content[0].image.source.bytes, pngB64);
    assert.strictEqual(loaded.messages[0].content[1].document.source.bytes, pdfB64);
    assert.deepStrictEqual(loaded.log[0].data.attachments.map(a => a.name), ['big.log', 'shot.png', 'Q3 report_v2.pdf', 'a.py']);
    const fileSize = fs.statSync(path.join(store2.dir, chat2.id + '.json')).size;
    assert.ok(fileSize < Buffer.byteLength(JSON.stringify(history)) + 4000, 'file data is stored once, not repeated in the transcript log');
    // raw bytes that slip into a chat are written as base64, not as number arrays
    const chat3 = { id: store2.newId(), title: 'B', created: 1, log: savedLog, messages: [{ role: 'user', content: [{ image: { format: 'png', source: { bytes: Buffer.from(pngB64, 'base64') } } }] }], totals: { input: 0, output: 0 } };
    store2.save(chat3);
    assert.strictEqual(store2.load(chat3.id).messages[0].content[0].image.source.bytes, pngB64);

    // no file data in anything that is logged or shown: transcript log, index, titles, redacted dumps, errors
    const needles = [pngB64.slice(40, 120), pdfB64.slice(40, 120), jpgB64.slice(40, 120)];
    const clean = s => needles.every(n => !String(s).includes(n));
    assert.ok(clean(JSON.stringify(loaded.log)));
    assert.ok(clean(JSON.stringify(store2.index())));
    assert.ok(clean(chat2.title)); assert.strictEqual(chat2.title, 'big.log +3 more');
    assert.strictEqual(A.describeAttachments(ok.meta), '4 attachments: big.log, shot.png, Q3 report_v2.pdf, …');
    const red = JSON.stringify(A.redactMessages(history));
    assert.ok(clean(red)); assert.match(red, /608 B of data omitted/);
    assert.ok(clean(JSON.stringify(A.redactMessages(cm))));          // also for raw-byte (Bedrock-shaped) messages
    assert.ok(!/\d,\d+,\d+,\d+,\d+,\d+/.test(JSON.stringify(A.redactMessages(cm))));
    assert.strictEqual(typeof history[0].content[0].image.source.bytes, 'string');   // redaction works on a copy
    assert.ok(clean(JSON.stringify(m.events)));
    assert.ok(clean(friendlyError(vex('image not supported'), { images: true }).message));
    assert.ok(clean(JSON.stringify(ok.meta)));

    // queue: queued messages keep their attachments, including messages with no text
    const q = new MessageQueue();
    const qa = q.enqueue('', 'c', [{ kind: 'image', name: 'shot.png', size: 608, data: pngB64 }]);
    q.enqueue('plain', 'c');
    assert.strictEqual(q.next('c').attachments[0].data, pngB64);
    assert.strictEqual(q.list()[0].attachments[0].name, 'shot.png');
    assert.strictEqual(q.list()[1].attachments, undefined);
    q.remove(qa.id); q.prepend({ ...qa, paused: true });             // re-queued after a failed send
    assert.strictEqual(q.list()[0].attachments.length, 1);
  }

  // ---- HEIC/HEIF: detection by content, conversion to JPEG, error paths
  {
    const A = require('../src/attachments');
    const { heicToJpeg, flattenOnWhite, HEIC_MAX_BYTES } = require('../src/heic');
    const jpegJs = require('jpeg-js');
    const fx = require('./fixtures/heic');
    const heic = k => Buffer.from(fx[k], 'base64');

    // hand-built ftyp boxes: [size][ftyp][major][minor version][compatible brands...]
    const ftyp = (major, compat = []) => {
      const b = Buffer.alloc(16 + compat.length * 4);
      b.writeUInt32BE(b.length, 0); b.write('ftyp', 4, 'latin1'); b.write(major, 8, 'latin1');
      compat.forEach((c, i) => b.write(c, 16 + i * 4, 'latin1'));
      return Buffer.concat([b, Buffer.from('....meta')]);
    };
    for (const brand of ['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1', 'heif']) {
      assert.strictEqual(A.isHeic(ftyp(brand)), true, 'major brand ' + brand);
      assert.strictEqual(A.isHeic(ftyp('isom', ['iso2', brand])), true, 'compatible brand ' + brand);
    }
    assert.strictEqual(A.isHeic(ftyp('heic', ['mif1', 'miaf'])), true);
    assert.strictEqual(A.isHeic(new Uint8Array(ftyp('heic'))), true);
    for (const k of ['plain', 'rotated', 'multi']) assert.strictEqual(A.isHeic(heic(k)), true);
    assert.strictEqual(A.isHeic(ftyp('avif', ['mif1', 'miaf'])), false);        // AVIF is not HEIC
    assert.strictEqual(A.isHeic(ftyp('isom', ['iso2', 'mp41'])), false);        // an MP4 video
    assert.strictEqual(A.isHeic(ftyp('qt  ')), false);
    assert.strictEqual(A.isHeic(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])), false);   // PNG
    assert.strictEqual(A.isHeic(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1])), false);               // JPEG
    assert.strictEqual(A.isHeic(require('crypto').randomBytes(64).fill(0x41, 4, 8)), false);   // random file
    assert.strictEqual(A.isHeic(Buffer.from('this is a text file that mentions heic and ftyp')), false);
    assert.strictEqual(A.isHeic(ftyp('heic').subarray(0, 11)), false);          // truncated header
    assert.strictEqual(A.isHeic(ftyp('heic').subarray(0, 8)), false);
    assert.strictEqual(A.isHeic(Buffer.alloc(0)), false);
    assert.strictEqual(A.isHeic(undefined), false);
    const lying = ftyp('isom', ['heic']); lying.writeUInt32BE(16, 0);           // the box ends before the brand
    assert.strictEqual(A.isHeic(lying), false);

    // by name and MIME type as well; the JPEG keeps the base name
    assert.deepStrictEqual(['IMG_1.HEIC', 'a.heif'].map(n => A.classify(n, '')), ['heic', 'heic']);
    assert.deepStrictEqual(['image/heic', 'image/heif', 'image/heic-sequence'].map(t => A.classify('photo', t)), ['heic', 'heic', 'heic']);
    assert.strictEqual(A.classify('a.avif', 'image/avif'), 'unsupported');
    assert.strictEqual(A.heicJpegName('IMG_0001.HEIC'), 'IMG_0001.jpg');
    assert.strictEqual(A.heicJpegName('trip.photo.heif'), 'trip.photo.jpg');
    assert.strictEqual(A.heicJpegName('pasted'), 'pasted.jpg');

    // real conversion of real HEIC files (HEVC-coded) with libheif-js and jpeg-js
    const px = (img, x, y) => [...img.data.subarray((y * img.width + x) * 4, (y * img.width + x) * 4 + 3)];
    const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) < 60);
    const checkPicture = (jpeg, tl) => {
      assert.strictEqual(A.sniffImageFormat(jpeg), 'jpeg');
      const img = jpegJs.decode(jpeg, { useTArray: true });
      const w = img.width, h = img.height;
      assert.ok(near(px(img, 4, 4), tl), 'top left ' + px(img, 4, 4));
      assert.ok(near(px(img, w - 5, 4), [0, 0, 220]), 'top right is blue: ' + px(img, w - 5, 4));
      assert.ok(near(px(img, 4, h - 5), [220, 0, 0]), 'bottom left is red: ' + px(img, 4, h - 5));
      return img;
    };
    const plain = await heicToJpeg(heic('plain'));
    assert.ok(Buffer.isBuffer(plain.jpeg));
    assert.deepStrictEqual([plain.width, plain.height, plain.images], [64, 48, 1]);
    checkPicture(plain.jpeg, [0, 200, 0]);
    assert.strictEqual((await heicToJpeg(new Uint8Array(heic('plain')).buffer)).width, 64);   // ArrayBuffer input
    // a sideways-stored photo comes out upright (64x48, green quarter top left), like the plain one
    const rot = await heicToJpeg(heic('rotated'));
    assert.deepStrictEqual([rot.width, rot.height], [64, 48]);
    checkPicture(rot.jpeg, [0, 200, 0]);
    // metadata is not carried over: the source has EXIF with a GPS position, the JPEG has no EXIF segment at all
    assert.ok(heic('rotated').includes('TestCam') && heic('rotated').includes('Exif'));
    assert.ok(!rot.jpeg.includes('Exif') && !rot.jpeg.includes('TestCam'));
    for (let i = 2; i < rot.jpeg.length - 4 && rot.jpeg[i] === 0xff && rot.jpeg[i + 1] !== 0xda;) {   // walk the JPEG segments
      assert.notStrictEqual(rot.jpeg[i + 1], 0xe1, 'no APP1 (EXIF/XMP) segment');
      i += 2 + rot.jpeg.readUInt16BE(i + 2);
    }
    // several images in one file: the primary one is used (here the second: 40x40, white quarter)
    const multi = await heicToJpeg(heic('multi'));
    assert.deepStrictEqual([multi.width, multi.height, multi.images], [40, 40, 2]);
    checkPicture(multi.jpeg, [255, 255, 255]);
    // the converted JPEG then passes the normal image checks in the main process
    const viaMain = A.normalizeAttachments([{ kind: 'image', name: A.heicJpegName('IMG_1.HEIC'), data: rot.jpeg.toString('base64'), convertedFrom: 'heic' }]);
    assert.deepStrictEqual(viaMain.blocks[0].image.format, 'jpeg');
    assert.deepStrictEqual([viaMain.meta[0].name, viaMain.meta[0].convertedFrom], ['IMG_1.jpg', 'heic']);
    assert.strictEqual(A.normalizeAttachments([{ kind: 'image', name: 'x.png', data: rot.jpeg.toString('base64'), convertedFrom: 'evil' }]).meta[0].convertedFrom, undefined);
    // an unconverted HEIC can never be sent as an image
    assert.match(A.normalizeAttachments([{ kind: 'image', name: 'IMG_1.heic', data: fx.plain }]).error, /HEIC image that was not converted/);

    // failures reject with a code and never throw synchronously (libheif prints its own parse errors: mute them here)
    const code = async (input, opts) => {
      const log = console.log; console.log = () => {};
      try { await heicToJpeg(input, opts); return 'ok'; } catch (e) { return e.code; } finally { console.log = log; }
    };
    const corrupt = Buffer.from(heic('plain')); corrupt.fill(0x55, 120);
    assert.strictEqual(await code(corrupt), 'decode');                                   // damaged file
    assert.strictEqual(await code(heic('plain').subarray(0, 100)), 'decode');            // cut short
    assert.strictEqual(await code(ftyp('heic')), 'decode');                              // only a header
    assert.strictEqual(await code(Buffer.from('plain text, not a picture')), 'not_heic');
    assert.strictEqual(await code(plain.jpeg), 'not_heic');
    assert.strictEqual(await code(Buffer.alloc(0)), 'empty');
    for (const bad of ['/etc/passwd', fx.plain, { path: '/x' }, [1, 2], null, undefined, 7]) assert.strictEqual(await code(bad), 'invalid');   // bytes only
    const tooBig = Buffer.alloc(HEIC_MAX_BYTES + 1); heic('plain').copy(tooBig);
    assert.strictEqual(await code(tooBig), 'too_large');
    // a variant the decoder cannot handle, or an encoder failure, is reported the same way
    assert.strictEqual(await code(heic('plain'), { decode: async () => { throw new Error('Unsupported codec'); } }), 'decode');
    assert.strictEqual(await code(heic('plain'), { encode: () => { throw new Error('out of memory'); } }), 'decode');
    // transparent pixels are put on white before JPEG encoding
    const rgba = new Uint8ClampedArray([10, 20, 30, 0, 100, 100, 100, 255, 255, 0, 0, 128]);
    flattenOnWhite(rgba);
    assert.deepStrictEqual([...rgba], [255, 255, 255, 255, 100, 100, 100, 255, 255, 127, 127, 255]);
    let flattened = null;
    await heicToJpeg(heic('plain'), { decode: async () => ({ width: 1, height: 1, data: new Uint8ClampedArray([0, 0, 0, 0]), hasAlpha: true }), encode: img => { flattened = [...img.data]; return Buffer.from([0xff, 0xd8, 0xff]); } });
    assert.deepStrictEqual(flattened, [255, 255, 255, 255]);
  }

  await tasks.stopAll();
  await mcp.closeAll();
  console.log('all tests passed');
})().catch(e => { console.error(e); process.exit(1); });
