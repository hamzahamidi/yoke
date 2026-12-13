// The extension half, with a fake `chrome` and no browser.
//
// The worker is a module with top level side effects: importing it is what makes
// it connect, so each test imports a fresh copy against a fresh fake. A query
// string on the specifier buys that second copy, because ESM caches by URL.
import assert from 'node:assert/strict';
import { test } from 'node:test';

interface Listeners<T extends unknown[]> {
  addListener(listener: (...args: T) => void): void;
  /** How many the module registered, which is what decides whether Chrome can wake it. */
  count(): number;
  fire(...args: T): void;
}

function slot<T extends unknown[]>(): Listeners<T> {
  const listeners: Array<(...args: T) => void> = [];
  return {
    addListener: (listener) => { listeners.push(listener); },
    count: () => listeners.length,
    fire: (...args) => { for (const listener of listeners) { listener(...args); } },
  };
}

interface FakePort {
  onMessage: Listeners<[unknown]>;
  onDisconnect: Listeners<[]>;
  responses: unknown[];
  postMessage(message: unknown): void;
}

interface Fake {
  /** One entry per `connectNative` that was allowed to succeed, newest last. */
  ports: FakePort[];
  tabs: {
    onActivated: Listeners<[unknown]>;
    onCreated: Listeners<[unknown]>;
    onUpdated: Listeners<[number, unknown, unknown]>;
  };
  debuggerEvents: Listeners<[unknown, string, unknown]>;
}

/**
 * Everything the worker touches while loading, and nothing else.
 *
 * Loading reaches `chrome.debugger` and `chrome.tabs` through the modules the
 * worker imports, so those have to answer even though no test drives them.
 */
function install(refuseFirstConnect = false): Fake {
  scheduled.length = 0;
  const ports: FakePort[] = [];
  let refusals = refuseFirstConnect ? 1 : 0;
  const tabs = {
    onActivated: slot<[unknown]>(),
    onCreated: slot<[unknown]>(),
    onUpdated: slot<[number, unknown, unknown]>(),
  };
  const debuggerEvents = slot<[unknown, string, unknown]>();
  const debuggerDetaches = slot<[unknown]>();
  (globalThis as { chrome?: unknown }).chrome = {
    runtime: {
      lastError: undefined,
      connectNative: (): FakePort => {
        if (refusals > 0) {
          refusals -= 1;
          // Stands in for an opening attempt that left the worker without a port.
          // Chrome reports a missing host through `onDisconnect` rather than by
          // throwing, but the state the worker is then in is this one.
          throw new Error('no port');
        }
        const responses: unknown[] = [];
        const port: FakePort = {
          onMessage: slot<[unknown]>(),
          onDisconnect: slot<[]>(),
          responses,
          postMessage: (message) => { responses.push(message); },
        };
        ports.push(port);
        return port;
      },
      onMessage: slot<[unknown, unknown, unknown]>(),
      onStartup: slot<[]>(),
      onInstalled: slot<[]>(),
    },
    tabs: {
      ...tabs,
      onRemoved: slot<[number]>(),
      get: async (tabId: number) => ({ id: tabId, windowId: 1 }),
      group: async () => 7,
    },
    tabGroups: {
      query: async () => [],
      update: async () => ({ id: 7, title: 'yoke' }),
      get: async () => ({ id: 7, title: 'yoke' }),
    },
    scripting: {
      executeScript: async () => [{ result: { found: true, x: 10, y: 20, hit: 'self' } }],
    },
    windows: { onCreated: slot<[unknown]>(), getAll: async () => [{ id: 1 }] },
    debugger: {
      onEvent: debuggerEvents,
      onDetach: debuggerDetaches,
      attach: async () => {},
      detach: async () => {},
      sendCommand: async () => ({}),
    },
    action: {
      setBadgeText: async () => {},
      setBadgeBackgroundColor: async () => {},
      setTitle: async () => {},
    },
  };
  return { ports, tabs, debuggerEvents };
}

interface Scheduled {
  delay: number;
  run(): void;
}

/**
 * The worker's own retries, held rather than run.
 *
 * A retry that fired by itself would land in whichever test happened to be
 * running by then, against that test's fake, so anything the worker schedules
 * for a second or more is recorded and each test runs what it wants. Shorter
 * timers are the tests' own and pass through.
 */
const scheduled: Scheduled[] = [];
const realSetTimeout = globalThis.setTimeout;
(globalThis as unknown as { setTimeout: unknown }).setTimeout = (handler: () => void, delay?: number) => {
  if ((delay ?? 0) >= 1_000) {
    scheduled.push({ delay: delay ?? 0, run: handler });
    return 0;
  }
  return realSetTimeout(handler, delay);
};

/** The timer the worker asked for last, which is the one a test has just caused. */
const latest = (): Scheduled | undefined => scheduled[scheduled.length - 1];

let copy = 0;

/** The worker, freshly loaded, after its opening attempt at the host has settled. */
async function load(refuseFirstConnect = false): Promise<Fake> {
  const fake = install(refuseFirstConnect);
  await import(`../extension/browser/background.js?copy=${++copy}`);
  // It asks `chrome.windows.getAll` before it connects, so the attempt lands a
  // turn of the loop after the import resolves.
  await settle();
  return fake;
}

const settle = () => new Promise((resolve) => { setTimeout(resolve, 0); });

test('it asks Chrome to wake it and records console values with their descriptions', async () => {
  const fake = await load();

  assert.ok(fake.tabs.onActivated.count() > 0, 'a tab switch should be able to start the worker');
  assert.ok(fake.tabs.onCreated.count() > 0, 'a new tab should be able to start the worker');

  const { attach, consoleFor, networkFor } = await import('../extension/browser/cdp.js');
  await attach(77);
  fake.debuggerEvents.fire({ tabId: 77 }, 'Runtime.consoleAPICalled', {
    type: 'log',
    args: [{ value: 42 }],
  });
  assert.equal(consoleFor(77, 1)[0]?.text, '42');

  fake.debuggerEvents.fire({ tabId: 77 }, 'Runtime.consoleAPICalled', {
    type: 'log',
    args: [
      { description: 'missing value' },
      { value: null },
      { value: 'plain text' },
      { value: false },
      { value: 42 },
      { value: { status: 'ready' } },
      { value: () => {}, description: 'callable' },
    ],
  });
  assert.equal(consoleFor(77, 1)[0]?.text, 'missing value null plain text false 42 {"status":"ready"} callable');

  const circular: Record<string, unknown> = {};
  circular['self'] = circular;
  fake.debuggerEvents.fire({ tabId: 77 }, 'Runtime.consoleAPICalled', {
    type: 'log',
    args: [
      { value: undefined },
      { value: circular, description: 'circular value' },
      { value: true },
    ],
  });
  assert.equal(consoleFor(77, 1)[0]?.text, ' circular value true');

  fake.debuggerEvents.fire({ tabId: 77 }, 'Log.entryAdded', {
    entry: { level: 'warning', text: 'from log', url: 'https://example.com', lineNumber: 8 },
  });
  fake.debuggerEvents.fire({ tabId: 77 }, 'Runtime.exceptionThrown', {
    exceptionDetails: { exception: { description: 'page error' } },
  });
  fake.debuggerEvents.fire({ tabId: 77 }, 'Network.requestWillBeSent', {
    request: { method: 'POST', url: 'https://example.com/api' }, type: 'XHR',
  });
  fake.debuggerEvents.fire({ tabId: 77 }, 'Network.responseReceived', {
    response: { url: 'https://example.com/api', status: 201 },
  });
  assert.deepEqual(consoleFor(77, 2).map((entry) => entry.text), ['from log', 'page error']);
  assert.deepEqual(networkFor(77, 1).map((entry) => [entry.method, entry.type, entry.status]), [['POST', 'XHR', 201]]);
});

test('evaluation preserves returned values and page exceptions', async () => {
  await load();
  const { attach, evaluate } = await import('../extension/browser/cdp.js');
  await attach(78);

  const chrome = (globalThis as unknown as {
    chrome: {
      debugger: {
        sendCommand: (target: { tabId: number }, method: string, params?: object) => Promise<unknown>;
      };
    };
  }).chrome;
  const replies: unknown[] = [
    { result: { type: 'undefined', description: 'Promise' } },
    { result: { type: 'undefined' } },
    { result: { type: 'string', value: 'plain text' } },
    { result: { type: 'object', value: { status: 'ready' } } },
    { exceptionDetails: { text: 'Uncaught', exception: { description: 'Error: page failed' } } },
  ];
  chrome.debugger.sendCommand = async (_target, method) => {
    assert.equal(method, 'Runtime.evaluate');
    return replies.shift() ?? {};
  };

  assert.deepEqual(await evaluate(78, 'Promise.resolve()'), { value: 'Promise', type: 'undefined', threw: false });
  assert.deepEqual(await evaluate(78, 'undefined'), { value: 'undefined', type: 'undefined', threw: false });
  assert.deepEqual(await evaluate(78, '"plain text"'), { value: 'plain text', type: 'string', threw: false });
  assert.deepEqual(await evaluate(78, '({ status: "ready" })'), {
    value: '{"status":"ready"}', type: 'object', threw: false,
  });
  assert.deepEqual(await evaluate(78, 'throw new Error()'), { value: 'Error: page failed', type: 'error', threw: true });
});

test('attach explains a debugger conflict and preserves other errors', async () => {
  await load();
  const { attach } = await import('../extension/browser/cdp.js');
  const chrome = (globalThis as unknown as {
    chrome: {
      debugger: {
        attach: (target: { tabId: number }, version: string) => Promise<void>;
      };
    };
  }).chrome;

  chrome.debugger.attach = async () => { throw new Error('Another debugger is already attached'); };
  await assert.rejects(() => attach(79), /already has a debugger attached/);

  chrome.debugger.attach = async () => { throw 'permission denied'; };
  await assert.rejects(() => attach(80), (error: unknown) => error === 'permission denied');
});

test('a tab switch reaches the host when the opening attempt failed', async () => {
  const fake = await load(true);
  assert.equal(fake.ports.length, 0, 'the opening attempt was refused');

  fake.tabs.onActivated.fire({ tabId: 7, windowId: 1 });
  await settle();

  assert.equal(fake.ports.length, 1, 'a tab switch should make it try the host again');
});

test('a new tab reaches the host when the opening attempt failed', async () => {
  const fake = await load(true);

  fake.tabs.onCreated.fire({ id: 8, windowId: 1 });
  await settle();

  assert.equal(fake.ports.length, 1, 'a new tab should make it try the host again');
});

test('browsing does not pile up connections on a worker that has one', async () => {
  const fake = await load();
  assert.equal(fake.ports.length, 1, 'loading connects once');

  fake.tabs.onActivated.fire({ tabId: 7, windowId: 1 });
  fake.tabs.onCreated.fire({ id: 8, windowId: 1 });
  await settle();

  assert.equal(fake.ports.length, 1, 'a live port leaves nothing to reconnect');
});

test('browsing does not shorten the backoff of a worker that is already retrying', async () => {
  const fake = await load();

  fake.ports[0]?.onDisconnect.fire();
  fake.tabs.onActivated.fire({ tabId: 7, windowId: 1 });
  await settle();

  assert.equal(fake.ports.length, 1, 'the retry already scheduled owns the next attempt');
});

/** One failed round: the port drops, and the retry it scheduled runs. */
async function failOnce(fake: Fake): Promise<number> {
  fake.ports[fake.ports.length - 1]?.onDisconnect.fire();
  const retry = latest();
  retry?.run();
  await settle();
  return retry?.delay ?? 0;
}

test('the delay doubles while the host keeps failing', async () => {
  const fake = await load();

  const delays = [await failOnce(fake), await failOnce(fake), await failOnce(fake)];

  assert.deepEqual(delays, [2_000, 4_000, 8_000], 'each failure should wait longer than the last');
});

test('a host that speaks and stays puts the delay back to a second', async () => {
  const fake = await load();
  await failOnce(fake);
  await failOnce(fake);

  const held = fake.ports[fake.ports.length - 1];
  held?.onMessage.fire({});
  // The window the port has to outlast before the connection counts as held.
  latest()?.run();
  held?.onDisconnect.fire();

  assert.equal(latest()?.delay, 2_000, 'a connection that held should clear the backoff');
});

test('a host that speaks and then exits keeps backing off', async () => {
  const fake = await load();

  const spoke = fake.ports[0];
  spoke?.onMessage.fire({});
  const holding = latest();
  spoke?.onDisconnect.fire();
  const first = latest()?.delay;
  // Late, and the port it was watching is gone, so there is nothing to clear.
  holding?.run();

  latest()?.run();
  await settle();
  fake.ports[fake.ports.length - 1]?.onDisconnect.fire();

  assert.equal(first, 2_000);
  assert.equal(latest()?.delay, 4_000, 'a port that did not last must not clear the backoff');
});

test('typing and pressing a key can focus a fresh page reference first', async () => {
  const fake = await load();
  const port = fake.ports[0];
  assert.ok(port);

  port.onMessage.fire({ id: 1, op: 'typeText', args: { tabId: 88, ref: 'e1', text: 'hello', pressEnter: true } });
  await settle();
  assert.deepEqual(port.responses.at(-1), { id: 1, ok: true, data: { tabId: 88, typed: 5 } });

  port.onMessage.fire({ id: 2, op: 'pressKey', args: { tabId: 88, ref: 'e1', key: 'Escape' } });
  await settle();
  assert.deepEqual(port.responses.at(-1), { id: 2, ok: true, data: { tabId: 88, key: 'Escape' } });
});

test('uploadFiles needs file access, then sets files on the marked input and reads them back', async () => {
  const fake = await load();
  const port = fake.ports[0];
  assert.ok(port);
  const chrome = (globalThis as unknown as { chrome: Record<string, any> }).chrome;
  let allowed = false;
  chrome['extension'] = { isAllowedFileSchemeAccess: async () => allowed };
  const sent: Array<[string, any]> = [];
  chrome['debugger'].sendCommand = async (_target: unknown, method: string, params?: any) => {
    sent.push([method, params]);
    if (method === 'DOM.getDocument') { return { root: { nodeId: 1 } }; }
    if (method === 'DOM.querySelector') { return { nodeId: 9 }; }
    return {};
  };
  const scripts: unknown[][] = [];
  chrome['scripting'].executeScript = async (details: { args: unknown[] }) => {
    scripts.push(details.args);
    return scripts.length % 2 === 1 ? [{ result: { target: 'input[type=file]#cv' } }] : [{ result: ['cv.pdf'] }];
  };

  port.onMessage.fire({ id: 1, op: 'uploadFiles', args: { tabId: 90, paths: ['/home/a/cv.pdf'] } });
  await settle();
  const refused = port.responses.at(-1) as { ok: boolean; error: string };
  assert.equal(refused.ok, false);
  assert.match(refused.error, /Allow access to file URLs/);

  allowed = true;
  port.onMessage.fire({ id: 2, op: 'uploadFiles', args: { tabId: 90, selector: '#cv', paths: ['/home/a/cv.pdf'] } });
  for (let turn = 0; turn < 5; turn += 1) { await settle(); }
  assert.deepEqual(port.responses.at(-1), {
    id: 2, ok: true, data: { tabId: 90, target: 'input[type=file]#cv', files: ['cv.pdf'] },
  });
  const mark = scripts[0]?.[2] as string;
  assert.deepEqual(scripts[0], [null, '#cv', mark, 1]);
  assert.deepEqual(scripts[1], [mark]);
  const setFiles = sent.find(([method]) => method === 'DOM.setFileInputFiles');
  assert.deepEqual(setFiles?.[1], { nodeId: 9, files: ['/home/a/cv.pdf'] });
  assert.equal(sent.find(([method]) => method === 'DOM.querySelector')?.[1].selector, `input[data-yoke-upload="${mark}"]`);
});

test('uploadFiles passes on what the page says is wrong with the target', async () => {
  const fake = await load();
  const port = fake.ports[0];
  assert.ok(port);
  const chrome = (globalThis as unknown as { chrome: Record<string, any> }).chrome;
  chrome['extension'] = { isAllowedFileSchemeAccess: async () => true };
  chrome['scripting'].executeScript = async () => [{ result: { error: 'this page has no file input.' } }];

  port.onMessage.fire({ id: 1, op: 'uploadFiles', args: { tabId: 91, paths: ['/home/a/cv.pdf'] } });
  for (let turn = 0; turn < 3; turn += 1) { await settle(); }
  assert.deepEqual(port.responses.at(-1), { id: 1, ok: false, error: 'this page has no file input.' });
});

interface FakeInput {
  tagName: string;
  type: string;
  id: string;
  disabled: boolean;
  multiple: boolean;
  dataset: Record<string, string>;
  files: Array<{ name: string }>;
  getAttribute(name: string): string | null;
}

function fakeInput(overrides: Partial<FakeInput> & { name?: string } = {}): FakeInput {
  const { name, ...rest } = overrides;
  return {
    tagName: 'INPUT', type: 'file', id: '', disabled: false, multiple: false, dataset: {}, files: [],
    getAttribute: (attribute) => (attribute === 'name' ? name ?? null : null),
    ...rest,
  };
}

function fakePage(inputs: FakeInput[], refs: Record<string, FakeInput> = {}, bySelector: Record<string, FakeInput> = {}): void {
  const scope = globalThis as unknown as Record<string, unknown>;
  scope['window'] = { __yokeRefs: new Map(Object.entries(refs)) };
  scope['document'] = {
    querySelectorAll: () => inputs,
    querySelector: (selector: string) => {
      if (selector === '##') { throw new SyntaxError('bad'); }
      const mark = /data-yoke-upload="([^"]+)"/.exec(selector)?.[1];
      if (mark !== undefined) { return inputs.find((input) => input.dataset['yokeUpload'] === mark) ?? null; }
      return bySelector[selector] ?? null;
    },
  };
}

test('markFileInput finds the one file input, marks it, and unmarkFileInput reads its files back', async () => {
  const { markFileInput, unmarkFileInput } = await import('../extension/browser/snapshot.js');
  const solo = fakeInput({ id: 'cv', name: 'resume', multiple: true });
  fakePage([solo]);
  assert.deepEqual(markFileInput(null, null, 'm1', 2), { target: 'input[type=file]#cv[name=resume]' });
  assert.equal(solo.dataset['yokeUpload'], 'm1');
  solo.files = [{ name: 'a.pdf' }, { name: 'b.pdf' }];
  assert.deepEqual(unmarkFileInput('m1'), ['a.pdf', 'b.pdf']);
  assert.equal(solo.dataset['yokeUpload'], undefined);
  assert.deepEqual(unmarkFileInput('gone'), []);
});

test('markFileInput explains every way the target can be wrong', async () => {
  const { markFileInput } = await import('../extension/browser/snapshot.js');
  const one = fakeInput({ id: 'one' });
  const two = fakeInput({ id: 'two' });
  const button = fakeInput({ tagName: 'BUTTON', type: 'submit' });
  const off = fakeInput({ disabled: true });
  fakePage([one, two], { e1: one, e2: button as FakeInput }, { '#off': off });

  assert.match(markFileInput(null, null, 'm', 1).error ?? '', /2 file inputs \(input\[type=file\]#one, input\[type=file\]#two\)/);
  assert.match(markFileInput('e9', null, 'm', 1).error ?? '', /e9 is not on this page any more/);
  assert.match(markFileInput(null, '#none', 'm', 1).error ?? '', /nothing on the page matches "#none"/);
  assert.match(markFileInput(null, '##', 'm', 1).error ?? '', /"##" is not a valid CSS selector/);
  assert.match(markFileInput('e2', null, 'm', 1).error ?? '', /button is not an <input type="file">/);
  assert.match(markFileInput(null, '#off', 'm', 1).error ?? '', /is disabled/);
  assert.match(markFileInput('e1', null, 'm', 2).error ?? '', /takes one file, and 2 were given/);
  fakePage([]);
  assert.match(markFileInput(null, null, 'm', 1).error ?? '', /no file input in its document/);
});
