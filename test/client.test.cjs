const assert = require('node:assert/strict');
const path = require('node:path');

const clientFile = path.join(__dirname, '..', 'lib', 'client.js');
delete require.cache[require.resolve(clientFile)];

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function textOf(node) {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (typeof node === 'object') return (node.children || []).map(textOf).join('');
  return '';
}

function findNode(node, predicate) {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findNode(item, predicate);
      if (hit) return hit;
    }
    return null;
  }
  if (predicate(node)) return node;
  return findNode(node.children || [], predicate);
}

function makeHarness(classifyTarget, options = {}) {
  const calls = { send: [], open: [], create: [], refresh: 0, retain: [], release: [], classifyBodies: [], slot: null, list: 0 };
  const snapshots = {};
  for (const id of ['s-old', 's-new']) snapshots[id] = { pendingSubmissions: options.pending?.[id] || [] };
  let cleanup = null;

  class FakeConversation {
    async sendSession(session, text, attachmentIds, mode, signal, accept) {
      calls.send.push({ sessionId: session.sessionId, text, attachmentIds, mode });
      if (options.deliverFail?.(session.sessionId)) return { kind: 'error' };
      if (options.throwOn?.(session.sessionId)) throw new Error('delivery exploded');
      accept?.();
      return { kind: 'success' };
    }
  }
  const conversation = new FakeConversation();

  const retainedSessions = {};
  const listRows = options.listRows || {
    's-cur': { id: 's-cur', title: '当前任务', displayTitle: '当前任务', cwd: 'C:/wk', blank: false, updatedAt: 300 },
    's-old': { id: 's-old', title: '旧任务', displayTitle: '旧任务', blank: false, updatedAt: 200 },
    's-blank': { id: 's-blank', title: '', displayTitle: '未命名会话', blank: true, updatedAt: 100 },
  };
  const listSnapshot = () => ({
    ids: options.listIds || Object.keys(listRows),
    byId: listRows,
    phase: 'ready',
    projectionsBySession: {},
  });
  const sessions = {
    list: { getSnapshot: listSnapshot },
    create(opts) {
      calls.create.push(opts);
      return Promise.resolve('s-new');
    },
    refresh() {
      calls.refresh++;
      return Promise.resolve();
    },
    retain(id, opts) {
      calls.retain.push({ id, opts });
      const session = (retainedSessions[id] ||= {
        sessionId: id,
        getSnapshot() { return snapshots[id] || { pendingSubmissions: [] }; },
      });
      const ref = {
        released: false,
        ready: Promise.resolve({ session }),
        release() {
          if (ref.released) return;
          ref.released = true;
          calls.release.push(id);
        },
      };
      return ref;
    },
  };

  const ctx = {
    conversation,
    remote: {
      session: {
        list() {
          calls.list++;
          if (options.listFails) return Promise.resolve({ ok: false });
          if (options.rawItems) return Promise.resolve({ ok: true, value: { items: options.rawItems } });
          // Mirrors the real RPC shape: title lives in projections.values, not at top level.
          return Promise.resolve({ ok: true, value: { items: [
            { sessionId: 's-cur', cwd: 'C:/wk', blank: false, projections: { kind: 'sequenced', asOfSeq: 5, values: { title: '当前任务' } } },
            { sessionId: 's-old', blank: false, projections: { kind: 'cached', asOfSeq: 4, values: { title: '旧任务' } } },
            { sessionId: 's-blank', blank: true },
          ] } });
        },
      },
    },
    sessions,
    uiWorkspace: { openSession(id) { calls.open.push(id); return Promise.resolve(); } },
    slots: {
      inject(name, fn) { fn(); },
      register(spec, component) {
        calls.slot = { name: spec.name, id: spec.id, order: spec.order, component };
        return () => {};
      },
    },
    effect(fn) { cleanup = fn(); },
  };

  let classify = async (body) => ({
    target: classifyTarget,
    sessionId: classifyTarget === 'existing' ? 's-old' : '',
    title: classifyTarget === 'new' ? '新话题' : '',
    reason: '测试分类',
    confidence: 0.95,
  });
  global.fetch = async (url, opts) => {
    if (url === '/topic-router/log') return { json: async () => ({ ok: true }) };
    if (url === '/topic-router/classify') {
      const body = JSON.parse(opts.body);
      calls.classifyBodies.push(body);
      const decision = await classify(body);
      if (decision instanceof Error) throw decision;
      const text = typeof decision === 'string' ? decision : JSON.stringify(decision);
      return { json: async () => ({ ok: true, text }) };
    }
    throw new Error('unexpected fetch ' + url);
  };

  return {
    ctx,
    conversation,
    calls,
    cleanup: () => cleanup?.(),
    setClassifier(fn) { classify = fn; },
    snapshots,
  };
}

const fakeReact = {
  createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
  useState: (init) => [init, () => {}],
  useEffect: (fn) => { fn(); },
};

let lastModule = null;
global.window = {
  __ModuleLoader__: {
    load(entry) { lastModule = entry; },
  },
};
require(clientFile);
assert.equal(lastModule.id, 'dsh-topic-router');
const mod = lastModule.factory(() => fakeReact);

const base = (sessionId, text, extra = {}) => ({
  sessionId,
  text,
  attachmentIds: [],
  mode: extra.mode ?? 'queue',
  signal: extra.signal,
  accept: extra.accept,
});

function callSend(harness, sessionId, text, extra = {}) {
  const args = base(sessionId, text, extra);
  const session = {
    sessionId: args.sessionId,
    eventSource: { getSnapshot: () => ({ entries: extra.entries || [] }) },
  };
  return harness.conversation.sendSession(session, args.text, args.attachmentIds, args.mode, args.signal, args.accept);
}

async function run() {
  // 1. current decision stays in current session, no navigation, cleanup restores prototype method
  {
    const h = makeHarness('current');
    mod.apply(h.ctx);
    const accepted = { count: 0 };
    const outcome = await callSend(h, 's-cur', '帮我处理一个具体话题', { accept: () => { accepted.count++; } });
    assert.deepEqual(outcome, { kind: 'success' });
    assert.equal(accepted.count, 1);
    assert.equal(h.calls.send.length, 1);
    assert.equal(h.calls.send[0].sessionId, 's-cur');
    assert.equal(h.calls.create.length, 0);
    assert.equal(h.calls.retain.length, 0);
    assert.equal(h.calls.open.length, 0);
    assert.equal(h.calls.classifyBodies.length, 1);
    assert.deepEqual(h.calls.classifyBodies[0].current, { sessionId: 's-cur', title: '当前任务' });
    assert.equal(typeof Object.getOwnPropertyDescriptor(h.conversation, 'sendSession').value, 'function');
    h.cleanup();
    assert.equal(Object.getOwnPropertyDescriptor(h.conversation, 'sendSession'), undefined);
    assert.equal(typeof h.conversation.sendSession, 'function');
  }

  // 2. existing target is delivered in background; status pill offers explicit 查看
  {
    const h = makeHarness('existing', { pending: { 's-old': [{}] } });
    mod.apply(h.ctx);
    await callSend(h, 's-cur', '继续修复旧任务里的持久化问题');
    assert.deepEqual(h.calls.open, []);
    assert.equal(h.calls.retain.length, 1);
    assert.equal(h.calls.retain[0].id, 's-old');
    assert.equal(h.calls.retain[0].opts.source, 'topic-router');
    assert.equal(h.calls.retain[0].opts.connection, true);
    assert.equal(h.calls.send.length, 1);
    assert.equal(h.calls.send[0].sessionId, 's-old');
    assert.equal(h.calls.create.length, 0);
    assert.equal(h.calls.classifyBodies[0].candidates.length, 1);
    const vnode = h.calls.slot.component();
    assert.match(textOf(vnode), /已发送到后台会话「旧任务」/);
    const button = findNode(vnode, (n) => n.type === 'button');
    assert.ok(button, '查看 button exists');
    assert.deepEqual(h.calls.open, [], 'does not navigate automatically');
    await button.props.onClick({ preventDefault() {}, stopPropagation() {} });
    await delay(0);
    assert.deepEqual(h.calls.open, ['s-old']);
    assert.deepEqual(h.calls.release, [], 'reference kept while echo pending');
    h.snapshots['s-old'].pendingSubmissions = [];
    await delay(550);
    assert.deepEqual(h.calls.release, ['s-old']);
    h.cleanup();
  }

  // 3. new session is created and sent in background without switching the view
  {
    const h = makeHarness('new');
    mod.apply(h.ctx);
    await callSend(h, 's-cur', '帮我调研一个完全不同的新主题');
    assert.deepEqual(h.calls.create, [{ cwd: 'C:/wk' }]);
    assert.equal(h.calls.refresh, 1);
    assert.equal(h.calls.retain.length, 1);
    assert.equal(h.calls.retain[0].id, 's-new');
    assert.equal(h.calls.send.length, 1);
    assert.equal(h.calls.send[0].sessionId, 's-new');
    assert.deepEqual(h.calls.open, []);
    assert.match(textOf(h.calls.slot.component()), /已新建会话「新话题」并发送/);
    h.cleanup();
  }

  // 4. fast paths: acknowledgements never call the model; explicit "new session" command does not either
  {
    const h = makeHarness('current');
    mod.apply(h.ctx);
    h.setClassifier(() => { throw new Error('classifier should not be called'); });
    await callSend(h, 's-cur', '继续');
    await callSend(h, 's-cur', '好的。');
    await callSend(h, 's-cur', '帮我新建一个会话');
    assert.equal(h.calls.classifyBodies.length, 0);
    assert.deepEqual(h.calls.send.map((c) => c.sessionId), ['s-cur', 's-cur', 's-new']);
    assert.equal(h.calls.create.length, 1);
    assert.deepEqual(h.calls.open, []);
    h.cleanup();
  }

  // 5. slash commands, blank session, non-queue mode, and attachments bypass classification
  {
    const h = makeHarness('new');
    mod.apply(h.ctx);
    h.setClassifier(() => { throw new Error('classifier should not be called'); });
    await callSend(h, 's-cur', '/clear');
    await callSend(h, 's-blank', '帮我处理一个具体话题');
    await callSend(h, 's-cur', '帮我处理一个具体话题', { mode: 'steer' });
    const session = { sessionId: 's-cur', eventSource: { getSnapshot: () => ({ entries: [] }) } };
    await h.conversation.sendSession(session, '带附件的问题', ['att-1'], 'queue', undefined, undefined);
    assert.equal(h.calls.classifyBodies.length, 0);
    assert.deepEqual(h.calls.send.map((c) => c.sessionId), ['s-cur', 's-blank', 's-cur', 's-cur']);
    assert.equal(h.calls.create.length, 0);
    h.cleanup();
  }

  // 6. classifier failure and low confidence/invalid candidate fall back to current session
  {
    const h = makeHarness('new');
    mod.apply(h.ctx);
    h.setClassifier(() => new Error('network down'));
    await callSend(h, 's-cur', '网络异常时也不该丢消息');
    assert.equal(h.calls.send.length, 1);
    assert.equal(h.calls.send[0].sessionId, 's-cur');
    assert.equal(h.calls.create.length, 0);
    assert.match(textOf(h.calls.slot.component()), /话题判断失败/);
    h.cleanup();
  }
  {
    const h = makeHarness('existing');
    mod.apply(h.ctx);
    h.setClassifier(async () => ({ target: 'existing', sessionId: 's-missing', reason: 'x', confidence: 0.95 }));
    await callSend(h, 's-cur', '指向不存在的候选会话');
    assert.equal(h.calls.send[0].sessionId, 's-cur');
    assert.equal(h.calls.retain.length, 0);
    h.cleanup();
  }
  {
    const h = makeHarness('new');
    mod.apply(h.ctx);
    h.setClassifier(async () => ({ target: 'new', sessionId: '', title: '新话题', reason: 'x', confidence: 0.2 }));
    await callSend(h, 's-cur', '不太确定的新话题');
    assert.equal(h.calls.send[0].sessionId, 's-cur');
    assert.equal(h.calls.create.length, 0);
    h.cleanup();
  }

  // 7. recent conversation context is extracted from user/assistant message events
  {
    const h = makeHarness('current');
    const entries = [
      { type: 'event', event: { type: 'user/message', data: { content: [{ type: 'text', text: '第一问' }] } } },
      { type: 'event', event: { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '第一答' }] }, turn: 1, step: 1 } } },
      { type: 'transient', event: { type: 'assistant/live-chunk', data: {} } },
      { type: 'event', event: { type: 'user/message', data: { content: [{ type: 'text', text: '第二问' }] } } },
    ];
    mod.apply(h.ctx);
    await callSend(h, 's-cur', '结合刚才的讨论继续', { entries });
    assert.deepEqual(h.calls.classifyBodies[0].context, [
      { role: 'user', text: '第一问' },
      { role: 'assistant', text: '第一答' },
      { role: 'user', text: '第二问' },
    ]);
    h.cleanup();
  }

  // 8. identical text uses the decision cache and does not call the model twice
  {
    const h = makeHarness('current');
    mod.apply(h.ctx);
    await callSend(h, 's-cur', '重复的同一个问题');
    await callSend(h, 's-cur', '重复的同一个问题');
    assert.equal(h.calls.classifyBodies.length, 1);
    assert.deepEqual(h.calls.send.map((c) => c.sessionId), ['s-cur', 's-cur']);
    h.cleanup();
  }

  // 9. typing pre-classifies in the background, so sending reuses the in-flight/cached result
  {
    const listeners = {};
    const fakeDocument = {
      getElementById: () => null,
      addEventListener: (type, fn) => { listeners[type] = fn; },
      removeEventListener: (type) => { delete listeners[type]; },
    };
    const previousDocument = global.document;
    global.document = fakeDocument;
    try {
      const h = makeHarness('current');
      mod.apply(h.ctx);
      await callSend(h, 's-cur', '先建立当前会话关联');
      assert.equal(h.calls.classifyBodies.length, 1);
      listeners.input({
        target: {
          isContentEditable: true,
          hasAttribute: (name) => name === 'data-composer-input',
          getAttribute: () => null,
          innerText: '这是提前预判的新输入',
        },
      });
      await delay(1100);
      assert.equal(h.calls.classifyBodies.length, 2, 'prewarm called classifier');
      assert.equal(h.calls.classifyBodies[1].message, '这是提前预判的新输入');
      await callSend(h, 's-cur', '这是提前预判的新输入');
      assert.equal(h.calls.classifyBodies.length, 2, 'send reused prewarmed decision');
      assert.equal(typeof listeners.input, 'function');
      h.cleanup();
      assert.equal(listeners.input, undefined);
    } finally {
      if (previousDocument === undefined) delete global.document;
      else global.document = previousDocument;
    }
  }

  // 10. delivery failure to the target falls back to the current session without losing the message
  {
    const h = makeHarness('existing', { deliverFail: (id) => id === 's-old' });
    mod.apply(h.ctx);
    const accepted = { count: 0 };
    await callSend(h, 's-cur', '转送失败要回退到当前会话', { accept: () => { accepted.count++; } });
    assert.deepEqual(h.calls.send.map((c) => c.sessionId), ['s-old', 's-cur']);
    assert.equal(accepted.count, 1);
    assert.deepEqual(h.calls.release, ['s-old']);
    assert.match(textOf(h.calls.slot.component()), /转送失败，已留在当前会话/);
    assert.deepEqual(h.calls.open, []);
    h.cleanup();
  }

  // 11. real RPC shape: titles come from projections.values.title when the client snapshot is empty
  {
    const h = makeHarness('existing', {
      listRows: {},
      rawItems: [
        { sessionId: 's-cur', cwd: 'C:/wk', blank: false, projections: { kind: 'sequenced', asOfSeq: 8, values: { title: '当前任务' } } },
        { sessionId: 's-old', blank: false, projections: { kind: 'cached', asOfSeq: 7, values: { title: '旧任务' } } },
      ],
    });
    mod.apply(h.ctx);
    await callSend(h, 's-cur', '继续旧任务里的话题');
    assert.equal(h.calls.classifyBodies[0].current.title, '当前任务');
    assert.equal(h.calls.classifyBodies[0].candidates[0].title, '旧任务');
    assert.equal(h.calls.send[0].sessionId, 's-old');
    assert.deepEqual(h.calls.open, []);
    h.cleanup();
  }

  // 12. live client list snapshot supplies the title when the raw projection is absent
  {
    const h = makeHarness('existing', {
      rawItems: [
        { sessionId: 's-cur', cwd: 'C:/wk', blank: false },
        { sessionId: 's-old', blank: false },
      ],
    });
    mod.apply(h.ctx);
    await callSend(h, 's-cur', '切到旧任务继续');
    assert.equal(h.calls.classifyBodies[0].current.title, '当前任务');
    assert.equal(h.calls.classifyBodies[0].candidates[0].title, '旧任务');
    assert.equal(h.calls.send[0].sessionId, 's-old');
    assert.deepEqual(h.calls.open, []);
    h.cleanup();
  }

  // 13. an old HMR revision's remote.session.prompt wrapper is removed on startup
  {
    const h = makeHarness('current');
    const promptApi = h.ctx.remote.session;
    const originalPrompt = async () => ({ ok: true });
    promptApi.prompt = originalPrompt;
    const legacyWrapped = async () => { throw new Error('legacy wrapper must not run'); };
    legacyWrapped.__topicRouterPatched = true;
    legacyWrapped.__topicRouterOriginal = originalPrompt;
    legacyWrapped.__topicRouterOriginalDescriptor = {
      value: originalPrompt, configurable: true, enumerable: true, writable: true,
    };
    Object.defineProperty(promptApi, 'prompt', {
      value: legacyWrapped, configurable: true, enumerable: true, writable: true,
    });
    mod.apply(h.ctx);
    assert.equal(promptApi.prompt, originalPrompt);
    assert.equal(promptApi.prompt.__topicRouterPatched, undefined);
    await callSend(h, 's-cur', '继续当前任务');
    assert.equal(h.calls.send.length, 1);
    h.cleanup();
  }

  // 14. the hot path reads titles from the client snapshot without an extra RPC
  {
    const h = makeHarness('existing');
    mod.apply(h.ctx);
    await callSend(h, 's-cur', '从快照直接读取旧任务标题');
    assert.equal(h.calls.list, 0, 'snapshot path must not call remote.session.list');
    assert.equal(h.calls.classifyBodies[0].current.title, '当前任务');
    assert.equal(h.calls.classifyBodies[0].candidates[0].title, '旧任务');
    assert.equal(h.calls.send[0].sessionId, 's-old');
    h.cleanup();
  }

  console.log('client.test: all tests passed');
}

run().catch((e) => { console.error(e); process.exit(1); });
