window.__ModuleLoader__.load({
  id: 'dsh-topic-router',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const CLASSIFY_TIMEOUT_MS = 12000;
    const PREWARM_DEBOUNCE_MS = 400;
    const PREWARM_MIN_CHARS = 4;
    const CACHE_TTL_MS = 60000;
    const CACHE_LIMIT = 40;
    const MAX_CANDIDATES = 40;
    const CONFIDENCE_MIN = 0.5;
    const RETIRE_WAIT_MS = 30000;
    const CONTINUATION_RE = /^(?:继续|接着来|继续吧|接着|继续做|继续处理|继续刚才的|好|好的|好吧|可以|行|嗯|嗯嗯|对|是|是的|没问题|ok|okay|yes|yep|thanks|谢谢|谢谢啦|辛苦了|下一个|然后呢|接下来呢|就按这个来|按这个来|开始吧|改吧|执行吧|就这样|明白了?|收到|不错|再来一次|再试一次|重试)[。.！!？?~～…\s，,]*$/i;
    const NEW_SESSION_RE = /^(?:请|帮我|麻烦)?\s*(?:新建|新开|另开|另起|开个|起个|创建)\s*(?:一个|个)?\s*(?:新的?)?\s*(?:会话|话题|对话|窗口)(?:吧|。|！|!|，|,|\s|$)/;
    const ROUTER_HOME_RE = /dsh-topic-router/i;
    const ROUTER_PROJECT_RE = /(?:话题路由器|dsh-topic-router)/i;
    const EXPLICIT_SWITCH_RE = /(?:切到|切换到|转到|打开|跳到|发到|发送到|放回|回到|挪到|关联到|改绑到).{0,20}(?:会话|对话|窗口)|(?:另一个|其他|别的|那个|这个).{0,6}(?:会话|对话|窗口)/;
    const LINK_PANEL = 'topic-router-links';
    const LINK_LABEL = '任务关联';

    function log(event, data) {
      try {
        fetch('/topic-router/log', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ event, data }),
        }).catch(() => {});
      } catch {}
    }

    function parseDecision(text) {
      try {
        let s = String(text || '').trim();
        s = s.replace(/^```(?:json)?\s*/i, '').replace(/```$/i, '').trim();
        const a = s.indexOf('{');
        const b = s.lastIndexOf('}');
        if (a < 0 || b <= a) return null;
        const v = JSON.parse(s.slice(a, b + 1));
        if (!v || typeof v !== 'object' || !['current', 'existing', 'new'].includes(v.target)) return null;
        const confidence = typeof v.confidence === 'number' && Number.isFinite(v.confidence)
          ? Math.max(0, Math.min(1, v.confidence))
          : undefined;
        return {
          target: v.target,
          sessionId: typeof v.sessionId === 'string' ? v.sessionId : '',
          title: typeof v.title === 'string' ? v.title.trim().slice(0, 40) : '',
          reason: typeof v.reason === 'string' ? v.reason.trim().slice(0, 200) : '',
          ...(confidence === undefined ? {} : { confidence }),
        };
      } catch {
        return null;
      }
    }

    function cacheKey(sessionId, text) {
      return sessionId + '\u0000' + text;
    }

    function extractContext(session) {
      let entries;
      try {
        entries = session?.eventSource?.getSnapshot?.()?.entries;
        if (!Array.isArray(entries)) entries = session?.getSnapshot?.()?.entries;
      } catch {
        return [];
      }
      if (!Array.isArray(entries)) return [];
      const out = [];
      for (let i = entries.length - 1; i >= 0 && out.length < 6; i--) {
        const entry = entries[i];
        if (!entry || entry.type !== 'event') continue;
        const ev = entry.event;
        if (!ev || (ev.type !== 'user/message' && ev.type !== 'assistant/message')) continue;
        let msg = ev.data;
        if (msg && typeof msg === 'object' && msg.message && typeof msg.message === 'object') msg = msg.message;
        const content = Array.isArray(msg?.content) ? msg.content : [];
        const text = content
          .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
          .map((b) => b.text)
          .join('\n')
          .trim();
        if (!text) continue;
        out.push({ role: ev.type === 'user/message' ? 'user' : 'assistant', text: text.slice(0, 500) });
      }
      return out.reverse();
    }

    function sessionRowTitle(row) {
      const candidates = [
        row?.title,
        row?.projectionValues?.title,
        row?.projections?.values?.title,
        row?.displayTitle,
      ];
      const hit = candidates.find((value) => typeof value === 'string' && value.trim());
      return hit ? hit.trim() : '';
    }

    function collectSessionOptions(snapshot) {
      const byId = snapshot?.byId || {};
      const ids = Array.isArray(snapshot?.ids) ? snapshot.ids : Object.keys(byId);
      const seen = new Set();
      const out = [];
      for (const key of ids) {
        const row = byId[key];
        if (!row) continue;
        const sessionId = row.sessionId || row.id || key;
        if (!sessionId || seen.has(sessionId) || row.blank === true || row.parentSessionId) continue;
        const title = sessionRowTitle(row) || '未命名会话';
        seen.add(sessionId);
        const updatedAt = typeof row.updatedAt === 'number' ? row.updatedAt : (Date.parse(row.updatedAt) || 0);
        out.push({ sessionId, title, updatedAt });
      }
      out.sort((a, b) => b.updatedAt - a.updatedAt);
      return out;
    }

    function findRouterSession(options) {
      let best = null;
      let bestScore = 0;
      for (const item of options || []) {
        const title = String(item?.title || '').trim();
        let score = 0;
        if (title.includes('dsh-topic-router')) score = 4;
        else if (title === '话题路由器' || title.startsWith('话题路由器（') || title.startsWith('话题路由器(')) score = 3;
        else if (title.startsWith('话题路由器')) score = 2;
        if (score > bestScore) {
          best = item;
          bestScore = score;
        }
      }
      return best;
    }

    function isRouterHomeAnchor(currentTitle, text) {
      const title = String(currentTitle || '');
      const input = String(text || '');
      return ROUTER_HOME_RE.test(title) && ROUTER_PROJECT_RE.test(input) && !EXPLICIT_SWITCH_RE.test(input);
    }

    function taskTargetTitle(task, sessions) {
      const target = task?.target;
      if (target?.kind === 'session') {
        const hit = (sessions || []).find((item) => item.sessionId === target.sessionId);
        return hit ? `「${hit.title}」` : `会话 ${target.sessionId}`;
      }
      if (target?.kind === 'new_once') return '首次运行时新建会话';
      return '每次运行时新建会话';
    }

    async function listScheduledTasks(ctx) {
      const api = ctx?.remote?.schedule;
      if (!api || typeof api.catalog !== 'function') {
        return { ok: false, message: '当前 DSH 未提供自动化任务接口，请确认版本支持定时任务。' };
      }
      try {
        const result = await api.catalog();
        if (!result || !result.ok) {
          const detail = result?.error?.message || result?.error?.code || '读取失败';
          return { ok: false, message: `读取自动化任务失败：${detail}` };
        }
        const value = result.value;
        const tasks = Array.isArray(value) ? value : Array.isArray(value?.items) ? value.items : [];
        return { ok: true, tasks };
      } catch (e) {
        return { ok: false, message: `读取自动化任务失败：${String(e?.message || e)}` };
      }
    }

    async function relinkScheduleTask(ctx, task, targetSessionId) {
      const api = ctx?.remote?.schedule;
      if (!api || typeof api.edit !== 'function') {
        return { ok: false, kind: 'unavailable', message: '当前 DSH 未提供自动化任务编辑接口。' };
      }
      try {
        const result = await api.edit({
          id: task.id,
          action: 'update',
          patch: { target: { kind: 'session', sessionId: targetSessionId } },
          expectedUpdatedAt: task.updatedAt ?? null,
        });
        if (!result || !result.ok) {
          const detail = result?.error?.message || result?.error?.code || '保存失败';
          return { ok: false, kind: 'error', message: `改绑失败：${detail}` };
        }
        const value = result.value;
        if (value && typeof value === 'object' && 'code' in value) {
          if (value.code === 'schedule_conflict') {
            return { ok: false, kind: 'conflict', message: '任务刚刚发生了变更，已要求刷新，请确认目标后重试。' };
          }
          if (value.code === 'schedule_not_found') {
            return { ok: false, kind: 'missing', message: '任务不存在或已被删除。' };
          }
          return { ok: false, kind: 'error', message: `改绑失败：${value.code}` };
        }
        return { ok: true, task: value || { ...task, target: { kind: 'session', sessionId: targetSessionId } } };
      } catch (e) {
        return { ok: false, kind: 'error', message: `改绑失败：${String(e?.message || e)}` };
      }
    }

    function createStatusStore() {
      let state = { kind: 'idle', text: '话题路由已启用', target: null, rev: 0 };
      const listeners = new Set();
      let timer = null;
      const emit = () => {
        for (const fn of [...listeners]) {
          try { fn(); } catch {}
        }
      };
      const update = (patch, transientMs) => {
        if (timer) { clearTimeout(timer); timer = null; }
        const rev = state.rev + 1;
        state = { ...state, ...patch, rev };
        emit();
        if (transientMs) {
          timer = setTimeout(() => {
            timer = null;
            if (state.rev !== rev) return;
            state = { ...state, kind: 'idle', text: '话题路由已启用', target: null, rev: state.rev + 1 };
            emit();
          }, transientMs);
        }
      };
      return {
        get: () => state,
        subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
        update,
        dispose() { if (timer) clearTimeout(timer); timer = null; listeners.clear(); },
      };
    }

    function waitFor(promise, signal) {
      if (!signal) return promise;
      if (signal.aborted) return Promise.reject(signal.reason || new Error('aborted'));
      return new Promise((resolve, reject) => {
        const onAbort = () => reject(signal.reason || new Error('aborted'));
        signal.addEventListener('abort', onAbort, { once: true });
        promise.then(
          (v) => { signal.removeEventListener('abort', onAbort); resolve(v); },
          (e) => { signal.removeEventListener('abort', onAbort); reject(e); },
        );
      });
    }

    async function callClassifier(body, signal) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), CLASSIFY_TIMEOUT_MS);
      const onAbort = () => controller.abort();
      if (signal) {
        if (signal.aborted) controller.abort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }
      try {
        const resp = await fetch('/topic-router/classify', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        return await resp.json();
      } finally {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
      }
    }

    function readComposerText(target) {
      if (!target || typeof target !== 'object') return null;
      if (!target.isContentEditable) return null;
      const isComposer = typeof target.hasAttribute === 'function' && target.hasAttribute('data-composer-input');
      const isLexical = typeof target.getAttribute === 'function' && target.getAttribute('data-lexical-editor') === 'true';
      if (!isComposer && !isLexical) return null;
      return String(target.innerText || target.textContent || '').replace(/\u00a0/g, ' ').trim();
    }

    return {
      inject: ['remote', 'remote:session', 'remote:schedule', 'conversation', 'sessions', 'uiWorkspace', 'layout', 'slots'],
      apply(ctx) {
        try {
          const leftover = document.getElementById('topic-router-loaded');
          if (leftover) leftover.remove();
        } catch {}
        const conversation = ctx.conversation;
        if (!conversation || typeof conversation.sendSession !== 'function') {
          log('init-failed', 'conversation.sendSession unavailable');
          return;
        }

        // Older releases wrapped remote.session.prompt directly. HMR can leave
        // such a wrapper behind even after the new release stops installing it.
        // Restore the underlying method so retired code never runs again.
        try {
          const sessionApi = ctx.remote?.session;
          let legacyFn = sessionApi?.prompt;
          let legacyDescriptor = sessionApi && Object.getOwnPropertyDescriptor(sessionApi, 'prompt');
          let legacyDepth = 0;
          while (legacyFn && legacyFn.__topicRouterPatched && legacyFn.__topicRouterOriginal && legacyDepth < 16) {
            legacyFn = legacyFn.__topicRouterOriginal;
            legacyDescriptor = legacyFn.__topicRouterOriginalDescriptor ?? {
              value: legacyFn,
              configurable: true,
              enumerable: legacyDescriptor?.enumerable ?? true,
              writable: true,
            };
            legacyDepth++;
          }
          if (legacyDepth > 0 && typeof legacyFn === 'function') {
            Object.defineProperty(sessionApi, 'prompt', legacyDescriptor);
            log('legacy-cleaned', 'remote.session.prompt restored');
          }
        } catch (e) {
          log('legacy-clean-error', String(e));
        }

        // Recover the real method when HMR replaces this plugin while an older wrapper is still installed.
        let originalFn = conversation.sendSession;
        let ownDescriptor = Object.getOwnPropertyDescriptor(conversation, 'sendSession');
        let unwrapDepth = 0;
        while (originalFn && originalFn.__topicRouterOriginal && unwrapDepth < 16) {
          originalFn = originalFn.__topicRouterOriginal;
          ownDescriptor = originalFn.__topicRouterOriginalDescriptor ?? null;
          unwrapDepth++;
        }
        if (typeof originalFn !== 'function') {
          log('init-failed', 'conversation.sendSession is not a function');
          return;
        }
        const original = originalFn.bind(conversation);

        const status = createStatusStore();
        const cache = new Map();
        const inflight = new Map();
        const retained = new Set();
        const timerHandles = new Set();
        let disposed = false;
        let prewarmTimer = null;
        let lastSession = null;
        let lastSessionId = null;

        const later = (fn, ms) => {
          const handle = setTimeout(() => { timerHandles.delete(handle); if (!disposed) fn(); }, ms);
          timerHandles.add(handle);
          return handle;
        };

        const releaseRef = (ref) => {
          retained.delete(ref);
          try { ref.release?.(); } catch (e) { log('release-error', String(e)); }
        };

        const watchRetirement = (ref, targetSession) => {
          const started = Date.now();
          let handle = null;
          const finish = () => {
            if (handle) { clearTimeout(handle); timerHandles.delete(handle); handle = null; }
            releaseRef(ref);
          };
          const check = () => {
            handle = null;
            if (disposed) { finish(); return; }
            let pending;
            try { pending = targetSession?.getSnapshot?.()?.pendingSubmissions; } catch {}
            if (!Array.isArray(pending) || pending.length === 0 || Date.now() - started > RETIRE_WAIT_MS) {
              finish();
              return;
            }
            handle = later(check, 400);
          };
          handle = later(check, 300);
        };

        const cached = (key) => {
          const entry = cache.get(key);
          if (!entry) return undefined;
          if (Date.now() - entry.at > CACHE_TTL_MS) {
            cache.delete(key);
            return undefined;
          }
          return entry.decision;
        };

        const remember = (key, decision) => {
          cache.delete(key);
          cache.set(key, { at: Date.now(), decision });
          while (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value);
        };

        const decisionFor = (key, buildBody, meta, signal) => {
          const hit = cached(key);
          if (hit !== undefined) return Promise.resolve(hit);
          let promise = inflight.get(key);
          if (!promise) {
            promise = (async () => {
              const requestStartedAt = Date.now();
              const data = await callClassifier(buildBody(), signal);
              if (!data || !data.ok) {
                log('classify-failed', data && data.error);
                return null;
              }
              const decision = parseDecision(data.text);
              log('decision', {
                input: String(meta.text || '').slice(0, 120),
                current: meta.currentTitle,
                decision,
                raw: String(data.text || '').slice(0, 300),
                elapsedMs: Date.now() - requestStartedAt,
              });
              if (decision) remember(key, decision);
              return decision;
            })().catch((e) => {
              log('classify-error', String(e?.message || e));
              return null;
            }).finally(() => {
              if (inflight.get(key) === promise) inflight.delete(key);
            });
            inflight.set(key, promise);
          }
          return waitFor(promise, signal);
        };

        const titleOfItem = (item, byId) => {
          const snap = byId?.[item?.sessionId] || byId?.[item?.id];
          const candidates = [
            snap?.title,
            snap?.projectionValues?.title,
            item?.title,
            item?.projectionValues?.title,
            item?.projections?.values?.title,
          ];
          const hit = candidates.find((value) => typeof value === 'string' && value.trim());
          return hit ? hit.trim() : '';
        };

        const listItems = async () => {
          // The reactive client snapshot already holds the ordered, title-enriched
          // session rows. Using it first removes a session.list RPC round-trip from
          // both prewarm and the send hot path.
          let snapshot = null;
          try {
            snapshot = ctx.sessions?.list?.getSnapshot?.();
          } catch {}
          const byId = snapshot?.byId || {};
          const ids = Array.isArray(snapshot?.ids) ? snapshot.ids : [];
          if (ids.length > 0) {
            const rows = [];
            for (const id of ids) {
              const row = byId[id];
              if (!row) continue;
              const sessionId = row.sessionId || row.id || id;
              if (!sessionId) continue;
              rows.push({
                sessionId,
                title: titleOfItem(row, byId),
                blank: row.blank === true,
                ...(row.cwd ? { cwd: row.cwd } : {}),
              });
            }
            if (rows.length > 0) return rows;
          }
          const api = ctx.remote?.session;
          if (!api || typeof api.list !== 'function') return null;
          const listed = await api.list({});
          if (!listed || !listed.ok) return null;
          const items = Array.isArray(listed.value?.items) ? listed.value.items : [];
          // The raw RPC summary keeps the title inside the session's `title`
          // projection (`projections.values.title`); the client sessions list
          // snapshot exposes it directly. Merge both so title lookup works
          // whether the projection arrived live or from the persisted cache.
          return items.map((item) => ({
            ...item,
            title: titleOfItem(item, byId),
          }));
        };

        const buildCandidates = (items, currentId) => items
          .filter((s) => s && s.sessionId && s.sessionId !== currentId && !s.blank && String(s.title || '').trim())
          .slice(0, MAX_CANDIDATES)
          .map((s) => ({
            sessionId: s.sessionId,
            title: String(s.title).trim().slice(0, 120),
            ...(s.cwd ? { cwd: String(s.cwd).slice(0, 120) } : {}),
          }));

        const normalizeDecision = (decision, currentId, candidates, current) => {
          if (!decision) return null;
          if (decision.confidence !== undefined && decision.confidence < CONFIDENCE_MIN && decision.target !== 'current') {
            return { target: 'current', reason: 'low confidence', lowConfidence: true };
          }
          if (decision.target === 'existing') {
            const hit = candidates.find((c) => c.sessionId === decision.sessionId);
            if (!hit || hit.sessionId === currentId) return { target: 'current', reason: 'invalid candidate' };
            return {
              target: 'existing', sessionId: hit.sessionId, title: hit.title,
              reason: decision.reason || '', currentCwd: current?.cwd,
            };
          }
          if (decision.target === 'new') {
            return { target: 'new', title: decision.title || '', reason: decision.reason || '', currentCwd: current?.cwd };
          }
          return { target: 'current', reason: decision.reason || '' };
        };

        const schedulePrewarm = (text) => {
          if (prewarmTimer) { clearTimeout(prewarmTimer); timerHandles.delete(prewarmTimer); prewarmTimer = null; }
          if (disposed || !lastSessionId || !lastSession) return;
          if (!text || text.length < PREWARM_MIN_CHARS || text.length > 4000 || text.startsWith('/')) return;
          if (CONTINUATION_RE.test(text) || NEW_SESSION_RE.test(text)) return;
          const sessionId = lastSessionId;
          const session = lastSession;
          const delay = text.length >= 12 || /[。.!！?？]\s*$/.test(text) ? 300 : PREWARM_DEBOUNCE_MS;
          prewarmTimer = later(async () => {
            prewarmTimer = null;
            if (disposed || sessionId !== lastSessionId) return;
            try {
              const items = await listItems();
              if (!items) return;
              const current = items.find((s) => s.sessionId === sessionId);
              const currentTitle = String(current?.title || '').trim();
              if (!current || current.blank || !currentTitle) return;
              if (isRouterHomeAnchor(currentTitle, text)) return;
              const key = cacheKey(sessionId, text);
              if (cached(key) !== undefined || inflight.has(key)) return;
              const candidates = buildCandidates(items, sessionId);
              const body = {
                message: text,
                current: { sessionId, title: currentTitle },
                candidates,
                context: extractContext(session),
              };
              decisionFor(key, () => body, { text, currentTitle }, null).catch(() => {});
            } catch {}
          }, delay);
        };

        const onComposerInput = (event) => {
          try {
            if (event?.isComposing) return;
            const text = readComposerText(event?.target);
            if (text === null) return;
            schedulePrewarm(text);
          } catch {}
        };
        if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
          document.addEventListener('input', onComposerInput, true);
        }

        const routeToTarget = async (kind, targetId, targetTitle, args, label) => {
          const sessions = ctx.sessions;
          if (!sessions || typeof sessions.retain !== 'function') throw new Error('sessions.retain unavailable');
          const ref = sessions.retain(targetId, { source: 'topic-router', connection: true });
          retained.add(ref);
          let handedOff = false;
          try {
            const binding = await ref.ready;
            const targetSession = binding?.session ?? ref.binding?.session;
            if (!targetSession) throw new Error('target session binding unavailable');
            const outcome = await original.call(conversation, targetSession, ...args.slice(1));
            if (outcome && outcome.kind === 'error') {
              status.update({ kind: 'kept', text: '转送失败，已留在当前会话', target: null }, 4000);
              log('deliver-failed', { targetId, kind });
              return original.call(conversation, ...args);
            }
            handedOff = true;
            status.update({ kind, text: label, target: { sessionId: targetId, title: targetTitle } });
            log(kind, { targetId, label });
            watchRetirement(ref, targetSession);
            return outcome;
          } finally {
            if (!handedOff) releaseRef(ref);
          }
        };

        const wrapped = async function (session, text, attachmentIds, mode, signal, accept) {
          const args = [session, text, attachmentIds, mode, signal, accept];
          const startedAt = Date.now();
          try {
            // A pending debounce would re-classify stale composer text after this send.
            if (prewarmTimer) { clearTimeout(prewarmTimer); timerHandles.delete(prewarmTimer); prewarmTimer = null; }
            if (session && typeof session.sessionId === 'string' && session.sessionId) {
              lastSession = session;
              lastSessionId = session.sessionId;
            }
            if (!session || typeof session.sessionId !== 'string' || !session.sessionId) {
              return original.call(conversation, ...args);
            }
            if (mode !== 'queue' || typeof text !== 'string') return original.call(conversation, ...args);
            if (Array.isArray(attachmentIds) && attachmentIds.length > 0) return original.call(conversation, ...args);
            const trimmed = text.trim();
            if (!trimmed || trimmed.startsWith('/')) return original.call(conversation, ...args);

            // Deterministic fast paths avoid a model call for obvious continuations.
            if (CONTINUATION_RE.test(trimmed)) {
              log('fast-current', { input: trimmed.slice(0, 80), sessionId: session.sessionId });
              return original.call(conversation, ...args);
            }

            const items = await listItems();
            if (!items) return original.call(conversation, ...args);
            const current = items.find((s) => s.sessionId === session.sessionId);
            const currentTitle = String(current?.title || '').trim();
            // The first message of a blank conversation never needs routing.
            if (!current || current.blank || !currentTitle) return original.call(conversation, ...args);

            if (NEW_SESSION_RE.test(trimmed)) {
              const sessions = ctx.sessions;
              if (!sessions || typeof sessions.create !== 'function') {
                return original.call(conversation, ...args);
              }
              status.update({ kind: 'routing', text: '正在新建后台会话…', target: null });
              const createOptions = {};
              if (current.cwd) createOptions.cwd = current.cwd;
              const rawId = await sessions.create(createOptions);
              const newId = typeof rawId === 'string' ? rawId : rawId?.sessionId;
              if (!newId || typeof newId !== 'string') throw new Error('sessions.create returned no session id');
              try {
                const refresh = sessions.refresh || sessions.refreshList;
                if (typeof refresh === 'function') await refresh.call(sessions);
              } catch {}
              return await routeToTarget('routed-new', newId, '新会话', args, '已新建后台会话并发送');
            }

            if (isRouterHomeAnchor(currentTitle, trimmed)) {
              log('fast-current', { input: trimmed.slice(0, 80), sessionId: session.sessionId, reason: 'router-project-anchor' });
              return original.call(conversation, ...args);
            }

            const key = cacheKey(session.sessionId, trimmed);
            const candidates = buildCandidates(items, session.sessionId);
            let decision;
            if (cached(key) === undefined) {
              status.update({ kind: 'classifying', text: '正在判断话题…', target: null });
            }
            const body = {
              message: trimmed,
              current: { sessionId: session.sessionId, title: currentTitle },
              candidates,
              context: extractContext(session),
            };
            decision = await decisionFor(key, () => body, { text: trimmed, currentTitle }, signal);
            const route = normalizeDecision(decision, session.sessionId, candidates, current);
            if (!route) {
              status.update({ kind: 'kept', text: '话题判断失败，已留在当前会话', target: null }, 4000);
              return original.call(conversation, ...args);
            }
            if (route.target === 'current') {
              status.update({ kind: 'kept', text: '话题未变，留在当前会话', target: null }, 2500);
              log('routed-current', { reason: route.reason, sessionId: session.sessionId, elapsedMs: Date.now() - startedAt });
              return original.call(conversation, ...args);
            }
            if (route.target === 'existing') {
              status.update({ kind: 'routing', text: '正在转入后台会话…', target: null });
              return await routeToTarget(
                'routed-existing', route.sessionId, route.title, args,
                `已发送到后台会话「${route.title}」`,
              );
            }
            if (route.target === 'new') {
              const sessions = ctx.sessions;
              if (!sessions || typeof sessions.create !== 'function') {
                status.update({ kind: 'kept', text: '无法新建会话，已留在当前会话', target: null }, 4000);
                return original.call(conversation, ...args);
              }
              const createOptions = {};
              if (route.currentCwd) createOptions.cwd = route.currentCwd;
              const rawId = await sessions.create(createOptions);
              const newId = typeof rawId === 'string' ? rawId : rawId?.sessionId;
              if (!newId || typeof newId !== 'string') throw new Error('sessions.create returned no session id');
              try {
                const refresh = sessions.refresh || sessions.refreshList;
                if (typeof refresh === 'function') await refresh.call(sessions);
              } catch {}
              status.update({ kind: 'routing', text: '正在新建后台会话…', target: null });
              const title = route.title || '新会话';
              const label = route.title ? `已新建会话「${route.title}」并发送` : '已新建后台会话并发送';
              return await routeToTarget('routed-new', newId, title, args, label);
            }
            return original.call(conversation, ...args);
          } catch (e) {
            log('route-error', String(e?.stack || e));
            status.update({ kind: 'kept', text: '转送失败，已留在当前会话', target: null }, 4000);
            return original.call(conversation, ...args);
          }
        };

        wrapped.__topicRouterPatched = true;
        wrapped.__topicRouterOriginal = originalFn;
        wrapped.__topicRouterOriginalDescriptor = ownDescriptor;

        try {
          Object.defineProperty(conversation, 'sendSession', {
            value: wrapped,
            configurable: true,
            enumerable: ownDescriptor?.enumerable ?? false,
            writable: true,
          });
          log('patched', 'conversation.sendSession wrapped');
        } catch (e) {
          log('patch-error', String(e?.stack || e));
          status.dispose();
          return;
        }

        try {
          const StatusBadge = () => {
            const [, setTick] = React.useState(0);
            React.useEffect(() => status.subscribe(() => setTick((n) => n + 1)), []);
            const s = status.get();
            const palette = s.kind === 'idle'
              ? { dot: '#2b8a4a', color: '#22643a', bg: '#e9f6ee', border: '#bfe3cc' }
              : s.kind === 'classifying' || s.kind === 'routing'
                ? { dot: '#3b6fd8', color: '#2b5c9e', bg: '#eef3fb', border: '#c9daf3' }
                : s.kind === 'routed-existing' || s.kind === 'routed-new'
                  ? { dot: '#1f7a8c', color: '#175e6b', bg: '#e6f4f6', border: '#b7dde3' }
                  : { dot: '#b7791f', color: '#7b5a1e', bg: '#fdf3e1', border: '#ecd3a4' };
            const targetId = s.target?.sessionId;
            const openTarget = (event) => {
              event?.preventDefault?.();
              event?.stopPropagation?.();
              if (!targetId) return;
              try {
                const result = ctx.uiWorkspace?.openSession?.(targetId);
                Promise.resolve(result).catch((e) => log('open-failed', String(e)));
              } catch (e) {
                log('open-failed', String(e));
              }
            };
            const openLinks = (event) => {
              event?.preventDefault?.();
              event?.stopPropagation?.();
              try {
                ctx.layout.selectPanel(LINK_PANEL);
              } catch (e) {
                log('open-links-failed', String(e));
              }
            };
            const children = [
              h('span', {
                key: 'dot',
                style: { width: '6px', height: '6px', borderRadius: '50%', background: palette.dot, flex: '0 0 auto' },
              }),
              h('span', { key: 'text' }, s.text),
            ];
            if (targetId) {
              children.push(h('button', {
                key: 'open',
                type: 'button',
                onClick: openTarget,
                title: '在界面中打开这个会话',
                style: {
                  fontSize: '11px', lineHeight: '16px', padding: '0 2px', border: 'none', background: 'transparent',
                  color: '#1f5fbf', cursor: 'pointer', textDecoration: 'underline', font: 'inherit',
                },
              }, '查看'));
            }
            children.push(h('button', {
              key: 'links',
              type: 'button',
              onClick: openLinks,
              title: '打开任务关联面板：把自动化任务改绑回话题路由器或任意已有会话',
              style: {
                fontSize: '11px', lineHeight: '16px', padding: '0 2px', border: 'none', background: 'transparent',
                color: '#1f5fbf', cursor: 'pointer', textDecoration: 'underline', font: 'inherit',
              },
            }, LINK_LABEL));
            return h('div', {
              title: s.kind === 'idle'
                ? '话题路由器已启用：新消息会自动判断留在当前会话、转入后台已有会话或新建会话'
                : s.text,
              style: {
                display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '11px', lineHeight: '18px',
                padding: '0 8px', borderRadius: '9px', color: palette.color, background: palette.bg,
                border: '1px solid ' + palette.border, userSelect: 'none', whiteSpace: 'nowrap',
              },
            }, children);
          };
          ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
            name: 'conversation.composer.dock', id: 'topic-router-status', order: 60,
          }, StatusBadge));
        } catch (e) {
          log('slot-error', String(e?.stack || e));
        }

        const muted = 'var(--dsw-alias-label-secondary)';
        const borderColor = 'var(--dsw-alias-border-l2)';
        const primaryButton = {
          appearance: 'none', border: '1px solid var(--dsw-alias-state-business-primary)',
          background: 'var(--dsw-alias-state-business-primary)', color: 'var(--dsw-alias-label-primary-foreground)',
          borderRadius: '8px', padding: '6px 12px', fontSize: '12px', lineHeight: '18px',
          fontWeight: 600, cursor: 'pointer', whiteSpace: 'nowrap', fontFamily: 'inherit',
        };
        const secondaryButton = {
          appearance: 'none', border: '1px solid ' + borderColor, background: 'var(--dsw-alias-bg-base)',
          color: 'var(--dsw-alias-label-primary)', borderRadius: '8px', padding: '6px 12px',
          fontSize: '12px', lineHeight: '18px', fontWeight: 500, cursor: 'pointer',
          whiteSpace: 'nowrap', fontFamily: 'inherit',
        };
        const disabledStyle = { opacity: 0.5, cursor: 'not-allowed' };
        const TaskRelinkIcon = ({ size = 16 } = {}) => h('svg', {
          width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
          stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round',
          'aria-hidden': true,
        },
          h('path', { d: 'M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71' }),
          h('path', { d: 'M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71' }),
        );

        const TaskRow = ({ task, sessions, preferred, onChanged, onRefresh }) => {
          const currentId = task?.target?.kind === 'session' ? task.target.sessionId : '';
          const [selected, setSelected] = React.useState(() => currentId || preferred?.sessionId || '');
          const [busy, setBusy] = React.useState('');
          const [notice, setNotice] = React.useState(null);
          const currentText = taskTargetTitle(task, sessions);
          const currentIsRouter = !!preferred && currentId === preferred.sessionId;
          const changed = !!selected && selected !== currentId;
          const statusText = task.status === 'active' ? '启用中' : task.status === 'paused' ? '已暂停' : '已结束';
          const save = async (targetId, mode) => {
            if (busy || !targetId) return;
            setBusy(mode);
            setNotice(null);
            try {
              const result = await relinkScheduleTask(ctx, task, targetId);
              if (result.ok) {
                setSelected(targetId);
                const hit = sessions.find((item) => item.sessionId === targetId);
                const label = hit ? hit.title : targetId;
                setNotice({ kind: 'success', text: `已关联到「${label}」` });
                log('schedule-relinked', { taskId: task.id, targetSessionId: targetId });
                onChanged(result.task);
              } else {
                setNotice({ kind: 'error', text: result.message });
                if (result.kind === 'conflict' || result.kind === 'missing') onRefresh();
              }
            } catch (e) {
              setNotice({ kind: 'error', text: `改绑失败：${String(e?.message || e)}` });
            } finally {
              setBusy('');
            }
          };
          const children = [
            h('div', {
              key: 'head',
              style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px' },
            },
              h('strong', {
                style: {
                  fontSize: '14px', fontWeight: 600, minWidth: 0,
                  overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                },
              }, task.title || '未命名任务'),
              h('span', {
                style: {
                  flex: '0 0 auto', fontSize: '11px', lineHeight: '18px', padding: '0 8px',
                  borderRadius: '9px', border: '1px solid ' + borderColor,
                  color: task.status === 'active' ? 'var(--dsw-alias-state-business-primary)' : muted,
                },
              }, statusText),
            ),
            h('div', { key: 'current', style: { fontSize: '12px', lineHeight: '18px', color: muted } },
              '当前关联：',
              h('strong', {
                style: { color: 'var(--dsw-alias-label-primary)', fontWeight: 600 },
              }, currentText),
            ),
            h('div', {
              key: 'actions',
              style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
            },
              preferred && !currentIsRouter ? h('button', {
                type: 'button',
                disabled: !!busy,
                onClick: () => save(preferred.sessionId, 'router'),
                title: `把任务「${task.title || task.id}」关联回「${preferred.title}」`,
                style: busy ? { ...primaryButton, ...disabledStyle } : primaryButton,
              }, busy === 'router' ? '正在关回…' : '一键关联回话题路由器') : null,
              h('div', {
                style: { flex: '1 1 280px', display: 'flex', gap: '8px', alignItems: 'center', minWidth: '240px' },
              },
                h('select', {
                  value: selected,
                  disabled: !!busy,
                  'aria-label': `为任务 ${task.title || task.id} 选择目标会话`,
                  onChange: (event) => { setSelected(event.target.value); setNotice(null); },
                  style: {
                    flex: '1 1 auto', minWidth: '150px', height: '32px', padding: '0 8px',
                    borderRadius: '8px', border: '1px solid ' + borderColor,
                    background: 'var(--dsw-alias-bg-base)', color: 'var(--dsw-alias-label-primary)',
                    fontSize: '12px', fontFamily: 'inherit',
                  },
                },
                  h('option', { value: '' }, '选择已有会话…'),
                  ...sessions.map((item) => h('option', { key: item.sessionId, value: item.sessionId },
                    item.title + (item.sessionId === currentId ? '（当前关联）' : ''),
                  )),
                ),
                h('button', {
                  type: 'button',
                  disabled: !!busy || !changed,
                  onClick: () => save(selected, 'selected'),
                  title: changed ? '把任务改绑到所选会话' : '请先选择一个不同的会话',
                  style: busy || !changed ? { ...secondaryButton, ...disabledStyle } : secondaryButton,
                }, busy === 'selected' ? '正在改绑…' : '改绑到所选会话'),
              ),
            ),
          ];
          if (notice) {
            children.push(h('div', {
              key: 'notice',
              role: notice.kind === 'error' ? 'alert' : 'status',
              style: {
                fontSize: '12px', lineHeight: '18px',
                color: notice.kind === 'error' ? 'var(--dsw-alias-state-error-primary)' : 'var(--dsw-alias-state-business-primary)',
              },
            }, notice.text));
          }
          return h('section', {
            style: {
              border: '1px solid ' + borderColor, borderRadius: '12px', padding: '16px',
              display: 'flex', flexDirection: 'column', gap: '12px',
              background: 'var(--dsw-alias-bg-layer-1)',
            },
          }, children);
        };

        const TaskRelinkPage = () => {
          const [rev, setRev] = React.useState(0);
          const [state, setState] = React.useState(() => {
            let sessions = [];
            try { sessions = collectSessionOptions(ctx.sessions?.list?.getSnapshot?.()); } catch {}
            return { loading: true, error: '', tasks: [], sessions };
          });
          React.useEffect(() => {
            let alive = true;
            const readSessions = () => {
              if (!alive) return;
              try {
                const sessions = collectSessionOptions(ctx.sessions?.list?.getSnapshot?.());
                setState((prev) => ({ ...prev, sessions }));
              } catch {}
            };
            const load = async () => {
              setState((prev) => ({ ...prev, loading: true, error: '' }));
              try { await ctx.sessions?.refresh?.(); } catch {}
              readSessions();
              const listed = await listScheduledTasks(ctx);
              if (!alive) return;
              if (listed.ok) {
                setState((prev) => {
                  let sessions = prev.sessions;
                  try { sessions = collectSessionOptions(ctx.sessions?.list?.getSnapshot?.()); } catch {}
                  return { loading: false, error: '', tasks: listed.tasks, sessions };
                });
              } else {
                setState((prev) => ({ ...prev, loading: false, error: listed.message }));
              }
            };
            let unsubSessions;
            let unsubSchedule;
            try { unsubSessions = ctx.sessions?.list?.subscribe?.(readSessions); } catch {}
            try { unsubSchedule = ctx.remote?.$on?.('schedule/changed', () => { void load(); }); } catch {}
            void load();
            return () => {
              alive = false;
              try { unsubSessions?.(); } catch {}
              try { unsubSchedule?.(); } catch {}
            };
          }, [rev]);
          const replaceTask = (updated) => {
            if (!updated || typeof updated !== 'object') {
              setRev((n) => n + 1);
              return;
            }
            setState((prev) => ({
              ...prev,
              tasks: prev.tasks.map((task) => (task.id === updated.id ? updated : task)),
            }));
          };
          const preferred = findRouterSession(state.sessions);
          const children = [
            h('div', {
              key: 'top',
              style: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '16px' },
            },
              h('div', {},
                h('h1', { style: { margin: 0, fontSize: '22px', lineHeight: '30px', fontWeight: 650 } }, LINK_LABEL),
                h('p', { style: { margin: '6px 0 0', fontSize: '13px', lineHeight: '20px', color: muted } },
                  '把自动化任务切换到你指定的已有会话。只改投递目标，不改执行时间、任务内容或启用状态。',
                ),
              ),
              h('button', {
                type: 'button',
                disabled: state.loading,
                onClick: () => setRev((n) => n + 1),
                style: state.loading ? { ...secondaryButton, ...disabledStyle } : secondaryButton,
              }, state.loading ? '刷新中…' : '刷新'),
            ),
            h('div', {
              key: 'hint',
              style: {
                padding: '10px 12px', borderRadius: '10px', fontSize: '12px', lineHeight: '19px', color: muted,
                background: 'var(--dsw-alias-interactive-bg-hover)',
              },
            }, '改绑后立即生效，任务面板会自动刷新，当前聊天界面不会被切换。'),
          ];
          if (state.error) {
            children.push(h('div', {
              key: 'error', role: 'alert',
              style: {
                padding: '10px 12px', borderRadius: '10px', fontSize: '12px', lineHeight: '19px',
                color: 'var(--dsw-alias-state-error-primary)', border: '1px solid ' + borderColor,
              },
            }, state.error));
          }
          if (state.tasks.length > 0) {
            children.push(...state.tasks.map((task) => h(TaskRow, {
              key: task.id,
              task,
              sessions: state.sessions,
              preferred,
              onChanged: replaceTask,
              onRefresh: () => setRev((n) => n + 1),
            })));
          } else if (!state.loading && !state.error) {
            children.push(h('div', {
              key: 'empty',
              style: {
                padding: '36px 20px', textAlign: 'center', borderRadius: '12px',
                border: '1px dashed ' + borderColor, color: muted, fontSize: '13px',
              },
            }, '还没有自动化任务。创建任务后可在这里快速改绑目标会话。'));
          }
          return h('div', {
            style: {
              height: '100%', overflowY: 'auto', background: 'var(--dsw-alias-bg-base)',
              color: 'var(--dsw-alias-label-primary)',
            },
          }, h('div', {
            style: {
              maxWidth: '900px', margin: '0 auto', padding: '28px 28px 48px',
              display: 'flex', flexDirection: 'column', gap: '16px', boxSizing: 'border-box',
            },
          }, children));
        };

        try {
          ctx.slots.inject('main', () => ctx.slots.register({
            name: 'main', key: LINK_PANEL,
          }, TaskRelinkPage));
          ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
            name: 'sidebar.panellist', id: LINK_PANEL, order: 15, label: () => LINK_LABEL,
          }, TaskRelinkIcon));
        } catch (e) {
          log('relink-slot-error', String(e?.stack || e));
        }

        ctx.effect(() => () => {
          disposed = true;
          try { document.removeEventListener('input', onComposerInput, true); } catch {}
          if (prewarmTimer) { clearTimeout(prewarmTimer); timerHandles.delete(prewarmTimer); prewarmTimer = null; }
          for (const handle of timerHandles) clearTimeout(handle);
          timerHandles.clear();
          for (const ref of [...retained]) releaseRef(ref);
          status.dispose();
          if (conversation.sendSession !== wrapped) return;
          if (ownDescriptor) Object.defineProperty(conversation, 'sendSession', ownDescriptor);
          else delete conversation.sendSession;
        });

      },
      __internals: {
        parseDecision, cacheKey, extractContext, sessionRowTitle, collectSessionOptions,
        findRouterSession, isRouterHomeAnchor, taskTargetTitle, listScheduledTasks, relinkScheduleTask,
      },
    };
  },
});
