// Exercise the actual Typert schemas, not just SessionCommandController.
// DSH_PREFIX=/private/patched/prefix node --test runtime/tests/send-now-schema.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';

if (!process.env.DSH_PREFIX) throw Error('Set DSH_PREFIX to a private patched candidate');
const prefix = resolve(process.env.DSH_PREFIX);
const base = join(prefix, 'node_modules/@deepseek-ai');
const request = { sessionId: 'session-1', itemId: 'message-1', action: { kind: 'send-now' } };

function updateQueueDescriptor(info) {
  const descriptor = info.descriptors.find(item => item.method === 'updateQueue');
  assert(descriptor, 'session/updateQueue descriptor is registered');
  return descriptor;
}

function assertActionAccepted(descriptor) {
  for (const key of ['codec', 'strictCodec']) {
    const result = descriptor.parameters[0][key].create().safeParse(request);
    assert.equal(result.success, true, `${key} must accept send-now`);
  }
}

test('Host Typert schema accepts send-now', async () => {
  const { TYPERT } = await import(pathToFileURL(join(base, 'dsh-api-session-controller/lib/typert.host.js')));
  assertActionAccepted(updateQueueDescriptor({ descriptors: TYPERT.invocations }));
});

test('session-controller remote-client schema accepts send-now', async () => {
  const { default: info } = await import(pathToFileURL(join(base, 'dsh-api-session-controller/lib/typert.remote-client.js')));
  assertActionAccepted(updateQueueDescriptor(info));
});

test('dsh-api-remotes bundled schema accepts send-now', async () => {
  const require = createRequire(import.meta.url);
  let bundle;
  globalThis.window = { __ModuleLoader__: { load: ({ factory }) => { bundle = factory(require); } } };
  try {
    await import(pathToFileURL(join(base, 'dsh-api-remotes/lib/client.js')));
    const mounted = [];
    await bundle.apply({ remote: { $mount: async info => { mounted.push(info); return async () => {}; } } });
    const descriptors = mounted.flatMap(info => info.descriptors);
    assertActionAccepted(updateQueueDescriptor({ descriptors }));
  } finally {
    delete globalThis.window;
  }
});
