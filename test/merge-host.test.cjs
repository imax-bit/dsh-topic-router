const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const { join } = require('node:path');

function textEvent(role, text, extra = {}) {
  if (role === 'user') {
    return {
      type: 'user/message',
      data: { id: 'u', role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' }, ...extra },
    };
  }
  return {
    type: 'assistant/message',
    data: {
      turn: 1,
      step: 1,
      message: {
        id: 'a',
        role: 'assistant',
        content: [{ type: 'text', text }],
        source: { kind: 'model', provider: 'deepseek-account', model: 'deepseek-flash' },
      },
      stream: [],
      ...extra,
    },
  };
}

function history(prefix) {
  return [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'step/start', data: { turn: 1, step: 1 } },
    textEvent('user', prefix + '问题'),
    textEvent('assistant', prefix + '回答'),
    { type: 'step/end', data: { turn: 1, step: 1 } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ];
}

function makeSession(options = {}) {
  const events = options.events || [];
  const appended = [];
  return {
    header: { title: options.title || '', ...(options.origin ? { origin: options.origin } : {}) },
    appended,
    snapshotEvents() { return events; },
    readEvents() { return events; },
    append(type, data, extra = {}) {
      if (options.failAt !== undefined && appended.length === options.failAt) {
        throw new Error('disk full');
      }
      appended.push({ type, data, extra });
      events.push({ type, data });
      return { type, data };
    },
  };
}

function makeAgent(session, options = {}) {
  const hasPhase = options.phase !== false;
  const agent = {
    session,
    status: options.status || 'idle',
    whenIdle: async () => {},
    async runMaintenance(job) {
      if (!hasPhase) return job(new AbortController().signal);
      const previous = this.phase;
      this.phase = { kind: 'maintenance', lastTurn: previous.lastTurn };
      try {
        return await job(new AbortController().signal);
      } finally {
        const lastTurn = this.phase.lastTurn;
        this.phase = { kind: 'idle', lastTurn };
      }
    },
  };
  if (hasPhase) agent.phase = { kind: 'idle', lastTurn: options.lastTurn ?? 1 };
  return agent;
}

function baseSourceEvents() {
  return [
    { type: 'turn/start', data: { turn: 1 } },
    textEvent('user', '误开问题一'),
    textEvent('assistant', '回答一'),
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'turn/start', data: { turn: 2 } },
    textEvent('user', '关联回去'),
    textEvent('user', '误开问题二'),
    textEvent('assistant', '回答二'),
    { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
  ];
}

function makeContext(overrides = {}) {
  const targetSession = makeSession({ events: history('旧'), title: '话题路由器（dsh-topic-router）' });
  const targetAgent = makeAgent(targetSession);
  const sourceSession = makeSession({ events: baseSourceEvents(), title: '新话题' });
  const sourceAgent = makeAgent(sourceSession, { lastTurn: 2 });
  const agents = { 's-source': sourceAgent, 's-target': targetAgent, ...(overrides.agents || {}) };
  const archived = [];
  const controller = overrides.controller || {
    async resolveAgent(id) {
      return agents[id] ? { agent: agents[id] } : { error: { code: 'session_not_found' } };
    },
  };
  const workspaces = overrides.workspaces || {
    async archiveSession(...args) { archived.push(args); },
  };
  const services = { sessionController: controller, workspaceRegistry: workspaces };
  return {
    ctx: { get(name) { return services[name]; } },
    agents,
    archived,
    targetSession,
    targetAgent,
    sourceSession,
    sourceAgent,
  };
}

async function run() {
  const mod = await import(pathToFileURL(join(__dirname, '..', 'lib', 'index.js')).href);
  const { mergeSessions } = mod;
  assert.equal(typeof mergeSessions, 'function');

  // 1. Successful merge advances turn numbers and the live Agent phase, then archives the source.
  {
    const h = makeContext();
    const result = await mergeSessions(h.ctx, { sourceSessionId: 's-source', targetSessionId: 's-target' });
    assert.equal(result.ok, true);
    assert.equal(result.moved, 2);
    assert.equal(result.cleanup, 'archived');
    assert.equal(result.target.sessionId, 's-target');
    assert.equal(result.target.title, '话题路由器（dsh-topic-router）');
    const types = h.targetSession.appended.map((item) => item.type);
    assert.deepEqual(types, [
      'turn/start', 'step/start', 'user/message', 'assistant/message', 'step/end', 'turn/end',
      'turn/start', 'step/start', 'user/message', 'assistant/message', 'step/end', 'turn/end',
    ]);
    assert.deepEqual(
      h.targetSession.appended.filter((item) => item.type === 'turn/start').map((item) => item.data.turn),
      [2, 3],
    );
    const users = h.targetSession.appended.filter((item) => item.type === 'user/message');
    assert.deepEqual(users.map((item) => item.data.content[0].text), ['误开问题一', '误开问题二']);
    assert.equal(users[0].data.role, 'user');
    assert.equal(users[0].extra.surfaceOp, 'append');
    const assistants = h.targetSession.appended.filter((item) => item.type === 'assistant/message');
    assert.deepEqual(assistants.map((item) => item.data.message.content[0].text), ['回答一', '回答二']);
    assert.deepEqual(assistants.map((item) => [item.data.turn, item.data.step]), [[2, 1], [3, 1]]);
    assert.equal(assistants[0].data.message.source.provider, 'deepseek-account');
    assert.equal(assistants[0].data.message.source.model, 'deepseek-flash');
    assert.deepEqual(assistants[0].data.stream, []);
    assert.equal(assistants[0].extra.surfaceOp, 'append');
    assert.equal(h.targetAgent.phase.kind, 'idle');
    assert.equal(h.targetAgent.phase.lastTurn, 3);
    assert.deepEqual(h.archived, [['s-source', { stopActivity: true }]]);
    assert.equal(h.sourceSession.appended.length, 0);
  }

  // 2. Builds without a mutable Agent phase keep existing turn identifiers and add no boundaries.
  {
    const targetSession = makeSession({ events: history('旧'), title: '原会话' });
    const targetAgent = makeAgent(targetSession, { phase: false });
    const sourceSession = makeSession({ events: baseSourceEvents() });
    const sourceAgent = makeAgent(sourceSession, { phase: false });
    const archived = [];
    const ctx = {
      get(name) {
        if (name === 'sessionController') {
          return { async resolveAgent(id) { return { agent: id === 's-source' ? sourceAgent : targetAgent }; } };
        }
        return { async archiveSession(...args) { archived.push(args); } };
      },
    };
    const result = await mergeSessions(ctx, { sourceSessionId: 's-source', targetSessionId: 's-target' });
    assert.equal(result.ok, true);
    assert.deepEqual(targetSession.appended.map((item) => item.type), [
      'user/message', 'assistant/message', 'user/message', 'assistant/message',
    ]);
    assert.equal(targetSession.appended[0].data.content[0].text, '误开问题一');
    assert.equal(targetSession.appended[1].data.turn, 1);
    assert.equal(targetSession.appended[1].data.step, 1);
    assert.equal(targetSession.appended[2].data.content[0].text, '误开问题二');
    assert.equal(targetSession.appended[3].data.turn, 1);
    assert.equal(targetSession.appended[3].data.step, 1);
    assert.equal('phase' in targetAgent, false);
    assert.equal(archived.length, 1);
  }

  // 3. Validation errors return structured codes without writing anything.
  {
    const h = makeContext();
    assert.equal((await mergeSessions(h.ctx, {})).code, 'invalid_request');
    assert.equal((await mergeSessions(h.ctx, { sourceSessionId: 's-a', targetSessionId: 's-a' })).code, 'same_session');
    assert.equal((await mergeSessions({ get() {} }, { sourceSessionId: 's-a', targetSessionId: 's-b' })).code, 'unavailable');
    assert.equal(h.archived.length, 0);
  }

  // 4. Missing Agents and subagent Sessions are rejected before any append.
  {
    const missing = makeContext({
      controller: { async resolveAgent() { return { error: { code: 'session_not_found' } }; } },
    });
    const missingResult = await mergeSessions(missing.ctx, { sourceSessionId: 's-source', targetSessionId: 's-target' });
    assert.equal(missingResult.code, 'source_unavailable');
    assert.match(missingResult.error, /session_not_found/);

    const h = makeContext();
    const targetFail = {
      get(name) {
        if (name === 'sessionController') {
          return {
            async resolveAgent(id) {
              return id === 's-target' ? { error: { rpcError: { code: 'gone' } } } : { agent: h.sourceAgent };
            },
          };
        }
        return h.ctx.get(name);
      },
    };
    const targetResult = await mergeSessions(targetFail, { sourceSessionId: 's-source', targetSessionId: 's-target' });
    assert.equal(targetResult.code, 'target_unavailable');
    assert.match(targetResult.error, /gone/);

    const sub = makeContext();
    sub.sourceAgent.session.header.origin = 'subagent';
    assert.equal((await mergeSessions(sub.ctx, { sourceSessionId: 's-source', targetSessionId: 's-target' })).code, 'subagent');
    assert.equal(sub.archived.length, 0);
  }

  // 5. Empty logs, relink commands alone, and oversized logs produce no partial write.
  {
    const emptyCtx = makeContext();
    emptyCtx.sourceSession.snapshotEvents = () => [
      textEvent('user', '关联回去'),
      textEvent('assistant', '好的'),
    ];
    const empty = await mergeSessions(emptyCtx.ctx, { sourceSessionId: 's-source', targetSessionId: 's-target' });
    assert.equal(empty.code, 'empty');
    assert.equal(emptyCtx.targetSession.appended.length, 0);

    const largeCtx = makeContext();
    const many = [];
    for (let i = 0; i < 201; i += 1) {
      many.push(textEvent('user', '问题' + i));
      many.push(textEvent('assistant', '回答' + i));
    }
    largeCtx.sourceSession.snapshotEvents = () => many;
    const large = await mergeSessions(largeCtx.ctx, { sourceSessionId: 's-source', targetSessionId: 's-target' });
    assert.equal(large.code, 'too_large');
    assert.equal(largeCtx.targetSession.appended.length, 0);
  }

  // 6. A write error reports merge_failed and never archives the source.
  {
    const targetSession = makeSession({ events: history('旧'), failAt: 2 });
    const targetAgent = makeAgent(targetSession);
    const sourceAgent = makeAgent(makeSession({ events: baseSourceEvents() }), { lastTurn: 2 });
    const archived = [];
    const ctx = {
      get(name) {
        if (name === 'sessionController') {
          return { async resolveAgent(id) { return { agent: id === 's-source' ? sourceAgent : targetAgent }; } };
        }
        return { async archiveSession(...args) { archived.push(args); } };
      },
    };
    const result = await mergeSessions(ctx, { sourceSessionId: 's-source', targetSessionId: 's-target' });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'merge_failed');
    assert.match(result.error, /disk full/);
    assert.equal(archived.length, 0);
  }

  // 7. Archive failure still reports the moved content and exposes cleanup details.
  {
    const h = makeContext({
      workspaces: { async archiveSession() { throw new Error('archive locked'); } },
    });
    const result = await mergeSessions(h.ctx, { sourceSessionId: 's-source', targetSessionId: 's-target' });
    assert.equal(result.ok, true);
    assert.equal(result.cleanup, 'failed');
    assert.match(result.cleanupError, /archive locked/);
    assert.equal(h.targetSession.appended.length, 12);
  }

  console.log('merge-host.test: all tests passed');
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
