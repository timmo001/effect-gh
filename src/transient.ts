import {
  Clock,
  Duration,
  Effect,
  Match,
  Option,
  Predicate,
  Schedule,
} from "effect";
import type { GitHubError } from "./errors.js";

const transientStatuses: ReadonlySet<number> = new Set([
  408, 429, 500, 502, 503, 504,
]);

/** HTTP status of a failed response. */
export const httpStatus = (error: GitHubError): Option.Option<number> =>
  Predicate.isTagged(error, "GitHubHttpError")
    ? Option.some(error.status)
    : Option.none();

/**
 * Whether a response failed because of a primary or secondary GitHub rate
 * limit: a 429, or a 403 that carries `retry-after`, an exhausted
 * `x-ratelimit-remaining` or a message about the rate limit.
 */
export const isRateLimited = (error: GitHubError): boolean =>
  Predicate.isTagged(error, "GitHubHttpError") &&
  (error.status === 429 ||
    (error.status === 403 &&
      (error.retryAfter !== null ||
        error.rateLimit?.remaining === 0 ||
        /rate limit/i.test(error.message))));

/**
 * Milliseconds to wait before a rate-limited request can succeed, from
 * `retry-after` or `x-ratelimit-reset`. None when the response says neither.
 */
export const rateLimitWait = (
  error: GitHubError,
  now: number,
): Option.Option<number> => {
  if (!Predicate.isTagged(error, "GitHubHttpError") || !isRateLimited(error))
    return Option.none();

  if (error.retryAfter !== null) return Option.some(error.retryAfter * 1000);

  if (error.rateLimit !== null && error.rateLimit.remaining === 0)
    return Option.some(Math.max(0, error.rateLimit.reset * 1000 - now));

  return Option.none();
};

/**
 * Whether a failure is worth retrying: timeouts, rate limits, HTTP 408, 429 and
 * 5xx gateway statuses, and network failures.
 */
export const isTransient = (error: GitHubError): boolean =>
  Match.value(error).pipe(
    Match.tag("GitHubTimeoutError", "GitHubNetworkError", () => true),
    Match.tag(
      "GitHubHttpError",
      (http) => isRateLimited(http) || transientStatuses.has(http.status),
    ),
    Match.orElse(() => false),
  );

/** Jittered exponential backoff from 250 milliseconds, capped at 10 seconds. */
export const defaultRetrySchedule = Schedule.min([
  Schedule.exponential("250 millis"),
  Schedule.spaced("10 seconds"),
]).pipe(Schedule.jittered);

/** Options for {@link retryTransient}. */
export interface RetryTransientOptions<B = unknown, ES = never, R = never> {
  /** Delay policy between attempts. Defaults to {@link defaultRetrySchedule}. */
  readonly schedule?: Schedule.Schedule<B, GitHubError, ES, R>;
  /** Retries after the first attempt. Defaults to 3. */
  readonly times?: number;
  /**
   * Longest wait for a rate limit to reset before giving up with the failure.
   * Defaults to 60 seconds. When the response says when the limit resets, the
   * retry waits until then instead of using the schedule's delay.
   */
  readonly maxWait?: Duration.Input;
}

/**
 * Retries failures matched by {@link isTransient}. A rate-limited response
 * waits until `retry-after` or `x-ratelimit-reset`, unless that is further off
 * than `maxWait`. Apply only to idempotent reads: a mutation can take effect
 * even when the request reports a failure.
 */
export const retryTransient =
  <B = unknown, ES = never, R1 = never>(
    options: RetryTransientOptions<B, ES, R1> = {},
  ) =>
  <A, E extends GitHubError, R>(
    self: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | ES, R | R1> => {
    const maxWait = Duration.toMillis(options.maxWait ?? "60 seconds");

    const base: Schedule.Schedule<unknown, GitHubError, ES, R1> =
      options.schedule ?? defaultRetrySchedule;

    const schedule = base.pipe(
      Schedule.modifyDelay(({ duration, input }) =>
        Clock.currentTimeMillis.pipe(
          Effect.map((now) =>
            Option.match(rateLimitWait(input, now), {
              onNone: () => duration,
              onSome: (wait) => Duration.millis(wait + 1000),
            }),
          ),
        ),
      ),
    );

    return Effect.retry(self, {
      while: (error: E) =>
        !isTransient(error)
          ? false
          : Clock.currentTimeMillis.pipe(
              Effect.map((now) =>
                Option.match(rateLimitWait(error, now), {
                  onNone: () => true,
                  onSome: (wait) => wait <= maxWait,
                }),
              ),
            ),
      schedule,
      times: options.times ?? 3,
    });
  };
