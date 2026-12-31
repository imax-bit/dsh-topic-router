const assert = require('node:assert/strict');
const path = require('node:path');

const coreFile = path.join(__dirname, '..', 'lib', 'merge-core.js');
const core = require(coreFile);

const user = (text) => ({
  type: 'user/message',
  data: { id: 'u-' + text, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
});
const assistant = (text, provider = 'deepseek-account', model = 'deepseek-flash') => ({
  type: 'assistant/message',
  data: {
    turn: 1,
    step: 1,
    stream: [],
    message: {
      id: 'a-' + text,
      role: 'assistant',
      source: { provider, model },
      content: [
        { type: 'reasoning', text: 'internal reasoning should not move' },
        { type: 'text', text },
      ],
    },
  },
});
const toolResult = {
  type: 'tool/result',
  data: {
    turn: 1,
    step: 1,
    message: { id: 't1', role: 'tool', content: [{ type: 'text', text: 'tool output should not move' }] },
  },
};

async function run() {
  // 1. relink commands are short and explicit; ordinary task text is never matched
  for (const phrase of [
    '关联回去', '请帮我关联回去。', '把这次对话并回原会话', '合并回原来的对话',
    '搬回原会话吧', '回到话题路由器', '关联回原对话吧',
  ]) {
    assert.equal(core.isRelinkCommand(phrase), true, 'should recognize: ' + phrase);
  }
  for (const phrase of [
    '关联', '把任务关联回去', '并回什么', '回到正题', '继续',
    '请帮我把自动化任务关联回去', '关联回去之后再说',
  ]) {
    assert.equal(core.isRelinkCommand(phrase), false, 'should not recognize: ' + phrase);
  }

  // 2. only visible user/assistant text moves; reasoning and tool output stay behind
  const events = [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'step/start', data: { turn: 1, step: 1 } },
    user('第一个问题'),
    assistant('第一个回答'),
    toolResult,
    { type: 'step/end', data: { turn: 1, step: 1 } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'turn/start', data: { turn: 2 } },
    user('第二个问题'),
    assistant('第二个回答第一段', 'deepseek-official', 'deepseek-chat'),
    assistant('第二个回答第二段', 'deepseek-official', 'deepseek-chat'),
    { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
  ];
  const exchanges = core.extractExchanges(events);
  assert.deepEqual(exchanges, [
    { user: '第一个问题', assistant: '第一个回答' },
    { user: '第二个问题', assistant: '第二个回答第一段\n\n第二个回答第二段' },
  ]);
  assert.equal(JSON.stringify(exchanges).includes('internal reasoning'), false);
  assert.equal(JSON.stringify(exchanges).includes('tool output'), false);

  // 3. the correction command itself, and any reply attached to it, never moves
  const withCommand = [
    user('误派的问题'),
    assistant('误派的回答'),
    user('关联回去'),
    assistant('这条回复不应被算进上一个问答'),
  ];
  assert.deepEqual(core.extractExchanges(withCommand), [
    { user: '误派的问题', assistant: '误派的回答' },
  ]);

  // 4. a user-only exchange is preserved; assistant-only fragments are ignored
  assert.deepEqual(core.extractExchanges([
    assistant('没有对应提问的片段'),
    user('还没回答的问题'),
    toolResult,
  ]), [{ user: '还没回答的问题', assistant: '' }]);
  assert.deepEqual(core.extractExchanges(null), []);

  // 5. turn counter continues from the target's highest turn
  assert.equal(core.lastTurnOf(events), 2);
  assert.equal(core.lastTurnOf([]), 0);
  assert.equal(core.lastTurnOf(null), 0);

  // 6. provider/model attribution comes from the last moved assistant message
  assert.deepEqual(core.sourceRouteOf(events), { provider: 'deepseek-official', model: 'deepseek-chat' });
  assert.equal(core.sourceRouteOf([user('only user')]), null);

  // 7. hidden DSH context records are user/message events, but not chat turns
  const hidden = (kind, text) => ({
    type: 'user/message',
    data: {
      id: 'hidden-' + kind,
      role: 'user',
      source: { kind },
      content: [{ type: 'text', text }],
    },
  });
  const withRuntimeContext = [
    user('真正的问题'),
    hidden('runtime-context', '<system-reminder>Current working directory</system-reminder>'),
    hidden('skill-invocation', '<skill_content name="demo">hidden skill</skill_content>'),
    hidden('skill-catalog', '<system-reminder>Available skills</system-reminder>'),
    hidden('time-context', '<system-reminder>Time sampled</system-reminder>'),
    hidden('plugin:memsearch', '[memsearch] hidden recall hint'),
    assistant('真正的回答'),
  ];
  assert.deepEqual(core.extractExchanges(withRuntimeContext), [
    { user: '真正的问题', assistant: '真正的回答' },
  ]);
  assert.equal(JSON.stringify(core.extractExchanges(withRuntimeContext)).includes('system-reminder'), false);
  assert.equal(JSON.stringify(core.extractExchanges(withRuntimeContext)).includes('memsearch'), false);

  console.log('merge-core.test: all tests passed');
}

run().catch((e) => { console.error(e); process.exit(1); });
