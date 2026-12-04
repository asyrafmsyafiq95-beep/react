/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @emails react-core
 */

'use strict';

let React;
let ReactNoop;
let Scheduler;
let act;
let assertLog;
let waitFor;
let cache;
let cacheSignal;
let use;
let useState;
let startTransition;
let Suspense;
let Activity;

let pendingTexts;
let fetchText;
let computeValue;
let nextValue;

describe('ReactClientCache', () => {
  beforeEach(() => {
    jest.resetModules();

    React = require('react');
    ReactNoop = require('react-noop-renderer');
    Scheduler = require('scheduler');
    const InternalTestUtils = require('internal-test-utils');
    act = InternalTestUtils.act;
    assertLog = InternalTestUtils.assertLog;
    waitFor = InternalTestUtils.waitFor;
    cache = React.cache;
    cacheSignal = React.cacheSignal;
    use = React.use;
    useState = React.useState;
    startTransition = React.startTransition;
    Suspense = React.Suspense;
    Activity = React.Activity;

    // An async source: every call that isn't deduped logs a fetch.
    pendingTexts = new Map();
    fetchText = cache(text => {
      Scheduler.log('Fetch ' + text);
      let resolve;
      const promise = new Promise(r => {
        resolve = r;
      });
      pendingTexts.set(text, () => resolve(text));
      return promise;
    });

    // A sync source: every call that isn't deduped returns a new value.
    nextValue = 1;
    computeValue = cache(id => {
      const value = id + nextValue++;
      Scheduler.log('Compute ' + value);
      return value;
    });
  });

  function resolveText(text) {
    const resolve = pendingTexts.get(text);
    pendingTexts.delete(text);
    resolve();
  }

  function AsyncText({text}) {
    const value = use(fetchText(text));
    Scheduler.log(value);
    return value;
  }

  function Value({id, label}) {
    const value = computeValue(id);
    Scheduler.log('Render ' + (label ? label + ' ' : '') + value);
    return value;
  }

  // Suspends on a promise that isn't cached.
  function Gate({promise}) {
    use(promise);
    return null;
  }

  // The computations logged since the last check. For tests where how Fiber
  // splits the work into renders and prerenders doesn't matter, only how
  // often the function was called.
  function takeComputes() {
    return Scheduler.unstable_clearLog().filter(entry =>
      entry.startsWith('Compute'),
    );
  }

  function createGate() {
    let open;
    const promise = new Promise(r => {
      open = r;
    });
    return {promise, open};
  }

  // @gate !disableClientCache
  it('dedupes calls in one transition', async () => {
    const root = ReactNoop.createRoot();
    await act(() => {
      startTransition(() => {
        root.render(
          <>
            <AsyncText text="A" />
            <AsyncText text="A" />
          </>,
        );
      });
    });
    assertLog(['Fetch A']);

    await act(() => resolveText('A'));
    assertLog(['A', 'A']);
    expect(root).toMatchRenderedOutput('AA');
  });

  // @gate !disableClientCache
  it('shares a call in a handler inside startTransition with the render that follows', async () => {
    let setId;
    function App() {
      const [id, _setId] = useState(null);
      setId = _setId;
      return id === null ? null : <Value id={id} />;
    }
    const root = ReactNoop.createRoot();
    await act(() => root.render(<App />));
    assertLog([]);

    await act(() => {
      startTransition(() => {
        computeValue('B');
        setId('B');
      });
    });
    assertLog(['Compute B1', 'Render B1']);
    expect(root).toMatchRenderedOutput('B1');
  });

  it("doesn't share a call outside startTransition with the transition", async () => {
    let setId;
    function App() {
      const [id, _setId] = useState(null);
      setId = _setId;
      return id === null ? null : <Value id={id} />;
    }
    const root = ReactNoop.createRoot();
    await act(() => root.render(<App />));

    await act(() => {
      computeValue('C');
      startTransition(() => {
        setId('C');
      });
    });
    assertLog(['Compute C1', 'Compute C2', 'Render C2']);
    expect(root).toMatchRenderedOutput('C2');
  });

  it('calls again in a later transition', async () => {
    const root = ReactNoop.createRoot();
    await act(() => {
      startTransition(() => {
        root.render(<Value key="first" id="A" />);
      });
    });
    assertLog(['Compute A1', 'Render A1']);

    await act(() => {
      startTransition(() => {
        root.render(<Value key="second" id="A" />);
      });
    });
    assertLog(['Compute A2', 'Render A2']);
    expect(root).toMatchRenderedOutput('A2');
  });

  // @gate !disableClientCache
  it('reuses the answer of another transition that is still pending', async () => {
    // Two roots, so the transitions render separately. Lane numbers are shared
    // by the roots.
    const rootA = ReactNoop.createRoot();
    const rootB = ReactNoop.createRoot();

    await act(() => {
      startTransition(() => {
        rootA.render(<AsyncText text="A" />);
      });
    });
    assertLog(['Fetch A']);
    expect(rootA).toMatchRenderedOutput(null);

    // The first transition is still pending.
    await act(() => {
      startTransition(() => {
        rootB.render(<AsyncText text="A" />);
      });
    });
    assertLog([]);

    await act(() => resolveText('A'));
    assertLog(['A', 'A']);
    expect(rootA).toMatchRenderedOutput('A');
    expect(rootB).toMatchRenderedOutput('A');
  });

  // @gate !disableClientCache
  it('shares one cache between async actions until they all finish', async () => {
    let finishFirstAction;
    await act(() => {
      startTransition(async () => {
        computeValue('A');
        await new Promise(resolve => {
          finishFirstAction = resolve;
        });
      });
    });
    assertLog(['Compute A1']);

    // Actions that run at once share a lane, and so a cache.
    await act(() => {
      startTransition(async () => {
        computeValue('A');
      });
    });
    assertLog([]);

    await act(() => finishFirstAction());
    await act(() => {
      startTransition(() => {
        computeValue('A');
      });
    });
    assertLog(['Compute A2']);
  });

  // @gate !disableClientCache
  it("doesn't call again when an interrupted render starts over", async () => {
    let setUrgent;
    function Urgent() {
      const [value, _setValue] = useState(0);
      setUrgent = _setValue;
      Scheduler.log('Urgent ' + value);
      return null;
    }
    function Yield({id}) {
      Scheduler.log('Yield ' + id);
      return null;
    }
    const root = ReactNoop.createRoot();
    await act(() => root.render(<Urgent />));
    assertLog(['Urgent 0']);

    await act(async () => {
      startTransition(() => {
        root.render(
          <>
            <Urgent />
            <Value id="A" />
            <Yield id={1} />
            <Yield id={2} />
          </>,
        );
      });
      await waitFor(['Urgent 0', 'Compute A1', 'Render A1', 'Yield 1']);

      // Interrupt. The transition starts over after this.
      ReactNoop.flushSync(() => setUrgent(1));
      assertLog(['Urgent 1']);
    });
    assertLog(['Urgent 1', 'Render A1', 'Yield 1', 'Yield 2']);
    expect(root).toMatchRenderedOutput('A1');
  });

  // @gate !disableClientCache
  it('retries a boundary with what the commit that showed its fallback fetched', async () => {
    const root = ReactNoop.createRoot();
    await act(() => {
      root.render(
        <Suspense fallback="Loading">
          <AsyncText text="A" />
        </Suspense>,
      );
    });
    assertLog(['Fetch A']);
    expect(root).toMatchRenderedOutput('Loading');

    await act(() => resolveText('A'));
    assertLog(['A']);
    expect(root).toMatchRenderedOutput('A');
  });

  // @gate !disableClientCache
  it('shares calls between boundaries that one commit leaves waiting', async () => {
    const gate = createGate();
    const root = ReactNoop.createRoot();
    await act(() => {
      root.render(
        <>
          <Suspense fallback="(Loading 1)">
            <Gate promise={gate.promise} />
            <Value id="X" />
          </Suspense>
          <Suspense fallback="(Loading 2)">
            <Gate promise={gate.promise} />
            <Value id="X" />
          </Suspense>
        </>,
      );
    });
    // Nothing called a cached function before the fallbacks committed. Each
    // boundary still got a cache to share.
    expect(takeComputes()).toEqual(['Compute X1']);
    expect(root).toMatchRenderedOutput('(Loading 1)(Loading 2)');

    await act(() => gate.open());
    // Computed once, however the prerenders and retries were split.
    expect(takeComputes()).toEqual([]);
    expect(root).toMatchRenderedOutput('X1X1');
  });

  // @gate !disableClientCache
  it('holds what it held at first while updates commit through its content', async () => {
    const gate = createGate();
    function App({label}) {
      return (
        <>
          {label}
          <Suspense fallback="(Loading)">
            <Value id="X" />
            <Gate promise={gate.promise} />
          </Suspense>
        </>
      );
    }
    const root = ReactNoop.createRoot();
    await act(() => root.render(<App label="a" />));
    // The second render prerenders the content behind the fallback.
    assertLog(['Compute X1', 'Render X1', 'Render X1']);
    expect(root).toMatchRenderedOutput('a(Loading)');

    // Each of these commits renders the boundary's content again, which
    // suspends again.
    await act(() => root.render(<App label="b" />));
    expect(takeComputes()).toEqual([]);
    await act(() => root.render(<App label="c" />));
    expect(takeComputes()).toEqual([]);
    expect(root).toMatchRenderedOutput('c(Loading)');

    await act(() => gate.open());
    assertLog(['Render X1']);
    expect(root).toMatchRenderedOutput('cX1');
  });

  // @gate !disableClientCache
  it('lets go of its caches once its content commits', async () => {
    const gate = createGate();
    function App({version}) {
      return (
        <Suspense fallback="(Loading)">
          <Value key={version} id="X" />
          <Gate promise={gate.promise} />
        </Suspense>
      );
    }
    const root = ReactNoop.createRoot();
    await act(() => root.render(<App version={1} />));
    expect(takeComputes()).toEqual(['Compute X1']);
    await act(() => gate.open());
    expect(takeComputes()).toEqual([]);
    expect(root).toMatchRenderedOutput('X1');

    // The boundary isn't waiting anymore, so a later transition calls again.
    await act(() => {
      startTransition(() => root.render(<App version={2} />));
    });
    assertLog(['Compute X2', 'Render X2']);
    expect(root).toMatchRenderedOutput('X2');
  });

  // @gate !disableClientCache
  it("shows one answer inside a waiting boundary and outside it, and retries with the boundary's", async () => {
    const gate = createGate();
    function App({showOutside}) {
      return (
        <>
          {showOutside ? <Value id="X" /> : null}
          <Suspense fallback="(Loading)">
            <Value id="X" />
            <Gate promise={gate.promise} />
            {showOutside ? 'inside' : null}
          </Suspense>
        </>
      );
    }
    const root = ReactNoop.createRoot();
    await act(() => root.render(<App showOutside={false} />));
    assertLog(['Compute X1', 'Render X1', 'Render X1']);
    expect(root).toMatchRenderedOutput('(Loading)');

    // A later transition computes a newer answer outside the boundary. Inside
    // it, the transition reads the same answer.
    await act(() => {
      startTransition(() => root.render(<App showOutside={true} />));
    });
    assertLog(['Compute X2', 'Render X2', 'Render X2']);
    expect(root).toMatchRenderedOutput('X2(Loading)');

    // The retry after that commit reads what the boundary holds.
    await act(() => gate.open());
    assertLog(['Render X1']);
    expect(root).toMatchRenderedOutput('X2X1inside');
  });

  // @gate !disableClientCache
  it("doesn't read hidden content's calls outside it", async () => {
    function App({showOutside}) {
      return (
        <>
          {showOutside ? <Value id="H" /> : null}
          <Activity mode="hidden">
            <Value id="H" />
          </Activity>
        </>
      );
    }
    const root = ReactNoop.createRoot();
    await act(() => root.render(<App showOutside={false} />));
    assertLog(['Compute H1', 'Render H1']);

    await act(() => {
      startTransition(() => root.render(<App showOutside={true} />));
    });
    // The hidden content keeps reading its own answer.
    assertLog(['Compute H2', 'Render H2', 'Render H1']);
    expect(root).toMatchRenderedOutput('H2');
  });

  // @gate !disableClientCache
  it('reuses hidden content calls when it is revealed', async () => {
    function App({mode}) {
      return (
        <Activity mode={mode}>
          <Value id="H" />
        </Activity>
      );
    }
    const root = ReactNoop.createRoot();
    await act(() => root.render(<App mode="hidden" />));
    assertLog(['Compute H1', 'Render H1']);

    await act(() => {
      startTransition(() => root.render(<App mode="visible" />));
    });
    assertLog(['Render H1']);
    expect(root).toMatchRenderedOutput('H1');
  });

  // @gate !disableClientCache
  it('lets go of the hidden content cache once a commit shows the content', async () => {
    function App({mode, version}) {
      return (
        <Activity mode={mode}>
          <Value key={version} id="H" />
        </Activity>
      );
    }
    const root = ReactNoop.createRoot();
    await act(() => root.render(<App mode="hidden" version={1} />));
    assertLog(['Compute H1', 'Render H1']);
    await act(() => {
      startTransition(() => root.render(<App mode="visible" version={1} />));
    });
    assertLog(['Render H1']);

    await act(() => {
      startTransition(() => root.render(<App mode="visible" version={2} />));
    });
    assertLog(['Compute H2', 'Render H2']);
    expect(root).toMatchRenderedOutput('H2');
  });

  // @gate !disableClientCache
  it('reuses hidden content calls in the retry when the reveal lands on a fallback', async () => {
    const gate = createGate();
    function App({mode, gated}) {
      return (
        <Suspense fallback="(Loading)">
          <Activity mode={mode}>
            {gated ? <Gate promise={gate.promise} /> : null}
            <Value key={gated ? 'gated' : 'ungated'} id="H" />
          </Activity>
        </Suspense>
      );
    }
    const root = ReactNoop.createRoot();
    await act(() => root.render(<App mode="hidden" gated={false} />));
    assertLog(['Compute H1', 'Render H1']);

    // Reveal, and suspend before the cached call. The boundary shows its
    // fallback.
    await act(() => root.render(<App mode="visible" gated={true} />));
    expect(takeComputes()).toEqual([]);
    expect(root).toMatchRenderedOutput('(Loading)');

    await act(() => gate.open());
    expect(takeComputes()).toEqual([]);
    expect(root).toMatchRenderedOutput('H1');
  });

  it('lets go of a lane cache when its commit finishes, before the event ends', async () => {
    const root = ReactNoop.createRoot();
    await act(() => {
      ReactNoop.flushSync(() => root.render(<Value key={1} id="A" />));
      ReactNoop.flushSync(() => root.render(<Value key={2} id="A" />));
    });
    assertLog(['Compute A1', 'Render A1', 'Compute A2', 'Render A2']);
    expect(root).toMatchRenderedOutput('A2');
  });

  // @gate !disableClientCache
  it('shares one call between two roots that one transition updates', async () => {
    const rootA = ReactNoop.createRoot();
    const rootB = ReactNoop.createRoot();
    await act(() => {
      startTransition(() => {
        rootA.render(<Value id="X" />);
        rootB.render(<Value id="X" />);
      });
    });
    expect(takeComputes()).toEqual(['Compute X1']);
    expect(rootA).toMatchRenderedOutput('X1');
    expect(rootB).toMatchRenderedOutput('X1');
  });

  // @gate !disableClientCache
  it('shares a call before an await with the update an action sets after it', async () => {
    let setId;
    function App() {
      const [id, _setId] = useState(null);
      setId = _setId;
      return id === null ? null : <Value id={id} />;
    }
    const root = ReactNoop.createRoot();
    await act(() => root.render(<App />));

    let resume;
    await act(() => {
      startTransition(async () => {
        computeValue('A');
        await new Promise(resolve => {
          resume = resolve;
        });
        startTransition(() => setId('A'));
      });
    });
    assertLog(['Compute A1']);

    await act(() => resume());
    assertLog(['Render A1']);
    expect(root).toMatchRenderedOutput('A1');
  });

  // @gate !disableClientCache
  it('retries each waiting boundary with what it holds, when one render retries several', async () => {
    const gate = createGate();
    // The first boundary keeps the same element, so the second commit doesn't
    // render its content again.
    const first = (
      <Suspense fallback="(Loading 1)">
        <Value id="X" label="first" />
        <Gate promise={gate.promise} />
      </Suspense>
    );
    function App({second}) {
      return (
        <>
          {second ? (
            <Suspense fallback="(Loading 2)">
              <Value id="X" label="second" />
              <Gate promise={gate.promise} />
            </Suspense>
          ) : null}
          {first}
        </>
      );
    }
    const root = ReactNoop.createRoot();
    await act(() => root.render(<App second={false} />));
    expect(takeComputes()).toEqual(['Compute X1']);

    // A later commit leaves a second boundary waiting. It calls again.
    await act(() => root.render(<App second={true} />));
    expect(takeComputes()).toEqual(['Compute X2']);
    expect(root).toMatchRenderedOutput('(Loading 2)(Loading 1)');

    // One promise pings both. Neither reads what the other holds.
    await act(() => gate.open());
    expect(takeComputes()).toEqual([]);
    expect(root).toMatchRenderedOutput('X2X1');
  });

  // @gate !disableClientCache
  it("doesn't share what a waiting boundary holds through its retry", async () => {
    const gate = createGate();
    function After() {
      Scheduler.log('After');
      return 'after';
    }
    const rootA = ReactNoop.createRoot();
    const rootB = ReactNoop.createRoot();
    await act(() =>
      rootA.render(
        <Suspense fallback="(Loading)">
          <Value id="X" />
          <Gate promise={gate.promise} />
          <After />
        </Suspense>,
      ),
    );
    expect(takeComputes()).toEqual(['Compute X1']);

    // The retry reads what the boundary holds. Pause it there.
    gate.open();
    await waitFor(['Render X1']);

    // Another root's update, while the retry's lane is pending, isn't seeded
    // with the boundary's answer.
    ReactNoop.flushSync(() => rootB.render(<Value id="X" label="other" />));
    assertLog(['Compute X2', 'Render other X2']);

    await act(() => {});
    expect(takeComputes()).toEqual([]);
    expect(rootA).toMatchRenderedOutput('X1after');
  });

  // @gate !disableClientCache
  it('reads what a waiting boundary holds before the cache of the hidden content around it', async () => {
    const gate = createGate();
    function App({mode, version}) {
      return (
        <Activity mode={mode}>
          <Value key={version} id="X" label="outside" />
          <Suspense fallback="(Loading)">
            <Value id="X" label="inside" />
            <Gate promise={gate.promise} />
          </Suspense>
        </Activity>
      );
    }
    const root = ReactNoop.createRoot();
    await act(() => root.render(<App mode="visible" version={1} />));
    expect(takeComputes()).toEqual(['Compute X1']);
    expect(root).toMatchRenderedOutput('X1(Loading)');

    // Hide the content. A new call in it, outside the boundary, computes a
    // new answer for the hidden content's cache. The boundary's content still
    // reads the one it holds.
    await act(() => root.render(<App mode="hidden" version={2} />));
    const log = Scheduler.unstable_clearLog();
    expect(log).toContain('Compute X2');
    expect(log).toContain('Render outside X2');
    expect(log).toContain('Render inside X1');
    expect(log).not.toContain('Render inside X2');
  });

  // @gate !disableClientCache
  it('seeds a miss in hidden content from a pending transition', async () => {
    const gate = createGate();
    const rootA = ReactNoop.createRoot();
    const rootB = ReactNoop.createRoot();
    await act(() => {
      startTransition(() => {
        rootA.render(
          <>
            <Value id="H" />
            <Gate promise={gate.promise} />
          </>,
        );
      });
    });
    expect(takeComputes()).toEqual(['Compute H1']);

    // The transition is still pending.
    await act(() =>
      rootB.render(
        <Activity mode="hidden">
          <Value id="H" />
        </Activity>,
      ),
    );
    assertLog(['Render H1']);
  });

  it('calls a function that uses a hook every time, without breaking hooks', async () => {
    let calls = 0;
    const withState = cache(id => {
      calls++;
      const [count] = useState(0);
      return id + count;
    });
    function Reader({id}) {
      return withState(id);
    }
    const root = ReactNoop.createRoot();
    await act(() =>
      root.render(
        <>
          <Reader id="A" />
          <Reader id="A" />
        </>,
      ),
    );
    expect(calls).toBe(2);
    expect(root).toMatchRenderedOutput('A0A0');

    await act(() =>
      root.render(
        <>
          <Reader id="A" />
          <Reader id="A" />
        </>,
      ),
    );
    expect(calls).toBe(4);
    expect(root).toMatchRenderedOutput('A0A0');
  });

  it('calls a function that uses useMemoCache every time, without breaking its slots', async () => {
    const useMemoCache = require('react/compiler-runtime').c;
    let calls = 0;
    const withMemo = cache(id => {
      calls++;
      const $ = useMemoCache(1);
      if ($[0] === undefined || typeof $[0] === 'symbol') {
        $[0] = id + 'memo';
      }
      return $[0];
    });
    function Reader({id}) {
      const value = withMemo(id);
      const $ = useMemoCache(1);
      if ($[0] === undefined || typeof $[0] === 'symbol') {
        $[0] = 'own';
      }
      return value + $[0];
    }
    const root = ReactNoop.createRoot();
    await act(() =>
      root.render(
        <>
          <Reader id="A" />
          <Reader id="A" />
        </>,
      ),
    );
    expect(calls).toBe(2);
    expect(root).toMatchRenderedOutput('AmemoownAmemoown');

    await act(() =>
      root.render(
        <>
          <Reader id="A" />
          <Reader id="A" />
        </>,
      ),
    );
    expect(calls).toBe(4);
    expect(root).toMatchRenderedOutput('AmemoownAmemoown');
  });

  it('gives each caller its own context when the function reads one', async () => {
    const Theme = React.createContext('light');
    const readTheme = cache(() => use(Theme));
    function Reader() {
      return readTheme();
    }
    const root = ReactNoop.createRoot();
    await act(() =>
      root.render(
        <>
          <Reader />
          <Theme value="dark">
            <Reader />
          </Theme>
        </>,
      ),
    );
    expect(root).toMatchRenderedOutput('lightdark');
  });

  // @gate !disableClientCache
  it("calls a function that suspends in use() every time, and doesn't cache the suspension", async () => {
    let calls = 0;
    const readText = cache(text => {
      calls++;
      return use(fetchText(text)) + '!';
    });
    function Reader({text}) {
      const value = readText(text);
      Scheduler.log(value);
      return value;
    }
    const root = ReactNoop.createRoot();
    await act(() =>
      root.render(
        <Suspense fallback="(Loading)">
          <Reader text="A" />
          <Reader text="A" />
        </Suspense>,
      ),
    );
    // The function it calls is cached, so the data is fetched once.
    expect(takeComputes()).toEqual([]);
    expect(root).toMatchRenderedOutput('(Loading)');

    await act(() => resolveText('A'));
    assertLog(['A!', 'A!']);
    expect(root).toMatchRenderedOutput('A!A!');
    expect(calls).toBeGreaterThan(2);
  });

  it("doesn't cache a thrown promise", async () => {
    let resolved = false;
    let resolve;
    const promise = new Promise(r => {
      resolve = () => {
        resolved = true;
        r();
      };
    });
    const read = cache(() => {
      if (!resolved) {
        throw promise;
      }
      return 'done';
    });
    function Reader() {
      return read();
    }
    const root = ReactNoop.createRoot();
    await act(() =>
      root.render(
        <Suspense fallback="(Loading)">
          <Reader />
        </Suspense>,
      ),
    );
    expect(root).toMatchRenderedOutput('(Loading)');

    await act(() => resolve());
    expect(root).toMatchRenderedOutput('done');
  });

  // @gate !disableClientCache
  it('shares one cache between urgent updates, on every root', async () => {
    const rootA = ReactNoop.createRoot();
    const rootB = ReactNoop.createRoot();
    // A default update that suspends with no boundary stays pending.
    await act(() => rootA.render(<Gate promise={createGate().promise} />));

    // So the urgent cache outlives a sync update's commit on another root.
    await act(() => {
      ReactNoop.flushSync(() => rootB.render(<Value key={1} id="U" />));
    });
    assertLog(['Compute U1', 'Render U1']);
    await act(() => {
      ReactNoop.flushSync(() => rootB.render(<Value key={2} id="U" />));
    });
    assertLog(['Render U1']);
    expect(rootB).toMatchRenderedOutput('U1');
  });

  // @gate !disableClientCache
  it('lets go of a transition lane that a cached call claimed with no update', async () => {
    const stuck = createGate();
    let setLabel;
    function App({isStuck}) {
      const [label, _setLabel] = useState('start');
      setLabel = _setLabel;
      return (
        <>
          {isStuck ? <Value id="S" /> : null}
          {isStuck ? <Gate promise={stuck.promise} /> : null}
          {label}
        </>
      );
    }
    const rootA = ReactNoop.createRoot();
    const rootB = ReactNoop.createRoot();
    await act(() => rootA.render(<App isStuck={false} />));

    // A transition that suspends with no boundary keeps its lane, and its
    // cache, pending.
    await act(() => {
      startTransition(() => rootA.render(<App isStuck={true} />));
    });
    expect(takeComputes()).toEqual(['Compute S1']);
    expect(rootA).toMatchRenderedOutput('start');

    // Go once around the transition lanes, so the next one is the stuck one's.
    for (let i = 0; i < 9; i++) {
      await act(() => {
        startTransition(() => rootB.render(i));
      });
    }
    Scheduler.unstable_clearLog();

    // A cached call with no update claims the stuck lane for this event.
    await act(() => {
      startTransition(() => {
        computeValue('S');
      });
    });
    expect(takeComputes()).toEqual([]);

    // The next event's transition gets a lane of its own, so the stuck one
    // doesn't hold it up.
    await act(() => {
      startTransition(() => setLabel('next'));
    });
    Scheduler.unstable_clearLog();
    expect(rootA).toMatchRenderedOutput('next');
  });

  // @gate !disableClientCache
  it('keeps what a handler called for the update it sets after a sync commit', async () => {
    let setId;
    function App() {
      const [id, _setId] = useState(null);
      setId = _setId;
      return id === null ? null : <Value id={id} />;
    }
    const root = ReactNoop.createRoot();
    const other = ReactNoop.createRoot();
    await act(() => root.render(<App />));

    await act(() => {
      startTransition(() => {
        computeValue('B');
        ReactNoop.flushSync(() => other.render('other'));
        setId('B');
      });
    });
    assertLog(['Compute B1', 'Render B1']);
    expect(root).toMatchRenderedOutput('B1');
  });

  // @gate !disableClientCache
  it("doesn't copy an answer from one cache that's held around a position into another", async () => {
    const first = createGate();
    const second = createGate();
    const reads = {hidden: false, second: false, first: false};
    function MaybeValue({label}) {
      return reads[label] ? <Value id="K" label={label} /> : null;
    }
    function App({mode}) {
      return (
        <>
          <Suspense fallback="(1)">
            <MaybeValue label="first" />
            <Gate promise={first.promise} />
          </Suspense>
          <Activity mode={mode}>
            <MaybeValue label="hidden" />
            <Suspense fallback="(2)">
              <MaybeValue label="second" />
              <Gate promise={second.promise} />
            </Suspense>
          </Activity>
        </>
      );
    }
    const root = ReactNoop.createRoot();
    // One commit leaves both boundaries waiting. They hold the same cache.
    await act(() => root.render(<App mode="visible" />));
    expect(takeComputes()).toEqual([]);
    expect(root).toMatchRenderedOutput('(1)(2)');

    // Hide the Activity. Its content calls for the first time, into its own
    // cache. The second boundary's content reads that answer, but doesn't
    // copy it into what it holds, which the first boundary shares.
    reads.hidden = true;
    reads.second = true;
    await act(() => root.render(<App mode="hidden" />));
    const log = Scheduler.unstable_clearLog();
    expect(log).toContain('Compute K1');
    expect(log).toContain('Render second K1');

    // So the first boundary's retry calls again.
    reads.first = true;
    await act(() => first.open());
    assertLog(['Compute K2', 'Render first K2']);
  });

  // @gate !disableClientCache
  it('caches a thrown error for the transition', async () => {
    let calls = 0;
    const throws = cache(id => {
      calls++;
      throw new Error('Oops ' + id);
    });
    const errors = [];
    function Thrower({id}) {
      try {
        throws(id);
      } catch (error) {
        errors.push(error);
      }
      return null;
    }
    const root = ReactNoop.createRoot();
    await act(() => {
      startTransition(() => {
        root.render(
          <>
            <Thrower id={1} />
            <Thrower id={1} />
            <Thrower id={2} />
          </>,
        );
      });
    });
    expect(calls).toBe(2);
    expect(errors.length).toBe(3);
    expect(errors[0]).toBe(errors[1]);
    expect(errors[2]).not.toBe(errors[0]);
  });

  it('cacheSignal() returns null', async () => {
    let signalInRender;
    let signalInCachedFunction;
    const read = cache(() => {
      signalInCachedFunction = cacheSignal();
      return null;
    });
    function Component() {
      signalInRender = cacheSignal();
      return read();
    }
    const root = ReactNoop.createRoot();
    await act(() => root.render(<Component />));
    expect(signalInRender).toBe(null);
    expect(signalInCachedFunction).toBe(null);
    expect(cacheSignal()).toBe(null);
    let signalInHandler;
    startTransition(() => {
      signalInHandler = cacheSignal();
    });
    expect(signalInHandler).toBe(null);
  });

  // @gate disableClientCache
  it('calls the function every time when disabled', async () => {
    const root = ReactNoop.createRoot();
    await act(() => {
      startTransition(() => {
        root.render(
          <>
            <Value id="A" />
            <Value id="A" />
          </>,
        );
      });
    });
    assertLog(['Compute A1', 'Render A1', 'Compute A2', 'Render A2']);
  });
});
