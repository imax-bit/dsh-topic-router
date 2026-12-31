/**
 * Pure helpers shared by the Host merge route and its offline tests.
 * Keeping the log-reading logic free of DSH imports lets Node test it directly.
 */

export const MAX_MERGE_EXCHANGES = 200;
export const MAX_MERGE_CHARS = 500000;

/**
 * A short, explicit request to move the current conversation back.
 * Examples: "关联回去", "并回原会话", "把刚才的对话搬回原会话",
 * "回到话题路由器", "关联回原对话吧". It intentionally does not match
 * long task descriptions or questions.
 */
export const RELINK_COMMAND_RE = /^(?:(?:请|帮我|麻烦|先|你|把|将|这个|这次|这条|刚才的?|刚刚的?|对话|会话|消息|问答|内容|记录)\s*)*(?:关联回去|关联回原会话|关联回原对话|关联回原来的?(?:会话|对话)|并回原会话|并回原对话|并回原来的?(?:会话|对话)|并回去|合并回原会话|合并回原对话|合并回原来的?(?:会话|对话)|合并回去|搬回原会话|搬回原对话|搬回原来的?(?:会话|对话)|搬回去|挪回原会话|挪回原对话|挪回去|返回原会话|返回原对话|回到原会话|回到原对话|回到话题路由器|回到路由器|回退到原会话|回退到原对话)[吧啊呀哈。.!！~～\s]*$/;

export function isRelinkCommand(text) {
  return typeof text === 'string' && RELINK_COMMAND_RE.test(text.trim());
}

function textOfMessage(message) {
  const content = Array.isArray(message?.content) ? message.content : [];
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim();
}

/**
 * Extract the human-visible text Q&A from a Session event log, oldest first.
 * Tool calls/results and reasoning blocks are intentionally omitted; their
 * workspace effects remain on disk, and only the visible text is carried over.
 * A relink command itself is never moved.
 */
export function extractExchanges(events) {
  if (!Array.isArray(events)) return [];
  const out = [];
  let current = null;
  for (const event of events) {
    if (!event || typeof event !== 'object') continue;
    if (event.type === 'user/message') {
      // DSH records runtime context, skill instructions, time and plugin
      // snapshots as user/message events with their own source kinds. They
      // are hidden from the transcript and must never become visible chat
      // turns after a merge; only messages actually written by the human
      // carry source.kind === 'user'.
      if (event.data?.source?.kind !== 'user') continue;
      const text = textOfMessage(event.data);
      if (!text) continue;
      if (isRelinkCommand(text)) {
        current = null;
        continue;
      }
      current = { user: text, assistant: [] };
      out.push(current);
    } else if (event.type === 'assistant/message') {
      const message = event.data?.message ?? event.data;
      const text = textOfMessage(message);
      if (!text || !current) continue;
      current.assistant.push(text);
    }
  }
  return out.map((item) => ({
    user: item.user,
    assistant: item.assistant.join('\n\n'),
  }));
}

/** Highest turn number already used by a log (0 for an empty log). */
export function lastTurnOf(events) {
  let turn = 0;
  if (!Array.isArray(events)) return turn;
  for (const event of events) {
    const value = event?.data?.turn;
    if (typeof value === 'number' && Number.isFinite(value) && value > turn) turn = value;
  }
  return turn;
}

/** Best-effort provider/model attribution for moved assistant text. */
export function sourceRouteOf(events) {
  let route = null;
  if (!Array.isArray(events)) return route;
  for (const event of events) {
    if (event?.type !== 'assistant/message') continue;
    const message = event.data?.message ?? event.data;
    const source = message?.source;
    if (source && typeof source.provider === 'string' && source.provider && typeof source.model === 'string' && source.model) {
      route = { provider: source.provider, model: source.model };
    }
  }
  return route;
}
