import { registerHooks } from 'node:module';

// Resolve the two DSH runtime packages to tiny stubs so the host merge logic
// can run with plain Node.js, without an installed DSH profile.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@deepseek-ai/dsh-llm') {
      return { url: new URL('./stubs/dsh-llm.mjs', import.meta.url).href, shortCircuit: true };
    }
    if (specifier === '@deepseek-ai/dsh-auxiliary-model') {
      return { url: new URL('./stubs/dsh-auxiliary-model.mjs', import.meta.url).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
