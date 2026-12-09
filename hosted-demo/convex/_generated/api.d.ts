/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as chain from "../chain.js";
import type * as delivery from "../delivery.js";
import type * as http from "../http.js";
import type * as monitor from "../monitor.js";
import type * as payload from "../payload.js";
import type * as runtimeNode from "../runtimeNode.js";
import type * as runtimeState from "../runtimeState.js";
import type * as sessions from "../sessions.js";
import type * as supplierNode from "../supplierNode.js";
import type * as supplierState from "../supplierState.js";
import type * as walletChain from "../walletChain.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  chain: typeof chain;
  delivery: typeof delivery;
  http: typeof http;
  monitor: typeof monitor;
  payload: typeof payload;
  runtimeNode: typeof runtimeNode;
  runtimeState: typeof runtimeState;
  sessions: typeof sessions;
  supplierNode: typeof supplierNode;
  supplierState: typeof supplierState;
  walletChain: typeof walletChain;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {};
