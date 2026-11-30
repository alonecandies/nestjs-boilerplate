import { AsyncLocalStorage } from 'node:async_hooks';
import type { Metadata } from '@grpc/grpc-js';
import { type CallHandler, type ExecutionContext, Logger } from '@nestjs/common';
import {
  CLS_PRINCIPAL,
  createPrincipal,
  generateId,
  markTokenVerified,
  type Principal,
  runWithPrincipal,
} from '@platform/common';
import { CLS_ID, ClsService, ClsServiceManager } from 'nestjs-cls';
import { defer, lastValueFrom, of } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';
import { createTestPrincipalSigner } from '../testing/test-principal-signer.js';
import { GRPC_METADATA_KEYS } from './grpc.constants.js';
import {
  callerContextFromCls,
  PRINCIPAL_ASSERTION_REUSE_WINDOW_MS,
} from './grpc-caller-context.js';
import { GrpcContextInterceptor } from './grpc-context.interceptor.js';
import {
  createOutgoingMetadata,
  type RpcCallerContext,
  readIncomingMetadata,
} from './grpc-metadata.js';
import type * as PrincipalAssertion from './grpc-principal-assertion.js';
import {
  checkPrincipalAssertion,
  configurePrincipalAssertions,
  signPrincipalAssertion,
} from './grpc-principal-assertion.js';

// The real signer behind a spy, so a test can count the signatures a call makes.
vi.mock('./grpc-principal-assertion.js', async (importOriginal) => {
  const actual = await importOriginal<typeof PrincipalAssertion>();
  return { ...actual, signPrincipalAssertion: vi.fn(actual.signPrincipalAssertion) };
});

const userId = generateId();
const tenantId = generateId();
const signer = createTestPrincipalSigner('edge-cc');
const CALLER_KEYS = [
  GRPC_METADATA_KEYS.USER_ID,
  GRPC_METADATA_KEYS.TENANT_ID,
  GRPC_METADATA_KEYS.USER_ROLES,
  GRPC_METADATA_KEYS.STAFF,
  GRPC_METADATA_KEYS.PRINCIPAL_ASSERTION,
] as const;

/** What a call carries for each caller key (empty arrays for an anonymous call). */
const callerKeysOf = (metadata: Metadata): Record<string, unknown[]> =>
  Object.fromEntries(CALLER_KEYS.map((key) => [key, metadata.get(key)]));
const anonymous = Object.fromEntries(CALLER_KEYS.map((key) => [key, []]));

/** Each test starts an hour after the last one, so no warning window carries over. */
let clock = Date.UTC(2100, 0, 1);

describe('callerContextFromCls: a caller leaves only for a principal the process can vouch for', () => {
  const cls = new ClsService(new AsyncLocalStorage());
  const marked = (): Principal =>
    markTokenVerified(createPrincipal({ userId, tenantId, roles: ['admin'] }));
  const sent = (overrides?: RpcCallerContext): Metadata =>
    createOutgoingMetadata(callerContextFromCls(cls, overrides));
  let warn: MockInstance<Logger['warn']>;

  beforeEach(() => {
    clock += 3_600_000;
    vi.useFakeTimers({ toFake: ['Date'], now: clock });
    warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    configurePrincipalAssertions(undefined);
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('an unmarked principal outside a gRPC call sends no caller, and one warning says so', () => {
    configurePrincipalAssertions({
      mode: 'off',
      signingKey: signer.signingKey,
      publicKeys: signer.publicKeys,
    });
    cls.run(() => {
      cls.set(CLS_ID, 'req-1');
      // An event's actor (KafkaContextInterceptor) or a principal set with runWithPrincipal.
      cls.set(CLS_PRINCIPAL, createPrincipal({ userId, tenantId, roles: ['admin'] }));
      const metadata = sent();
      expect(callerKeysOf(metadata)).toEqual(anonymous);
      expect(metadata.get(GRPC_METADATA_KEYS.REQUEST_ID)).toEqual(['req-1']);
      sent();
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).not.toContain(userId);
  });

  it('a lost mark under an override for the same user warns once, about the principal', () => {
    cls.run(() => {
      // The inbox owner's own id as the override, on an edge principal that lost its mark.
      cls.set(CLS_PRINCIPAL, createPrincipal({ userId, tenantId }));
      expect(callerKeysOf(sent({ userId }))).toEqual(anonymous);
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toMatch(/CLS principal/);
  });

  it('the warning is throttled to one line a minute and counts the calls it held back', () => {
    cls.run(() => {
      cls.set(CLS_PRINCIPAL, createPrincipal({ userId, tenantId }));
      sent();
      sent();
      sent();
      vi.setSystemTime(clock + 61_000);
      sent();
    });
    expect(warn).toHaveBeenCalledTimes(2);
    expect(String(warn.mock.calls[1]?.[0])).toMatch(/2 more/);
  });

  it('an anonymous call or a vouched principal warns about nothing', () => {
    configurePrincipalAssertions({
      mode: 'off',
      signingKey: signer.signingKey,
      publicKeys: signer.publicKeys,
    });
    cls.run(() => {
      expect(callerKeysOf(sent())).toEqual(anonymous);
      expect(callerKeysOf(sent({}))).toEqual(anonymous);
      cls.set(CLS_PRINCIPAL, marked());
      expect(sent().get(GRPC_METADATA_KEYS.USER_ID)).toEqual([userId]);
      expect(sent({ userId }).get(GRPC_METADATA_KEYS.USER_ID)).toEqual([userId]);
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ['tenant', { tenantId: generateId() }],
    ['roles', { roles: ['owner'] }],
    ['staff flag', { staff: true }],
    ['assertion', { principalAssertion: 'a.b.c' }],
  ])('an override of the %s changes nothing that is sent', (_label, widened) => {
    configurePrincipalAssertions({
      mode: 'off',
      signingKey: signer.signingKey,
      publicKeys: signer.publicKeys,
    });
    cls.run(() => {
      cls.set(CLS_PRINCIPAL, marked());
      const plain = callerKeysOf(sent());
      const metadata = sent({ userId, ...widened });
      const { [GRPC_METADATA_KEYS.PRINCIPAL_ASSERTION]: assertion, ...headers } =
        callerKeysOf(metadata);
      const { [GRPC_METADATA_KEYS.PRINCIPAL_ASSERTION]: _plainAssertion, ...plainHeaders } = plain;
      expect(headers).toEqual(plainHeaders);
      expect(headers[GRPC_METADATA_KEYS.USER_ID]).toEqual([userId]);
      expect(headers[GRPC_METADATA_KEYS.TENANT_ID]).toEqual([tenantId]);
      expect(headers[GRPC_METADATA_KEYS.USER_ROLES]).toEqual(['admin']);
      expect(assertion).toHaveLength(1);
      expect(checkPrincipalAssertion(readIncomingMetadata(metadata), signer.publicKeys)).toBe(
        'valid',
      );
    });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('an override naming another user makes the call anonymous', () => {
    configurePrincipalAssertions({
      mode: 'off',
      signingKey: signer.signingKey,
      publicKeys: signer.publicKeys,
    });
    cls.run(() => {
      cls.set(CLS_PRINCIPAL, marked());
      expect(callerKeysOf(sent({ userId: generateId() }))).toEqual(anonymous);
    });
    // Nothing vouches for an override outside a CLS context either.
    expect(
      callerKeysOf(createOutgoingMetadata(callerContextFromCls(undefined, { userId }))),
    ).toEqual(anonymous);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('request and correlation id overrides still apply', () => {
    cls.run(() => {
      cls.set(CLS_ID, 'req-2');
      expect(callerContextFromCls(cls, { requestId: 'req-3', correlationId: 'corr-3' })).toEqual({
        requestId: 'req-3',
        correlationId: 'corr-3',
      });
    });
  });
});

describe('callerContextFromCls: inside a served gRPC call, only the principal received on it', () => {
  const store = ClsServiceManager.getClsService(); // the store runWithPrincipal uses
  const interceptor = new GrpcContextInterceptor(store);
  const received = { userId, tenantId, roles: ['admin'], staff: false };
  let warn: MockInstance<Logger['warn']>;

  /** Serves one call carrying `metadata` through the real interceptor; resolves to `handler()`. */
  const serve = <T>(metadata: Metadata, handler: () => T): Promise<T> => {
    const context = {
      getType: () => 'rpc',
      getClass: () => ({ name: 'UsersController' }),
      getHandler: () => ({ name: 'getUser' }),
      switchToRpc: () => ({ getContext: () => metadata, getData: () => ({}) }),
    } as unknown as ExecutionContext;
    const next: CallHandler = { handle: () => defer(() => of(handler())) };
    return lastValueFrom(interceptor.intercept(context, next)) as Promise<T>;
  };
  /** The caller keys this process would send on its own outgoing call, here and now. */
  const sentHere = (): Record<string, unknown[]> =>
    callerKeysOf(createOutgoingMetadata(callerContextFromCls(store)));

  beforeEach(() => {
    clock += 3_600_000;
    vi.useFakeTimers({ toFake: ['Date'], now: clock });
    warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    configurePrincipalAssertions({
      mode: 'off',
      signingKey: signer.signingKey,
      publicKeys: signer.publicKeys,
    });
  });
  afterEach(() => {
    configurePrincipalAssertions(undefined);
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('forwards the principal the call carried, with the bytes it came with', async () => {
    const metadata = signer.metadata(received);
    const [assertion] = metadata.get(GRPC_METADATA_KEYS.PRINCIPAL_ASSERTION);
    await expect(serve(metadata, sentHere)).resolves.toEqual({
      ...anonymous,
      [GRPC_METADATA_KEYS.USER_ID]: [userId],
      [GRPC_METADATA_KEYS.TENANT_ID]: [tenantId],
      [GRPC_METADATA_KEYS.USER_ROLES]: ['admin'],
      [GRPC_METADATA_KEYS.PRINCIPAL_ASSERTION]: [assertion],
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ['another user', { userId: generateId(), tenantId, roles: ['admin'] }],
    ['the same user and another tenant', { userId, tenantId: generateId(), roles: ['admin'] }],
    ['the same user and other roles', { userId, tenantId, roles: ['owner'] }],
    ['the same user and the staff flag', { userId, tenantId, roles: ['admin'], staff: true }],
    ['the same user and the same claims (an equal copy)', { userId, tenantId, roles: ['admin'] }],
  ])('runWithPrincipal with %s sends no caller and no assertion', async (_label, claims) => {
    const sent = await serve(signer.metadata(received), () =>
      runWithPrincipal(createPrincipal(claims), sentHere),
    );
    expect(sent).toEqual(anonymous);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toMatch(/CLS principal/);
  });

  it('a principal received on another call is not vouched for on this one', async () => {
    const earlier = await serve(signer.metadata(received), () =>
      store.get<Principal>(CLS_PRINCIPAL),
    );
    const sent = await serve(signer.metadata(received), () => runWithPrincipal(earlier, sentHere));
    expect(sent).toEqual(anonymous);
  });

  it("a token-verified principal of the caller's user is not vouched for inside a served call", async () => {
    const verified = markTokenVerified(createPrincipal(received));
    const sent = await serve(signer.metadata(received), () => runWithPrincipal(verified, sentHere));
    expect(sent).toEqual(anonymous);
  });
});

describe('callerContextFromCls: one signature per principal, not per call', () => {
  const cls = new ClsService(new AsyncLocalStorage());
  const marked = (): Principal =>
    markTokenVerified(createPrincipal({ userId, tenantId, roles: ['admin'] }));
  const sign = vi.mocked(signPrincipalAssertion);
  /** The assertion an outgoing call for `principal` carries. */
  const assertionFor = (principal: Principal): unknown[] =>
    cls.run(() => {
      cls.set(CLS_PRINCIPAL, principal);
      return createOutgoingMetadata(callerContextFromCls(cls)).get(
        GRPC_METADATA_KEYS.PRINCIPAL_ASSERTION,
      );
    });

  beforeEach(() => {
    clock += 3_600_000;
    vi.useFakeTimers({ toFake: ['Date'], now: clock });
    configurePrincipalAssertions({
      mode: 'off',
      signingKey: signer.signingKey,
      publicKeys: signer.publicKeys,
    });
    sign.mockClear();
  });
  afterEach(() => {
    configurePrincipalAssertions(undefined);
    vi.useRealTimers();
  });

  it('two calls for one principal within 5 s carry the same bytes and sign once', () => {
    const principal = marked();
    const first = assertionFor(principal);
    vi.setSystemTime(clock + 5_000);
    const second = assertionFor(principal);
    expect(first).toHaveLength(1);
    expect(second).toEqual(first);
    expect(sign).toHaveBeenCalledTimes(1);
    expect(PRINCIPAL_ASSERTION_REUSE_WINDOW_MS).toBe(5_000);
  });

  it('a call 6 s later carries a new assertion, which verifies', () => {
    const principal = marked();
    const first = assertionFor(principal);
    vi.setSystemTime(clock + 5_000);
    expect(assertionFor(principal)).toEqual(first);
    vi.setSystemTime(clock + 6_000);
    const later = assertionFor(principal);
    expect(later).toHaveLength(1);
    expect(later).not.toEqual(first);
    expect(sign).toHaveBeenCalledTimes(2);
    expect(
      checkPrincipalAssertion(
        { userId, tenantId, roles: ['admin'], staff: false, principalAssertion: String(later[0]) },
        signer.publicKeys,
      ),
    ).toBe('valid');
    // The new one is reused in turn.
    vi.setSystemTime(clock + 11_000);
    expect(assertionFor(principal)).toEqual(later);
    expect(sign).toHaveBeenCalledTimes(2);
  });

  it('the reuse age is measured from the iat floored to the second, not from the sign instant', () => {
    const principal = marked();
    // Signed 999 ms into a second: its iat names the second's start, so that is where the age begins.
    vi.setSystemTime(clock + 999);
    const first = assertionFor(principal);
    expect(sign).toHaveBeenCalledTimes(1);
    // 5 s after the iat (4001 ms after signing): the last instant the window still reuses it.
    vi.setSystemTime(clock + 5_000);
    expect(assertionFor(principal)).toEqual(first);
    expect(sign).toHaveBeenCalledTimes(1);
    // 5001 ms after the iat but only 4002 ms after signing: an age from the sign instant would reuse.
    vi.setSystemTime(clock + 5_001);
    const later = assertionFor(principal);
    expect(sign).toHaveBeenCalledTimes(2);
    expect(later).not.toEqual(first);
    // The new one begins at its own floored second: reused until 5 s after that iat.
    vi.setSystemTime(clock + 10_000);
    expect(assertionFor(principal)).toEqual(later);
    expect(sign).toHaveBeenCalledTimes(2);
  });

  it('a clock that steps back signs again instead of reusing an assertion from the future', () => {
    const principal = marked();
    vi.setSystemTime(clock + 3_000);
    const ahead = assertionFor(principal);
    vi.setSystemTime(clock);
    const [token] = assertionFor(principal);
    expect(sign).toHaveBeenCalledTimes(2);
    expect([token]).not.toEqual(ahead);
    expect(
      checkPrincipalAssertion(
        { userId, tenantId, roles: ['admin'], staff: false, principalAssertion: String(token) },
        signer.publicKeys,
      ),
    ).toBe('valid');
  });

  it('an equal but distinct principal object gets its own assertion', () => {
    const one = marked();
    const first = assertionFor(one);
    const other = assertionFor(marked());
    expect(other).toHaveLength(1);
    expect(other).not.toEqual(first);
    // Each object keeps its own: the first is still served for the first principal.
    expect(assertionFor(one)).toEqual(first);
    expect(sign).toHaveBeenCalledTimes(2);
  });

  it('an assertion is reused only with the signing key that made it', () => {
    const principal = marked();
    const first = assertionFor(principal);
    expect(assertionFor(principal)).toEqual(first);
    const rotated = createTestPrincipalSigner('edge-cc-2');
    configurePrincipalAssertions({
      mode: 'off',
      signingKey: rotated.signingKey,
      publicKeys: rotated.publicKeys,
    });
    const [token] = assertionFor(principal);
    expect(sign).toHaveBeenCalledTimes(2);
    expect(
      checkPrincipalAssertion(
        { userId, tenantId, roles: ['admin'], staff: false, principalAssertion: String(token) },
        rotated.publicKeys,
      ),
    ).toBe('valid');
  });
});
