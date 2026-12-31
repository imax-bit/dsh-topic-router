let nextId = 0;

export class BlockAssembler {
  push() {}
  blocks() { return []; }
}

export function createUserMessage(input) {
  nextId += 1;
  return {
    id: 'test-user-' + nextId,
    role: 'user',
    content: input.content,
    source: input.source,
  };
}

export function createAssistantMessage(input) {
  nextId += 1;
  return {
    id: 'test-assistant-' + nextId,
    role: 'assistant',
    content: input.content,
    source: { kind: 'model', provider: 'stub', model: 'stub', ...input.source },
  };
}
