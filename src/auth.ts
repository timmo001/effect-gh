import {
  Config,
  Effect,
  type FileSystem,
  Layer,
  Option,
  Redacted,
} from "effect";
import type { ChildProcessSpawner } from "effect/process";
import { Gh, layer as ghLayer, type GhOptions } from "./cli/gh.js";
import type { GhError } from "./cli/errors.js";
import { GitHub, layer as githubLayer, type LayerOptions } from "./http.js";

export type Settings = Omit<LayerOptions, "token">;

/** The REST API root for a host: `https://api.github.com`, or Enterprise Server's `/api/v3`. */
export const baseUrl = (hostname: string | undefined) =>
  hostname === undefined || hostname === "github.com"
    ? undefined
    : `https://${hostname}/api/v3`;

/** Where the token comes from. A token is always a `Redacted` so it can't reach logs or errors. */
export const Token = {
  /** `GH_TOKEN`, then `GITHUB_TOKEN`, from the environment. */
  fromEnv: Config.Redacted("GH_TOKEN").pipe(
    Config.orElse(() => Config.Redacted("GITHUB_TOKEN")),
  ),

  /**
   * The token of the account gh is signed in to, from `gh auth token`, read
   * once. Needs the gh CLI. gh may refresh an expiring token first, which
   * rotates the stored credential, so avoid a short timeout: interrupting a
   * refresh can lose the login.
   */
  fromGhCli: Effect.fn("Token.fromGhCli")(function* (
    input: { readonly hostname?: string } = {},
    options?: GhOptions,
  ): Effect.fn.Return<Redacted.Redacted, GhError, Gh> {
    const gh = yield* Gh;

    const output = yield* gh.execute(
      [
        "auth",
        "token",
        ...(input.hostname === undefined ? [] : ["--hostname", input.hostname]),
      ],
      options,
    );

    return Redacted.make(output.stdout.trim());
  }),
};

/**
 * Classic OAuth scopes of the layer's token, read from the `x-oauth-scopes`
 * header. None for fine-grained and installation tokens, which do not report
 * classic scopes.
 */
export const scopes = Effect.fn("Auth.scopes")(function* () {
  const github = yield* GitHub;
  const response = yield* github.send({ method: "HEAD", endpoint: "user" });

  return Option.fromNullishOr(response.headers["x-oauth-scopes"]).pipe(
    Option.map((value) =>
      value
        .split(",")
        .map((scope) => scope.trim())
        .filter((scope) => scope !== ""),
    ),
  );
});

/** GitHub with the token from `GH_TOKEN` or `GITHUB_TOKEN`. */
export const layerFromEnv = (
  settings: Settings = {},
): Layer.Layer<GitHub, Config.ConfigError, FileSystem.FileSystem> =>
  Layer.unwrap(
    Token.fromEnv.pipe(
      Effect.map((token) => githubLayer({ ...settings, token })),
    ),
  );

/**
 * GitHub with the token of the account gh is signed in to. gh runs once, when
 * the layer builds; requests then go straight to the API.
 */
export const layerFromGhCli = (
  input: { readonly hostname?: string } & Settings = {},
  options?: GhOptions,
): Layer.Layer<
  GitHub,
  GhError,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem
> => {
  const { hostname, ...settings } = input;
  const url = baseUrl(hostname);

  return Layer.unwrap(
    Token.fromGhCli(hostname === undefined ? {} : { hostname }, options).pipe(
      Effect.map((token) =>
        githubLayer({
          ...(url !== undefined && { baseUrl: url }),
          ...settings,
          token,
        }),
      ),
      Effect.provide(ghLayer()),
    ),
  );
};
