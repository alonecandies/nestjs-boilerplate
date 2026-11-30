import { createRequire } from 'node:module';
import { KafkaRetriableException } from '@nestjs/microservices';
import { describe, expect, it } from 'vitest';
import { toKafkaRedelivery } from './kafka-redelivery.js';

/**
 * kafkajs' own consumer retrier (2.2.4, `retries: 0`), the one around `eachMessage`: the name of
 * the error it gives up with. `KafkaJSNumberOfRetriesExceeded` restarts the consumer, which
 * redelivers the message; `KafkaJSNonRetriableError` stops it for good unless the error at the
 * root of its `cause` chain is marked `retriable: true`.
 */
async function kafkajsGivesUpWith(error: unknown): Promise<string> {
  const createRetry = createRequire(import.meta.url)('kafkajs/src/retry/index.js') as (options: {
    retries: number;
  }) => (fn: () => Promise<never>) => Promise<unknown>;
  const outcome = await createRetry({ retries: 0 })(() => Promise.reject(error as Error)).then(
    () => undefined,
    (crash: unknown) => crash,
  );
  return (outcome as Error).name;
}

/** A handler deep in a consumer: its frame is what an operator needs in the kafkajs log line. */
function chargeHandlerThatThrows(): never {
  throw new TypeError("Cannot read properties of undefined (reading 'id')");
}

function thrownBy(handler: () => never): Error {
  try {
    handler();
  } catch (error) {
    return error as Error;
  }
  throw new Error('the handler did not throw');
}

/** The frame lines of a V8 stack: everything from the first `    at ` line on. */
function framesOf(stack: string): string {
  return stack.slice(stack.search(/^\s+at /m));
}

describe('toKafkaRedelivery', () => {
  it('keeps the handler frames under its own header line, so the kafkajs log shows them', () => {
    const original = thrownBy(chargeHandlerThatThrows);

    const redelivery = toKafkaRedelivery(original);

    expect(redelivery.stack).toBe(`Error: ${original.message}\n${framesOf(original.stack ?? '')}`);
    expect(redelivery.stack).toContain('kafka-redelivery.spec.ts:');
    expect(redelivery.stack).not.toContain('kafka-redelivery.ts:');
  });

  it('stays an error the kafkajs retrier retries, and carries the original as cause', async () => {
    const original = thrownBy(chargeHandlerThatThrows);

    const redelivery = toKafkaRedelivery(original);

    expect(redelivery).toBeInstanceOf(KafkaRetriableException);
    expect(redelivery.message).toBe(original.message);
    expect((redelivery as Error).cause).toBe(original);
    expect(await kafkajsGivesUpWith(original)).toBe('KafkaJSNonRetriableError');
    expect(await kafkajsGivesUpWith(redelivery)).toBe('KafkaJSNumberOfRetriesExceeded');
  });

  it('keeps its own stack when the thrown value has no frames to carry', () => {
    const frameless = Object.assign(new Error('no frames'), { stack: 'Error: no frames' });

    for (const thrown of ['a string', frameless]) {
      const redelivery = toKafkaRedelivery(thrown);

      expect(redelivery.stack).toMatch(/^Error: (a string|no frames)\n\s+at /);
      expect(redelivery.stack).toContain('kafka-redelivery');
    }
  });

  it('returns a KafkaRetriableException as is', () => {
    const retriable = new KafkaRetriableException('already retriable');
    const stack = retriable.stack;

    expect(toKafkaRedelivery(retriable)).toBe(retriable);
    expect(retriable.stack).toBe(stack);
  });
});
