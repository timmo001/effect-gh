import { NodeServices } from "@effect/platform-node";
import {
  Deferred,
  Effect,
  Layer,
  Predicate,
  Redacted,
  Sink,
  Stream,
} from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { layer, type Gh } from "../src/cli/gh.js";
import { GitHub, layerHttpClient, type LayerOptions } from "../src/http.js";

/** A request as the stub client saw it. */
export interface RecordedRequest {
  readonly method: string;
  readonly host: string;
  /** The path and query without the leading slash, such as `repos/owner/repo/issues?per_page=100`. */
  readonly path: string;
  /** Header names are lower-cased. */
  readonly headers: Readonly<Record<string, string>>;
  /**
   * The parsed JSON body, the raw text for other bodies, or undefined when
   * there is none. Typed loosely so tests can read `body.variables`.
   */
  // oxlint-disable-next-line typescript/no-explicit-any
  readonly body: any;
  /** The raw bytes of a binary body, such as an upload. */
  readonly bytes: Uint8Array | undefined;
}

/** One scripted response. A string `body` is sent as is and anything else as JSON. */
export interface ScriptedResponse {
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: unknown;
}

type Script =
  ScriptedResponse | ((request: RecordedRequest) => ScriptedResponse);

const recordRequest = (
  request: Parameters<Parameters<typeof HttpClient.make>[0]>[0],
  url: URL,
): RecordedRequest => {
  const body = request.body;
  const raw = Predicate.isTagged(body, "Uint8Array") ? body : undefined;

  const text =
    raw === undefined ? undefined : new TextDecoder().decode(raw.body);

  const json = raw !== undefined && /json/.test(raw.contentType);

  return {
    method: request.method,
    host: url.host,
    path: `${url.pathname.replace(/^\//, "")}${url.search}`,
    headers: Object.fromEntries(
      Object.entries(request.headers).map(([name, value]) => [
        name.toLowerCase(),
        String(value),
      ]),
    ),
    body: json && text !== undefined ? JSON.parse(text) : text,
    bytes: raw?.body,
  };
};

/**
 * A GitHub layer whose HTTP client answers each request with the next
 * scripted response, recording what it was asked. Past the end of the script
 * it answers `{}` with 200.
 */
export const scriptedHttp = (
  script: ReadonlyArray<Script>,
  settings: Partial<Omit<LayerOptions, "token">> = {},
) => {
  const requests: Array<RecordedRequest> = [];

  const client = HttpClient.make((request, url) =>
    Effect.sync(() => {
      const recorded = recordRequest(request, url);
      const index = requests.push(recorded) - 1;
      const entry = script[index];
      const response = Predicate.isFunction(entry) ? entry(recorded) : entry;
      const body = response?.body;

      return HttpClientResponse.fromWeb(
        request,
        new Response(
          body === undefined
            ? "{}"
            : Predicate.isString(body)
              ? body
              : JSON.stringify(body),
          {
            status: response?.status ?? 200,
            headers: { ...response?.headers },
          },
        ),
      );
    }),
  );

  const layerOf = layerHttpClient({
    token: Redacted.make("test-token"),
    ...settings,
  }).pipe(
    Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
    Layer.provide(NodeServices.layer),
  );

  return {
    requests,
    /** Run an operation against the script. */
    run: <A, E>(effect: Effect.Effect<A, E, GitHub>) =>
      Effect.runPromise(effect.pipe(Effect.provide(layerOf))),
    /** Run an operation expected to fail and return its error. */
    fail: <A, E>(effect: Effect.Effect<A, E, GitHub>) =>
      Effect.runPromise(effect.pipe(Effect.provide(layerOf), Effect.flip)),
    layer: layerOf,
  };
};

export const fakeSpawner = Effect.fn("test.fakeSpawner")(function* (
  overrides: Partial<ChildProcessSpawner.ChildProcessHandle> = {},
) {
  const spawned = yield* Deferred.make<void>();
  const commands: Array<ChildProcess.Command> = [];
  let releases = 0;

  const {
    exitCode = Effect.succeed(ChildProcessSpawner.ExitCode(0)),
    exitStatus = Effect.map(exitCode, (code) => ({
      _tag: "Exited" as const,
      code,
    })),
    ...rest
  } = overrides;

  const handle = ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode,
    exitStatus,
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    stdin: Sink.drain,
    stdout: Stream.empty,
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
    ...rest,
  });

  const spawn = Effect.fn("test.spawn")(function* (
    command: ChildProcess.Command,
  ) {
    return yield* Effect.acquireRelease(
      Effect.sync(() => {
        commands.push(command);

        return handle;
      }).pipe(Effect.tap(() => Deferred.succeed(spawned, undefined))),
      () =>
        Effect.sync(() => {
          releases++;
        }),
    );
  });

  return {
    commands,
    spawned,
    releases: () => releases,
    layer: Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make(spawn),
    ),
  };
});

export const textStream = (text: string) =>
  Stream.succeed(new TextEncoder().encode(text));

/** A spawner that answers each command with the next stdout, capturing argv and stdin. */
export const scriptedSpawner = (
  outputs: ReadonlyArray<{
    readonly stdout: string;
    readonly exitCode?: number;
  }>,
) => {
  const commands: Array<ChildProcess.Command> = [];
  const stdins: Array<string> = [];

  const spawn = (command: ChildProcess.Command) =>
    Effect.sync(() => {
      const index = commands.push(command) - 1;
      const output = outputs[index] ?? { stdout: "" };
      stdins[index] = "";

      const exitCode = Effect.succeed(
        ChildProcessSpawner.ExitCode(output.exitCode ?? 0),
      );

      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(index + 1),
        exitCode,
        exitStatus: Effect.map(exitCode, (code) => ({
          _tag: "Exited" as const,
          code,
        })),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        stdin: Sink.forEach((chunk: Uint8Array) =>
          Effect.sync(() => {
            stdins[index] += new TextDecoder().decode(chunk);
          }),
        ),
        stdout: textStream(output.stdout),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      });
    });

  const provide = <A, E>(effect: Effect.Effect<A, E, Gh>) =>
    effect.pipe(
      Effect.provide(
        layer().pipe(
          Layer.provide(
            Layer.succeed(
              ChildProcessSpawner.ChildProcessSpawner,
              ChildProcessSpawner.make(spawn),
            ),
          ),
        ),
      ),
    );

  return {
    commands,
    stdins,
    args: () =>
      commands.map((command) =>
        Predicate.isTagged(command, "StandardCommand") ? command.args : [],
      ),
    /** Run an operation against these outputs. */
    run: <A, E>(effect: Effect.Effect<A, E, Gh>) =>
      Effect.runPromise(provide(effect)),
    /** Run an operation expected to fail and return its error. */
    fail: <A, E>(effect: Effect.Effect<A, E, Gh>) =>
      Effect.runPromise(provide(effect).pipe(Effect.flip)),
  };
};
