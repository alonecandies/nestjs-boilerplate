import { isPrincipal, type Principal } from '@platform/common';
import type { IncomingRpcContext } from './grpc-metadata.js';

/**
 * Transport-private (not exported from the package): the principal `GrpcContextInterceptor`
 * adopted for each served gRPC call, keyed by the principal object and holding that call's
 * `IncomingRpcContext` (the object stored under `RPC_CLS_KEYS.CALLER`). `callerContextFromCls`
 * vouches inside a served call only for the principal received on that very call: an equal copy,
 * a principal of the same user with other claims, or one received on another call is unmarked
 * for it. Like `markTokenVerified`, the mark is on the object, and it dies with it.
 */
const receivedOn = new WeakMap<Principal, IncomingRpcContext>();

/**
 * Marks `principal` as the one received on the served call whose metadata is `caller`, and
 * returns it. Only a frozen principal (`createPrincipal`) can be marked, as for
 * `markTokenVerified`.
 * @throws TypeError for an object that is not a frozen principal
 */
export function markReceivedPrincipal(principal: Principal, caller: IncomingRpcContext): Principal {
  if (!isPrincipal(principal) || !Object.isFrozen(principal) || !Object.isFrozen(principal.roles)) {
    throw new TypeError('Only a frozen principal (createPrincipal) can be marked as received');
  }
  receivedOn.set(principal, caller);
  return principal;
}

/** True only for the principal `markReceivedPrincipal` marked for the call whose metadata is `caller`. */
export function isReceivedOn(principal: Principal, caller: IncomingRpcContext): boolean {
  return receivedOn.get(principal) === caller;
}
