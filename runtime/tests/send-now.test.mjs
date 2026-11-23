// Real pinned controller/inbox/loop methods; scheduler and model I/O stay controlled.
// DSH_PREFIX=/private/patched/prefix node --test runtime/tests/send-now.test.mjs
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';

if (!process.env.DSH_PREFIX) throw Error('Set DSH_PREFIX to a private patched candidate');
const prefix = resolve(process.env.DSH_PREFIX);
const base = join(prefix, 'node_modules/@deepseek-ai');
const temporary = mkdtempSync(join(tmpdir(), 'dsh-send-now-'));
after(() => rmSync(temporary, { recursive: true, force: true }));
symlinkSync(join(prefix, 'node_modules'), join(temporary, 'node_modules'), 'dir');
const load = name => import(pathToFileURL(join(base, name, 'lib/index.js')));
async function expose(name, exports) {
  const file = join(temporary, `${name}.mjs`);
  writeFileSync(file, readFileSync(join(base, name, 'lib/index.js'), 'utf8') + `\nexport { ${exports} };\n`);
  return import(pathToFileURL(file));
}
const { Context } = await load('cordis');
const { Session } = await load('dsh-session');
const { createUserMessage } = await load('dsh-llm');
const { SessionProjectionRegistry } = await load('dsh-session-projection');
const { ReactLoopInbox, ReactLoopAgent, inboxProjectionDefinition } = await expose(
  'dsh-agent-loop',
  'ReactLoopInbox, ReactLoopAgent, inboxProjectionDefinition',
);
const controllerSource = readFileSync(join(base, 'dsh-api-session-controller/lib/index.js'), 'utf8');
const start = controllerSource.indexOf('//#region lib/types/commands.js');
const end = controllerSource.indexOf('//#endregion', start);
assert(start >= 0 && end > start);
class RemoteError extends Error {
  constructor(code, message, details) { super(message); this.code = code; this.details = details; }
}
class AttachmentError extends Error {}
const { SessionCommandController } = Function(
  'createUserMessage', 'RemoteError', 'remoteErrorOf', 'AttachmentError',
  'hasApiSessionSubagentOwner', 'apiSessionSubagentOwnershipError', 'assertNever',
  controllerSource.slice(start, end) + '\nreturn {SessionCommandController};',
)(
  createUserMessage, RemoteError, () => undefined, AttachmentError,
  () => false, () => new RemoteError('session/agent-busy', 'unexpected subagent', {}),
  (value, label) => { throw new Error(`unreachable variant in ${label}: ${JSON.stringify(value)}`); },
);

async function fixture(t, { idle = false } = {}) {
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  const projections = new SessionProjectionRegistry(ctx);
  const projection = await projections.register(inboxProjectionDefinition);
  const session = Session.create(`send-now-${crypto.randomUUID()}`);
  const dispatch = { emit() {}, waterfall: async (_type, _args, fallback) => fallback() };
  const inbox = new ReactLoopInbox(projection.readerFor(session), session, dispatch);
  const claimed = [];
  const agent = Object.assign(Object.create(ReactLoopAgent.prototype), {
    id: session.id,
    session,
    inbox,
    dispatch,
    loopCtx: {
      get() { return undefined; },
      agents: { withInitiator: (_agent, callback) => callback() },
    },
    lifetimeSignal: new AbortController().signal,
    phase: idle
      ? { kind: 'idle', lastTurn: 0 }
      : { kind: 'running', turn: 1, step: 1, abort: new AbortController(), wakeRequested: false },
    // The production wakeDriver is under test; only its model-driving kick is
    // replaced with a real inbox claim at the same boundary.
    async kick() {
      const target = inbox.nextStep.length > 0 ? 'next-step' : 'next-turn';
      claimed.push(...inbox.claim(target, 1));
    },
  });
  const hostCtx = {
    get() { return undefined; },
    agents: { get: id => id === agent.id ? agent : undefined },
    attachments: { admitPromptContent: async content => content },
    fileUploads: {
      resolve: () => undefined,
      bindPrompt: () => ({ commit() {}, [Symbol.dispose]() {} }),
      retirePrompt() {},
    },
  };
  const controller = new SessionCommandController(hostCtx, {}, '/synthetic');
  controller.resolveAgent = async () => agent;
  return { agent, inbox, session, controller, claimed };
}

const prompt = (controller, agent, requestId, mode = 'queue') => controller.prompt({
  sessionId: agent.id,
  requestId,
  mode,
  content: [{ type: 'text', text: requestId }],
}, { kind: 'user', rpcId: requestId });
const sendNow = (controller, agent, itemId) => controller.updateQueue({
  sessionId: agent.id,
  itemId,
  action: { kind: 'send-now' },
});
const texts = items => items.map(item => item.content[0].text);
const ids = items => items.map(item => item.id);
const requestIds = items => items.map(item => item.source.rpcId);

async function queue(controller, agent, nextStep, nextTurn) {
  for (const id of nextStep) await prompt(controller, agent, id, 'steer');
  for (const id of nextTurn) await prompt(controller, agent, id);
}

test('send-now moves a later queued prompt first without re-prompting it', async t => {
  const { agent, inbox, session, controller } = await fixture(t);
  await queue(controller, agent, [], ['A', 'B', 'C']);
  const original = new Map(inbox.nextTurn.map(message => [message.content[0].text, message]));
  await sendNow(controller, agent, original.get('B').id);
  assert.equal(agent.phase.abort.signal.aborted, true);
  assert.equal(agent.phase.wakeRequested, true);
  assert.deepEqual(texts(inbox.nextStep), ['B']);
  assert.deepEqual(texts(inbox.nextTurn), ['A', 'C']);
  assert.deepEqual(inbox.nextStep[0], original.get('B'), 'the original message identity and content are retained');
  assert.equal(session.snapshotEvents().filter(event => event.type === 'user/message').length, 0);
  assert.deepEqual(texts(inbox.claim('next-step', 1)), ['B']);
  assert.deepEqual(texts(inbox.claim('next-turn', 2)), ['A']);
  assert.deepEqual(texts(inbox.nextTurn), ['C']);
});

test('send-now moves a selected interjection ahead of other next-step input only', async t => {
  const { agent, inbox, controller } = await fixture(t);
  await queue(controller, agent, ['S1', 'S2'], ['Q1']);
  const selected = inbox.nextStep[1];
  await sendNow(controller, agent, selected.id);
  assert.deepEqual(ids(inbox.nextStep), [selected.id, ...ids(inbox.nextStep).filter(id => id !== selected.id)]);
  assert.deepEqual(texts(inbox.nextStep), ['S2', 'S1']);
  assert.deepEqual(texts(inbox.nextTurn), ['Q1']);
  assert.deepEqual(texts(inbox.claim('next-step', 1)), ['S2', 'S1']);
});

test('send-now preserves recovered history and request identities without duplication', async t => {
  const { agent, inbox, session, controller } = await fixture(t);
  for (const id of ['A', 'B', 'C']) {
    const message = createUserMessage({
      source: { kind: 'user', rpcId: id },
      content: [{ type: 'text', text: id }],
    });
    session.append('user/message', message, { surfaceOp: 'append' });
    inbox.append('next-turn', message);
  }
  const before = new Map(inbox.nextTurn.map(message => [message.content[0].text, message]));
  await sendNow(controller, agent, before.get('B').id);
  assert.deepEqual(inbox.nextStep[0], before.get('B'));
  assert.deepEqual(requestIds([...inbox.nextStep, ...inbox.nextTurn]), ['B', 'A', 'C']);
  assert.equal(session.snapshotEvents().filter(event => event.type === 'user/message').length, 3);
  assert.deepEqual(texts(inbox.claim('next-step', 1)), ['B']);
});

test('send-now also wakes an idle session with the selected prompt first', async t => {
  const { agent, inbox, controller, claimed } = await fixture(t, { idle: true });
  for (const id of ['A', 'B', 'C']) {
    inbox.append('next-turn', createUserMessage({
      content: [{ type: 'text', text: id }],
      source: { kind: 'user', rpcId: id },
    }));
  }
  const selected = inbox.nextTurn[1];
  await sendNow(controller, agent, selected.id);
  await agent.activityDone;
  assert.deepEqual(texts(claimed), ['B']);
  assert.deepEqual(texts(inbox.nextTurn), ['A', 'C']);
});

test('send-now reports a missing pending item without cancelling or waking', async t => {
  const { agent, controller } = await fixture(t);
  await assert.rejects(
    sendNow(controller, agent, 'already-claimed'),
    error => error?.code === 'session/queue-item-not-found',
  );
  assert.equal(agent.phase.abort.signal.aborted, false);
  assert.equal(agent.phase.wakeRequested, false);
});
