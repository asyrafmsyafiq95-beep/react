/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @flow
 */

// The caches behind `cache()` on the client.
//
// A cache belongs to a lane and lives as long as that lane has work pending on
// some root. The urgent lanes share one cache. It's for deduping, not storage:
// once the lane is done the cache is dropped whole, and a later update calls
// the function again.
//
// Inside a render, a call reads the caches of the lanes being rendered. Some
// content also holds caches, so that a later render can finish what an
// earlier one started without fetching again. They're kept on the content's
// Offscreen instance, or a dehydrated boundary's state, and the render finds
// them on the stack: every boundary and Offscreen fiber pushes the content
// its children are in along with its Suspense handler.
//
// - A Suspense boundary that a commit first leaves showing its fallback is
//   handed the caches of its own position in that commit's render. It holds
//   them until its content commits. A retry continues the transition that
//   left the boundary waiting, so it has no cache of its own in the content.
// - A dehydrated Suspense or Activity boundary waits from the commit that
//   mounts it, and hydrating it continues that render. Its state holds the
//   caches of its position, until content mounted in its place commits.
// - Hidden Activity content gets a cache the first time it's entered while
//   hidden, and gets nothing from around it. It holds the cache until a
//   commit shows the content.
//
// On a miss, any call also reads the other lanes' caches before calling the
// function.

import type {Fiber, ClientCache, ClientCacheScope} from './ReactInternalTypes';
import type {Lane, Lanes, LaneMap} from './ReactFiberLane';
import type {StackCursor} from './ReactFiberStack';
import type {OffscreenInstance} from './ReactFiberOffscreenComponent';

import {disableClientCache} from 'shared/ReactFeatureFlags';
import ReactSharedInternals from 'shared/ReactSharedInternals';
import {
  NoLanes,
  createLaneMap,
  getClientCacheLanes,
  getLanesPendingOnAnyRoot,
  pickArbitraryLaneIndex,
  removeLanesOfWaitingWork,
} from './ReactFiberLane';
import {peekEntangledActionLane} from './ReactFiberAsyncAction';
import {createCursor, push, pop} from './ReactFiberStack';
import {SuspenseComponent} from './ReactWorkTags';
import {ensureScheduleIsScheduled} from './ReactFiberRootScheduler';
import {requestClientCacheLane} from './ReactFiberWorkLoop';

const laneCaches: LaneMap<ClientCache | null> = createLaneMap(null);
const laneCachesOfEachRenderer: $ReadOnlyArray<
  $ReadOnlyArray<ClientCache | null>,
> = [laneCaches];
const noCaches: $ReadOnlyArray<ClientCache> = [];
// The scope a call outside a render uses, by lane. Kept so a hit doesn't
// allocate.
const laneScopes: LaneMap<ClientCacheScope | null> = createLaneMap(null);
// The lanes that have a cache.
let lanesWithCaches: Lanes = NoLanes;
// The lanes whose caches a call outside a render used in this event. An update
// may still follow in the same event.
let lanesCalledInEvent: Lanes = NoLanes;

// The caches a render or a commit gives a position as its own: the caches of
// all its lanes, or, in content that waits, of only its updates' lanes. Each
// list is made the first time a position needs it. Hidden content has none.
type OwnCaches = {
  lanes: Lanes,
  ofAllLanes: $ReadOnlyArray<ClientCache> | null,
  ofUpdateLanes: $ReadOnlyArray<ClientCache> | null,
};

const renderOwnCaches: OwnCaches = {
  lanes: NoLanes,
  ofAllLanes: null,
  ofUpdateLanes: null,
};
// The lanes of the commit that hasn't finished its layout phase are kept: a
// view transition can run the mutation phase, where boundaries are handed
// caches, in a later task than the one that marked the lanes finished. Only one
// commit is open at a time.
const commitOwnCaches: OwnCaches = {
  lanes: NoLanes,
  ofAllLanes: null,
  ofUpdateLanes: null,
};

// The scope of a call in the render outside any content that holds caches.
let renderScope: ClientCacheScope | null = null;

function getLaneCache(index: number): ClientCache {
  let cache = laneCaches[index];
  if (cache === null) {
    cache = laneCaches[index] = new WeakMap();
    lanesWithCaches |= 1 << index;
  }
  return cache;
}

function getLaneCaches(lanes: Lanes): Array<ClientCache> {
  const caches = [];
  let remaining = getClientCacheLanes(lanes);
  while (remaining !== NoLanes) {
    const index = pickArbitraryLaneIndex(remaining);
    remaining &= ~(1 << index);
    caches.push(getLaneCache(index));
  }
  return caches;
}

function resetOwnCaches(own: OwnCaches, lanes: Lanes): void {
  own.lanes = lanes;
  own.ofAllLanes = null;
  own.ofUpdateLanes = null;
}

function getOwnCaches(
  own: OwnCaches,
  content: ClientCacheContent | null,
): $ReadOnlyArray<ClientCache> {
  if (content !== null) {
    if (content.inHiddenContent) {
      return noCaches;
    }
    if (content.inWaitingContent) {
      let caches = own.ofUpdateLanes;
      if (caches === null) {
        const lanes = removeLanesOfWaitingWork(own.lanes);
        caches = own.ofUpdateLanes =
          lanes === own.lanes ? getOwnCaches(own, null) : getLaneCaches(lanes);
      }
      return caches;
    }
  }
  let caches = own.ofAllLanes;
  if (caches === null) {
    caches = own.ofAllLanes = getLaneCaches(own.lanes);
  }
  return caches;
}

// The caches of a position, which a boundary is handed when it starts to wait.
// The lanes' caches are made here if no call has made them, so every waiting
// boundary has one.
function getCachesOfPosition(
  own: OwnCaches,
  content: ClientCacheContent | null,
): $ReadOnlyArray<ClientCache> {
  const caches = getOwnCaches(own, content);
  return content !== null ? addCaches(caches, content.held) : caches;
}

function addCaches(
  list: $ReadOnlyArray<ClientCache>,
  caches: $ReadOnlyArray<ClientCache>,
): $ReadOnlyArray<ClientCache> {
  let result = list;
  for (let i = 0; i < caches.length; i++) {
    const cache = caches[i];
    if (result.indexOf(cache) === -1) {
      result = result.concat([cache]);
    }
  }
  return result;
}

// Drops the cache of every lane that no root has pending.
function dropFinishedClientCaches(): void {
  const keep = getClientCacheLanes(
    getLanesPendingOnAnyRoot() |
      // An async action's lane counts as pending until the action finishes.
      peekEntangledActionLane() |
      commitOwnCaches.lanes |
      lanesCalledInEvent,
  );
  let drop = lanesWithCaches & ~keep;
  if (drop === NoLanes) {
    return;
  }
  lanesWithCaches &= ~drop;
  while (drop !== NoLanes) {
    const index = pickArbitraryLaneIndex(drop);
    drop &= ~(1 << index);
    laneCaches[index] = null;
    laneScopes[index] = null;
  }
}

// Called when the root schedule is processed, at the end of an event.
export function endClientCacheEvent(): void {
  lanesCalledInEvent = NoLanes;
  dropFinishedClientCaches();
}

// Called before a commit marks its lanes finished.
export function startClientCacheCommit(lanes: Lanes): void {
  resetOwnCaches(commitOwnCaches, lanes);
}

// Called once a commit's layout effects have run. A lane the commit finished
// loses its cache now, not at the end of the event.
export function finishClientCacheCommit(): void {
  // Let go of the lane caches the last render and this commit looked up, so
  // the ones dropped here can be collected.
  resetOwnCaches(renderOwnCaches, renderOwnCaches.lanes);
  resetOwnCaches(commitOwnCaches, NoLanes);
  renderScope = null;
  dropFinishedClientCaches();
}

// Outside a render, a call uses the cache of the lane an update scheduled
// right there would take.
function getClientCacheScopeOutsideRender(): ClientCacheScope {
  const lane: Lane = getClientCacheLanes(requestClientCacheLane());
  if (lanesCalledInEvent === NoLanes) {
    // Keep the cache for an update that may follow, until the event ends. The
    // end of the event also lets go of a transition lane the call claimed.
    ensureScheduleIsScheduled();
  }
  lanesCalledInEvent |= lane;
  const index = pickArbitraryLaneIndex(lane);
  let scope = laneScopes[index];
  if (scope === null) {
    scope = laneScopes[index] = {
      own: [getLaneCache(index)],
      held: noCaches,
      laneCachesOfEachRenderer,
    };
  }
  return scope;
}

if (!disableClientCache) {
  // Every client renderer adds its own caches. A call outside a render reads
  // and writes all of them.
  const prevGetScope = ReactSharedInternals.C;
  if (prevGetScope === null) {
    ReactSharedInternals.C = getClientCacheScopeOutsideRender;
  } else {
    // The combined scope of the last call, kept so a hit doesn't allocate.
    let lastMine: ClientCacheScope | null = null;
    let lastTheirs: ClientCacheScope | null = null;
    let lastScope: ClientCacheScope | null = null;
    ReactSharedInternals.C =
      function getClientCacheScopeForEveryRenderer(): ClientCacheScope {
        const mine = getClientCacheScopeOutsideRender();
        const theirs = prevGetScope();
        let scope = lastScope;
        if (scope === null || mine !== lastMine || theirs !== lastTheirs) {
          lastMine = mine;
          lastTheirs = theirs;
          scope = lastScope = {
            own: mine.own.concat(theirs.own),
            held: noCaches,
            laneCachesOfEachRenderer: mine.laneCachesOfEachRenderer.concat(
              theirs.laneCachesOfEachRenderer,
            ),
          };
        }
        return scope;
      };
  }
}

// Content that holds caches, as the cursor carries it through a render and the
// mutation phase tracks it through a commit. Each one is made where the
// content is entered and covers everything inside it.
type ClientCacheContent = {
  // What's held around the position, nearest first, each cache once. Hidden
  // content gets nothing from around it.
  +held: $ReadOnlyArray<ClientCache>,
  // Whether the position is in content that waits.
  +inWaitingContent: boolean,
  // Whether the position is in hidden content.
  +inHiddenContent: boolean,
  // The scope of a call in a render. Made at the first call.
  scope: ClientCacheScope | null,
};

// Content that holds caches inside its parent: a boundary's content that waits,
// or hidden content that's being revealed. Each list of held caches has every
// cache once.
function createHoldingContent(
  caches: $ReadOnlyArray<ClientCache>,
  parent: ClientCacheContent | null,
  waits: boolean,
): ClientCacheContent {
  return {
    held: parent === null ? caches : addCaches(caches, parent.held),
    inWaitingContent: waits || (parent !== null && parent.inWaitingContent),
    inHiddenContent: parent !== null && parent.inHiddenContent,
    scope: null,
  };
}

function createHiddenContent(instance: OffscreenInstance): ClientCacheContent {
  let caches = instance._clientCaches;
  if (caches === null) {
    // Hidden content gets its cache the first time it's entered while hidden,
    // and holds it until a commit shows the content.
    caches = instance._clientCaches = [new WeakMap()];
  }
  return {
    held: caches,
    inWaitingContent: false,
    inHiddenContent: true,
    scope: null,
  };
}

// The content a Suspense or Activity boundary's children are in. Only a
// dehydrated boundary holds caches itself: those of the render that mounted
// it, which hydrating it continues. A commit of content in its place replaces
// the state that holds them.
function getBoundaryContent(
  heldCaches: $ReadOnlyArray<ClientCache> | null,
  parent: ClientCacheContent | null,
): ClientCacheContent | null {
  return heldCaches !== null
    ? createHoldingContent(heldCaches, parent, true)
    : parent;
}

// The content an Offscreen fiber's children are in.
function getOffscreenContent(
  offscreenFiber: Fiber,
  isHidden: boolean,
  parent: ClientCacheContent | null,
): ClientCacheContent | null {
  const instance: OffscreenInstance = offscreenFiber.stateNode;
  const caches = instance._clientCaches;
  const boundary = offscreenFiber.return;
  if (boundary !== null && boundary.tag === SuspenseComponent) {
    // A Suspense boundary's content, which waits while the boundary holds
    // caches, whether or not it's hidden.
    return caches !== null
      ? createHoldingContent(caches, parent, true)
      : parent;
  }
  if (isHidden) {
    return createHiddenContent(instance);
  }
  // Hidden content that's being revealed holds its cache until a commit shows
  // it.
  return caches !== null ? createHoldingContent(caches, parent, false) : parent;
}

// In a render, the content the current position is in. Pushed along with the
// Suspense handler, and popped with it.
const clientCacheContentCursor: StackCursor<ClientCacheContent | null> =
  createCursor(null);

// Called by every Suspense handler push for a Suspense or Activity boundary,
// with what a dehydrated boundary's state holds.
export function pushBoundaryClientCaches(
  boundary: Fiber,
  heldCaches: $ReadOnlyArray<ClientCache> | null,
): void {
  push(
    clientCacheContentCursor,
    getBoundaryContent(heldCaches, clientCacheContentCursor.current),
    boundary,
  );
}

// Called by every Suspense handler push for an Offscreen fiber.
export function pushOffscreenClientCaches(
  offscreenFiber: Fiber,
  isHidden: boolean,
): void {
  push(
    clientCacheContentCursor,
    getOffscreenContent(
      offscreenFiber,
      isHidden,
      clientCacheContentCursor.current,
    ),
    offscreenFiber,
  );
}

// Called by every Suspense handler push for a LegacyHidden fiber. Its content
// uses the caches around it like any other: it may not hide anything, and
// nothing would let a cache of its own go.
export function reuseClientCacheContentOnStack(fiber: Fiber): void {
  push(clientCacheContentCursor, clientCacheContentCursor.current, fiber);
}

export function popClientCacheContent(fiber: Fiber): void {
  pop(clientCacheContentCursor, fiber);
}

export function resetClientCacheForRender(lanes: Lanes): void {
  resetOwnCaches(renderOwnCaches, lanes);
  renderScope = null;
}

function getRenderScope(): ClientCacheScope {
  let scope = renderScope;
  if (scope === null) {
    scope = renderScope = {
      own: getOwnCaches(renderOwnCaches, null),
      held: noCaches,
      laneCachesOfEachRenderer,
    };
  }
  return scope;
}

export function getClientCacheScopeInRender(): ClientCacheScope {
  const content = clientCacheContentCursor.current;
  if (content === null) {
    return getRenderScope();
  }
  let scope = content.scope;
  if (scope === null) {
    const own = getOwnCaches(renderOwnCaches, content);
    const held = [];
    for (let i = 0; i < content.held.length; i++) {
      const cache = content.held[i];
      if (own.indexOf(cache) === -1) {
        held.push(cache);
      }
    }
    scope = content.scope = {own, held, laneCachesOfEachRenderer};
  }
  return scope;
}

// In the mutation phase, the content the commit is in. Set on entering a
// boundary or Offscreen fiber, and restored on leaving it.
let commitContent: ClientCacheContent | null = null;

// Called with what the boundary's state held before the commit, if it was
// dehydrated.
export function enterBoundaryClientCachesInCommit(
  heldCaches: $ReadOnlyArray<ClientCache> | null,
): ClientCacheContent | null {
  const prevContent = commitContent;
  commitContent = getBoundaryContent(heldCaches, prevContent);
  return prevContent;
}

export function enterOffscreenClientCachesInCommit(
  offscreenFiber: Fiber,
  isHidden: boolean,
): ClientCacheContent | null {
  const prevContent = commitContent;
  commitContent = getOffscreenContent(offscreenFiber, isHidden, prevContent);
  return prevContent;
}

export function leaveClientCachesInCommit(
  prevContent: ClientCacheContent | null,
): void {
  commitContent = prevContent;
}

// Called in the mutation phase, before the commit enters the boundary, when a
// Suspense boundary that showed its content, or is new, shows its fallback. It's
// handed the caches of its own position in the render being committed, and
// holds them until a commit shows its content again.
export function commitClientCachesOfWaitingBoundary(primaryChild: Fiber): void {
  const instance: OffscreenInstance = primaryChild.stateNode;
  if (instance._clientCaches === null) {
    instance._clientCaches = getCachesOfPosition(
      commitOwnCaches,
      commitContent,
    );
  }
}

// In a render, the caches a dehydrated boundary the render mounts holds: those
// of its position.
export function getClientCachesForDehydratedBoundary(): $ReadOnlyArray<ClientCache> {
  return getCachesOfPosition(renderOwnCaches, clientCacheContentCursor.current);
}
