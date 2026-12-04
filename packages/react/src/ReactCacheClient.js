/**
 * Copyright (c) Meta Platforms, Inc. and its affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @flow
 */

import type {
  ClientCache,
  ClientCacheScope,
} from 'react-reconciler/src/ReactInternalTypes';

import type {
  CacheNode,
  TerminatedCacheNode,
  ErroredCacheNode,
} from './ReactCacheNode';

import {disableClientCache} from 'shared/ReactFeatureFlags';
import ReactSharedInternals from 'shared/ReactSharedInternals';
import {
  UNTERMINATED,
  TERMINATED,
  ERRORED,
  createCacheNode,
  getChildCacheNode,
  peekChildCacheNode,
} from './ReactCacheNode';

function noopCache<A: Iterable<mixed>, T>(fn: (...A) => T): (...A) => T {
  // With the client cache disabled, `cache` has no caching behavior on the
  // client. We just return the function as-is.
  //
  // The rest of the behavior is the same as the server implementation — it
  // returns a new reference, extra properties like `displayName` are not
  // preserved, the length of the new function is 0, etc. That way apps can't
  // accidentally depend on those details.
  return function () {
    // $FlowFixMe[incompatible-type]: We don't want to use rest arguments since we transpile the code.
    return fn.apply(null, arguments);
  };
}

// On the client, a cache lives as long as a transition: every caller in one
// transition gets the same answer for the same arguments. The renderer decides
// which caches a call uses (see ReactFiberClientCache). This file keys the
// answers the way the server does, with the same nodes (see ReactCacheNode),
// and a thrown error is cached and thrown again.
//
// It's best effort. A function that uses a hook, `use` included, can't be
// skipped on a hit without breaking the hooks of the component that calls it.
// So once a call of it uses one, the cached function only calls it.

type Args = $ReadOnlyArray<mixed>;

function isThenable(value: mixed): boolean {
  return (
    value !== null &&
    typeof value === 'object' &&
    // $FlowFixMe[prop-missing]
    typeof value.then === 'function'
  );
}

function findAnswer(
  cache: ClientCache,
  fn: Function,
  args: Args,
): CacheNode<mixed> | void {
  let node: CacheNode<mixed> | void = cache.get(fn);
  for (let i = 0; node !== undefined && i < args.length; i++) {
    node = peekChildCacheNode(node, args[i]);
  }
  return node !== undefined && node.s !== UNTERMINATED ? node : undefined;
}

function writeAnswer(
  cache: ClientCache,
  fn: Function,
  args: Args,
  status: 1 | 2,
  value: mixed,
): void {
  let node: CacheNode<mixed>;
  const fnNode: CacheNode<mixed> | void = cache.get(fn);
  if (fnNode === undefined) {
    node = createCacheNode();
    cache.set(fn, node);
  } else {
    node = fnNode;
  }
  for (let i = 0; i < args.length; i++) {
    node = getChildCacheNode(node, args[i]);
  }
  if (status === TERMINATED) {
    const terminatedNode: TerminatedCacheNode<mixed> = node as any;
    terminatedNode.s = TERMINATED;
    terminatedNode.v = value;
  } else {
    const erroredNode: ErroredCacheNode<mixed> = node as any;
    erroredNode.s = ERRORED;
    erroredNode.v = value;
  }
}

function findAnswerIn(
  caches: $ReadOnlyArray<ClientCache>,
  fn: Function,
  args: Args,
): CacheNode<mixed> | void {
  for (let i = 0; i < caches.length; i++) {
    const answer = findAnswer(caches[i], fn, args);
    if (answer !== undefined) {
      return answer;
    }
  }
  return undefined;
}

// Another pending transition's answer. The caches already read miss again.
function findSeed(
  laneCachesOfEachRenderer: $ReadOnlyArray<$ReadOnlyArray<ClientCache | null>>,
  fn: Function,
  args: Args,
): CacheNode<mixed> | void {
  for (let i = 0; i < laneCachesOfEachRenderer.length; i++) {
    const caches = laneCachesOfEachRenderer[i];
    for (let j = 0; j < caches.length; j++) {
      const cache = caches[j];
      if (cache !== null) {
        const answer = findAnswer(cache, fn, args);
        if (answer !== undefined) {
          return answer;
        }
      }
    }
  }
  return undefined;
}

function clientCache<A: Iterable<mixed>, T>(fn: (...A) => T): (...A) => T {
  // Set once a call of `fn` uses a hook. From then on, `fn` is only called.
  let usesHooks = false;
  return function () {
    if (usesHooks) {
      // $FlowFixMe[incompatible-type]: We don't want to use rest arguments since we transpile the code.
      return fn.apply(null, arguments);
    }
    const dispatcher = ReactSharedInternals.A;
    let scope: null | ClientCacheScope = null;
    if (dispatcher !== null) {
      // Inside a render. Only a client renderer provides a scope, so on the
      // server (e.g. Fizz) the call isn't cached.
      const getScope = dispatcher.getClientCacheScope;
      if (getScope !== undefined) {
        scope = getScope();
      }
    } else {
      const getScope = ReactSharedInternals.C;
      if (getScope !== null) {
        scope = getScope();
      }
    }
    if (scope === null) {
      // $FlowFixMe[incompatible-type]: We don't want to use rest arguments since we transpile the code.
      return fn.apply(null, arguments);
    }
    const own = scope.own;
    const held = scope.held;
    const hasOneCache = own.length === 1 && held.length === 0;
    if (hasOneCache) {
      // The common case: one cache, and this transition may already have the
      // answer. It's looked up without passing `arguments` along.
      let node: CacheNode<mixed> | void = own[0].get(fn);
      for (let i = 0; node !== undefined && i < arguments.length; i++) {
        node = peekChildCacheNode(node, arguments[i]);
      }
      if (node !== undefined && node.s !== UNTERMINATED) {
        if (node.s === ERRORED) {
          throw node.v;
        }
        return node.v as any;
      }
    }

    const args: Array<mixed> = [];
    for (let i = 0; i < arguments.length; i++) {
      args.push(arguments[i]);
    }
    let answer = hasOneCache ? undefined : findAnswerIn(own, fn, args);
    let heldHasAnswer;
    if (answer === undefined) {
      answer = findAnswerIn(held, fn, args);
      heldHasAnswer = answer !== undefined;
      if (answer === undefined) {
        // Another pending transition may already have the answer.
        answer = findSeed(scope.laneCachesOfEachRenderer, fn, args);
      }
    } else {
      heldHasAnswer = findAnswerIn(held, fn, args) !== undefined;
    }

    let status: 1 | 2;
    let value: mixed;
    if (answer !== undefined) {
      status = answer.s === ERRORED ? ERRORED : TERMINATED;
      value = answer.v;
    } else {
      const startCall =
        dispatcher !== null ? dispatcher.startClientCacheCall : undefined;
      const finishCall =
        dispatcher !== null ? dispatcher.finishClientCacheCall : undefined;
      const mark = startCall !== undefined ? startCall() : null;
      try {
        // $FlowFixMe[incompatible-type]: We don't want to use rest arguments since we transpile the code.
        value = fn.apply(null, arguments);
        status = TERMINATED;
      } catch (error) {
        value = error;
        status = ERRORED;
      }
      if (finishCall !== undefined && finishCall(mark)) {
        // It used a hook. Nothing is cached, now or later. That includes a
        // call that suspended in `use`.
        usesHooks = true;
        if (status === ERRORED) {
          throw value;
        }
        return value as any;
      }
      if (status === ERRORED && isThenable(value)) {
        // A thrown promise suspends the caller. It isn't an answer.
        throw value;
      }
    }

    // Every cache this call is for keeps the answer, so a transition that has
    // one keeps it everywhere. What's held gets it only when none of it has
    // the answer.
    for (let i = 0; i < own.length; i++) {
      if (findAnswer(own[i], fn, args) === undefined) {
        writeAnswer(own[i], fn, args, status, value);
      }
    }
    if (!heldHasAnswer) {
      for (let i = 0; i < held.length; i++) {
        writeAnswer(held[i], fn, args, status, value);
      }
    }

    if (status === ERRORED) {
      throw value;
    }
    return value as any;
  };
}

export const cache: typeof noopCache = disableClientCache
  ? noopCache
  : clientCache;

// There's no AbortSignal on the client: a client cache isn't aborted, it's
// dropped once its transition is done.
export function cacheSignal(): null | AbortSignal {
  return null;
}
