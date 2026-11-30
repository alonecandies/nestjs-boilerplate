import { KafkaRetriableException } from '@nestjs/microservices';

/** The first frame line of a V8 stack (`    at ...`). */
const FIRST_FRAME = /^\s+at /m;

/**
 * The error a consumer hands back to kafkajs when it wants the message redelivered: a
 * `KafkaRetriableException` with the same message and the original as `cause`. kafkajs 2.2.4's
 * consumer retrier gives up at once on an error named `TypeError`, `RangeError`, `ReferenceError`
 * or `SyntaxError`, or one with `retriable: false`, and the consumer then disconnects for good
 * unless the error at the root of its `cause` chain is marked `retriable: true`. It retries this
 * one, re-running the uncommitted message, and once its retries run out it restarts the consumer
 * (`KafkaJSNumberOfRetriesExceeded`), which redelivers the message again. A
 * `KafkaRetriableException` is returned as is. Internal: not exported from the package.
 *
 * kafkajs logs only the rethrown error's `stack` ("Error when calling eachMessage"), so the
 * wrapper's stack is its own header line followed by the original's frames: the log shows where
 * the handler threw, not where it was wrapped. A thrown value without frames keeps the wrapper's.
 */
export function toKafkaRedelivery(error: unknown): KafkaRetriableException {
  if (error instanceof KafkaRetriableException) return error;
  // RpcException takes no options: the original rides along as `cause` for the logs.
  const redelivery = Object.assign(
    new KafkaRetriableException(error instanceof Error ? error.message : String(error)),
    { cause: error },
  );
  const original = error instanceof Error && typeof error.stack === 'string' ? error.stack : '';
  const own = redelivery.stack ?? '';
  const frames = original.search(FIRST_FRAME);
  const ownFrames = own.search(FIRST_FRAME);
  if (frames >= 0 && ownFrames >= 0) {
    redelivery.stack = own.slice(0, ownFrames) + original.slice(frames);
  }
  return redelivery;
}
