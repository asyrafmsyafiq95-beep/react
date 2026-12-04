/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @flow
 */

import type {AsyncDispatcher, Fiber} from './ReactInternalTypes';
import type {Cache} from './ReactFiberCacheComponent';

import {readContext} from './ReactFiberNewContext';
import {CacheContext} from './ReactFiberCacheComponent';
import {getClientCacheScopeInRender} from './ReactFiberClientCache';
import {startClientCacheCall, finishClientCacheCall} from './ReactFiberHooks';
import {disableClientCache} from 'shared/ReactFeatureFlags';

import {current as currentOwner} from './ReactCurrentFiber';

function getCacheForType<T>(resourceType: () => T): T {
  const cache: Cache = readContext(CacheContext);
  let cacheForType: T | void = cache.data.get(resourceType) as any;
  if (cacheForType === undefined) {
    cacheForType = resourceType();
    cache.data.set(resourceType, cacheForType);
  }
  return cacheForType;
}

function cacheSignal(): null | AbortSignal {
  // There's no AbortSignal on the client. `cacheSignal()` from the `react`
  // package returns null without asking.
  return null;
}

export const DefaultAsyncDispatcher: AsyncDispatcher = {
  getCacheForType,
  cacheSignal,
  units: null,
} as any;

if (!disableClientCache) {
  DefaultAsyncDispatcher.getClientCacheScope = getClientCacheScopeInRender;
  DefaultAsyncDispatcher.startClientCacheCall = startClientCacheCall;
  DefaultAsyncDispatcher.finishClientCacheCall = finishClientCacheCall;
}

if (__DEV__) {
  DefaultAsyncDispatcher.getOwner = (): null | Fiber => {
    return currentOwner;
  };
}
