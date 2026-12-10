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
import type {SuspenseState} from './ReactFiberSuspenseComponent';
import type {ActivityState} from './ReactFiberActivityComponent';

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
import {OffscreenComponent, SuspenseComponent} from './ReactWorkTags';
import {ensureScheduleIsScheduled} from './ReactFiberRootScheduler';
import {requestClientCacheLane} from './ReactFiberWorkLoop';

export const laneCaches: LaneMap<ClientCache | null> = createLaneMap(null);
const seeds: $ReadOnlyArray<$ReadOnlyArray<ClientCache | null>> = [laneCaches];
const noCaches: $ReadOnlyArray<ClientCache> = [];
// The scope a call outside a render uses, by lane. Kept so a hit doesn't
// allocate.
const laneScopes: LaneMap<ClientCacheScope | null> = createLaneMap(null);
// The lanes that have a cache.
let lanesWithCaches: Lanes = NoLanes;
// The lanes of a commit that hasn't finished its layout phase. A view
// transition can run the mutation phase, where boundaries are handed caches,
// in a later task than the one that marked the lanes finished.
let committingLanes: Lanes = NoLanes;
// The lanes whose caches a call outside a render used in this event. An update
// may still follow in the same event.
let lanesCalledInEvent: Lanes = NoLanes;

// The caches a render or a commit gives a position as its own: the caches of
// its lanes, or, in content that waits, of the lanes left once the work of
// waiting content is removed. Each is made the first time a position needs it.
// Hidden content has none.
type OwnCaches = {
  lanes: Lanes,
  ofLanes: $ReadOnlyArray<ClientCache> | null,
  inWaitingContent: $ReadOnlyArray<ClientCache> | null,
};

const renderOwnCaches: OwnCaches = {
  lanes: NoLanes,
  ofLanes: null,
  inWaitingContent: null,
};
const commitOwnCaches: OwnCaches = {
  lanes: NoLanes,
  ofLanes: null,
  inWaitingContent: null,
};

// The scope of a call in the render outside any content that holds caches.
let renderScope: ClientCacheScope | null = null;

// With more than one client renderer, the combined scope of the last call
// outside a render.
let lastScopeForEveryRenderer: ClientCacheScope | null = null;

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
  own.ofLanes = null;
  own.inWaitingContent = null;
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
      let caches = own.inWaitingContent;
      if (caches === null) {
        const lanes = removeLanesOfWaitingWork(own.lanes);
        caches = own.inWaitingContent =
          lanes === own.lanes ? getOwnCaches(own, null) : getLaneCaches(lanes);
      }
      return caches;
    }
  }
  let caches = own.ofLanes;
  if (caches === null) {
    caches = own.ofLanes = getLaneCaches(own.lanes);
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

// A layout effect can start another write before the lane cache expires.
// If the earlier write committed, it is the base for that next write.
export function retireStoreGroups(lanes: Lanes): void {
  let retired =
    lanes &
    lanesWithCaches &
    ~getLanesPendingOnAnyRoot() &
    ~peekEntangledActionLane();
  while (retired !== NoLanes) {
    const index = pickArbitraryLaneIndex(retired);
    retired &= ~(1 << index);
    const cache = laneCaches[index];
    if (cache !== null) cache.delete(ReactSharedInternals);
  }
}

// Drops the cache of every lane that no root has pending.
function dropFinishedClientCaches(): void {
  const keep = getClientCacheLanes(
    getLanesPendingOnAnyRoot() |
      // An async action's lane counts as pending until the action finishes.
      peekEntangledActionLane() |
      committingLanes |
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
  lastScopeForEveryRenderer = null;
}

// Called when the root schedule is processed, at the end of an event.
export function endClientCacheEvent(): void {
  lanesCalledInEvent = NoLanes;
  dropFinishedClientCaches();
}

// Called before a commit marks its lanes finished.
export function startClientCacheCommit(lanes: Lanes): void {
  committingLanes |= lanes;
}

// Called once a commit's layout effects have run. A lane the commit finished
// loses its cache now, not at the end of the event.
export function finishClientCacheCommit(): void {
  committingLanes = NoLanes;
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
      seeds,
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
    let lastMine: ClientCacheScope | null = null;
    let lastTheirs: ClientCacheScope | null = null;
    ReactSharedInternals.C =
      function getClientCacheScopeForEveryRenderer(): ClientCacheScope {
        const mine = getClientCacheScopeOutsideRender();
        const theirs = prevGetScope();
        let scope = lastScopeForEveryRenderer;
        if (scope === null || mine !== lastMine || theirs !== lastTheirs) {
          lastMine = mine;
          lastTheirs = theirs;
          scope = lastScopeForEveryRenderer = {
            own: mine.own.concat(theirs.own),
            held: noCaches,
            seeds: mine.seeds.concat(theirs.seeds),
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

function createWaitingContent(
  caches: $ReadOnlyArray<ClientCache>,
  parent: ClientCacheContent | null,
): ClientCacheContent {
  return {
    held: addCaches(
      addCaches(noCaches, caches),
      parent !== null ? parent.held : noCaches,
    ),
    inWaitingContent: true,
    inHiddenContent: parent !== null && parent.inHiddenContent,
    scope: null,
  };
}

function createRevealedContent(
  caches: $ReadOnlyArray<ClientCache>,
  parent: ClientCacheContent | null,
): ClientCacheContent {
  return {
    held: addCaches(
      addCaches(noCaches, caches),
      parent !== null ? parent.held : noCaches,
    ),
    inWaitingContent: parent !== null && parent.inWaitingContent,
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

// The content a Suspense or Activity boundary's children are in. A dehydrated
// boundary holds the caches of the render that mounted it, and hydrating it
// continues that render. A commit of content in its place replaces the state
// that holds them. Any other boundary holds nothing itself.
function getBoundaryContent(
  boundary: Fiber,
  parent: ClientCacheContent | null,
): ClientCacheContent | null {
  const current = boundary.alternate;
  if (current === null) {
    return parent;
  }
  const state: SuspenseState | ActivityState | null = current.memoizedState;
  if (
    state === null ||
    state.dehydrated === null ||
    state.clientCaches === null
  ) {
    return parent;
  }
  return createWaitingContent(state.clientCaches, parent);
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
    return caches !== null ? createWaitingContent(caches, parent) : parent;
  }
  if (isHidden) {
    return createHiddenContent(instance);
  }
  // Hidden content that's being revealed holds its cache until a commit shows
  // it.
  return caches !== null ? createRevealedContent(caches, parent) : parent;
}

// In a render, the content the current position is in. Pushed along with the
// Suspense handler, and popped with it.
const clientCacheContentCursor: StackCursor<ClientCacheContent | null> =
  createCursor(null);

// Called by every Suspense handler push for a Suspense or Activity boundary.
export function pushBoundaryClientCaches(boundary: Fiber): void {
  push(
    clientCacheContentCursor,
    getBoundaryContent(boundary, clientCacheContentCursor.current),
    boundary,
  );
}

// Called by every Suspense handler push for an Offscreen or LegacyHidden
// fiber. LegacyHidden content uses the lanes' caches like any other: it may
// not hide anything, and nothing would let its cache go.
export function pushOffscreenClientCaches(
  fiber: Fiber,
  isHidden: boolean,
): void {
  const parent = clientCacheContentCursor.current;
  push(
    clientCacheContentCursor,
    fiber.tag === OffscreenComponent
      ? getOffscreenContent(fiber, isHidden, parent)
      : parent,
    fiber,
  );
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
      seeds,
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
    scope = content.scope = {own, held, seeds};
  }
  return scope;
}

// In the mutation phase, the content the commit is in. Set on entering a
// boundary or Offscreen fiber, and restored on leaving it.
let commitContent: ClientCacheContent | null = null;

export function enterBoundaryClientCachesInCommit(
  boundary: Fiber,
): ClientCacheContent | null {
  const prevContent = commitContent;
  commitContent = getBoundaryContent(boundary, prevContent);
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

// Called in the mutation phase when a commit hides an Offscreen fiber's
// content. A Suspense boundary whose content the commit first hides behind its
// fallback is handed the caches of its own position in the render being
// committed. It holds them until a commit shows its content again.
export function commitClientCachesOfHiddenContent(
  offscreenFiber: Fiber,
  committedLanes: Lanes,
): void {
  const instance: OffscreenInstance = offscreenFiber.stateNode;
  const boundary = offscreenFiber.return;
  if (
    boundary !== null &&
    boundary.tag === SuspenseComponent &&
    instance._clientCaches === null
  ) {
    // Made for the commit at the first boundary it hands caches to, and let go
    // once the commit finishes.
    if (commitOwnCaches.lanes !== committedLanes) {
      resetOwnCaches(commitOwnCaches, committedLanes);
    }
    instance._clientCaches = getCachesOfPosition(
      commitOwnCaches,
      commitContent,
    );
  }
}

// Called in the mutation phase for a Suspense boundary that was dehydrated.
// If it now shows its fallback on the client, its content still waits on what
// the boundary held. The boundary's state already counted as a fallback, so
// the content isn't marked with a visibility change.
export function commitClientCachesOfDehydratedBoundary(
  suspenseFiber: Fiber,
  prevState: SuspenseState,
): void {
  const offscreenFiber = suspenseFiber.child;
  if (
    suspenseFiber.memoizedState !== null &&
    offscreenFiber !== null &&
    offscreenFiber.tag === OffscreenComponent
  ) {
    const instance: OffscreenInstance = offscreenFiber.stateNode;
    instance._clientCaches = prevState.clientCaches;
  }
}

// In a render, the caches of the current position, for a dehydrated boundary
// the render mounts.
export function getClientCachesOfPosition(): $ReadOnlyArray<ClientCache> {
  return getCachesOfPosition(renderOwnCaches, clientCacheContentCursor.current);
}
