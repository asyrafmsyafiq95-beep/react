/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @flow
 */

import type {ClientCache} from 'react-reconciler/src/ReactInternalTypes';
import type {ReactStore} from 'shared/ReactTypes';
import {REACT_STORE_TYPE} from 'shared/ReactSymbols';
import {enableStore, enableGestureTransition} from 'shared/ReactFeatureFlags';
import ReactSharedInternals from 'shared/ReactSharedInternals';

// When two lanes write the same unread store, link their caches. Only
// the first write saves the old value, so at most one WeakMap in this
// renderer holds the base. WeakMaps cannot be merged by iterating them.
function updateUnreadStore(
  caches: $ReadOnlyArray<ClientCache | null>,
  store: ReactStore<any, any>,
  destination: ClientCache | null,
  value: any,
  apply: null | (any => any),
): void {
  const key = ReactSharedInternals;
  const current = destination && destination.get(key);
  for (let i = 0; i < caches.length; i++) {
    const cache = caches[i];
    const group = cache && cache.get(key);
    if (!group) continue;
    for (let j = 0; j < group.length; j++) {
      const map = group[j];
      if (!map.has(store)) continue;
      if (!destination) {
        try {
          map.set(store, apply === null ? value : apply(map.get(store)));
        } catch {
          // The ordinary edit may depend on the pending transition.
        }
      } else if (group !== current) {
        if (current) {
          group.push(...current);
          for (let k = 0; k < caches.length; k++) {
            const other = caches[k];
            if (other && other.get(key) === current) other.set(key, group);
          }
        }
        destination.set(key, group);
      }
      return;
    }
  }
  if (destination) {
    const values = current ? current[0] : new WeakMap();
    if (!current) destination.set(key, [values]);
    values.set(store, store._committed);
  }
}

function updateStore<T, A>(this: ReactStore<T, A>, action: A): void {
  if (__DEV__) {
    // using a reference to `arguments` bails out of GCC optimizations which affect function arity
    const args = arguments;
    if (typeof args[1] === 'function') {
      console.error(
        "store.update() doesn't support a second callback argument. " +
          'To execute a side effect after rendering, declare it in the ' +
          'component body with useEffect().',
      );
    }
  }
  if (enableGestureTransition) {
    // Check this before changing anything, so the store is unchanged if it
    // throws.
    const transition = ReactSharedInternals.T;
    if (transition !== null && transition.gesture) {
      throw new Error(
        'Cannot update a store inside a startGestureTransition. ' +
          'Gestures can only update the useOptimistic() hook. There should be no ' +
          'side-effects associated with starting a Gesture until its Action is ' +
          'invoked. Move side-effects to the Action instead.',
      );
    }
  }
  const reducer = this._reducer;
  let apply = null;
  let value;
  if (reducer === null) {
    // Without a reducer the action type is the value type, including functions.
    value = action as any;
  } else {
    apply = (state: T): T => {
      const dispatcher = ReactSharedInternals.H;
      ReactSharedInternals.H = null;
      try {
        return reducer(state, action);
      } finally {
        ReactSharedInternals.H = dispatcher;
      }
    };
    value = apply(this._transition);
  }
  if (this._notify === null) {
    const getScope = ReactSharedInternals.C;
    if (getScope != null) {
      const {own, seeds} = getScope();
      const saveBase =
        ReactSharedInternals.T !== null ||
        ReactSharedInternals.isInQueuedAction;
      for (let i = 0; i < seeds.length; i++) {
        updateUnreadStore(
          seeds[i],
          this,
          saveBase ? own[i] : null,
          value,
          apply,
        );
      }
    }
    this._committed = this._sync = this._transition = value;
  } else {
    this._notify(this, value, apply);
  }
}

export const createStore: {
  <T>(initialValue: T, reducer?: void): ReactStore<T>,
  <T, A>(initialValue: T, reducer: (T, A) => T): ReactStore<T, A>,
  ...
} = function createStore<T, A>(
  initialValue: T,
  reducer?: (T, A) => T,
): ReactStore<T, A> {
  if (!enableStore) {
    throw new Error('Not implemented.');
  }

  const store: ReactStore<T, A> = {
    $$typeof: REACT_STORE_TYPE,
    _reducer: reducer === undefined ? null : reducer,
    _committed: initialValue,
    // Ordinary writes since the last commit.
    _sync: initialValue,
    // The value with every update applied in the order it was dispatched.
    _transition: initialValue,
    // The value the store was created with. This is what the server renders,
    // so it's also what the client hydrates with.
    _initial: initialValue,
    _owner: null,
    _notify: null,
    _readers: null,
    update: null as any,
  };
  store.update = updateStore.bind(store);

  return store;
};
