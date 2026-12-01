/**
 * Posting as a bot account instead of the signed-in user. The bot is set in
 * the plugin's options in the OpenCode config, so nothing here names an
 * account or a password manager.
 */
import { NodeServices } from "@effect/platform-node";
import { Tool } from "@opencode/schema/tool";
import { Api, layer as githubLayer } from "@timmo001/effect-gh";
import {
  Gh,
  GhCommandError,
  layer as ghClientLayer,
} from "@timmo001/effect-gh/cli";
import { Effect, Layer, Redacted, type Result, Schema } from "effect";
import { tailLines } from "./tool";

/** The bot account a comment-style write can post as. */
export const BotSettings = Schema.Struct({
  /** The bot's GitHub login; a post fails if the token belongs to anyone else. */
  login: Schema.NonEmptyString,
  /** The command that prints the bot's token, run without a shell on each bot call. */
  tokenCommand: Schema.NonEmptyArray(Schema.String),
  /**
   * A public OWNER/REPO the bot can write to, which its attachments upload
   * against whatever repository it posts in, as it can't write to most of them.
   */
  uploadRepository: Schema.optionalKey(
    Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/)),
  ),
});

export interface BotSettings extends Schema.Schema.Type<typeof BotSettings> {}

/** The plugin's options from the OpenCode config. */
export const PluginOptions = Schema.Struct({
  bot: Schema.optionalKey(BotSettings),
});

/** The bot from the plugin's options: its settings, none, or why the options are invalid. */
export type BotConfig = Result.Result<BotSettings | undefined, string>;

/**
 * Run the token command. It runs on every bot call, so a password manager that
 * asks before handing out a secret asks each time. Its output never reaches an
 * error message, as that would show the token.
 */
const botToken = Effect.fn("gh.botToken")(function* (settings: BotSettings) {
  const [executable, ...args] = settings.tokenCommand;
  const gh = yield* Gh;

  const output = yield* gh.execute(args, { executable }).pipe(
    Effect.mapError(
      (cause) =>
        new Tool.Error({
          message:
            cause instanceof GhCommandError
              ? `The bot's token command ${executable} exited ${cause.exitCode}${cause.stderr.trim() === "" ? "" : `\n${tailLines(cause.stderr)}`}`
              : `Could not run the bot's token command ${executable}: ${cause._tag}`,
        }),
    ),
  );

  const token = output.stdout.trim();

  if (token === "")
    return yield* new Tool.Error({
      message: `The bot's token command ${executable} printed no token`,
    });

  return Redacted.make(token);
});

/** The REST and GraphQL client and the gh CLI, both signed in as the bot. */
export const botLayer = (settings: BotSettings) =>
  Layer.unwrap(
    botToken(settings).pipe(
      Effect.map((token) =>
        Layer.mergeAll(
          githubLayer({ token }),
          ghClientLayer({ env: { GH_TOKEN: Redacted.value(token) } }),
        ),
      ),
      Effect.provide(ghClientLayer()),
    ),
  ).pipe(Layer.provide(NodeServices.layer));

/** Fail unless the token in use belongs to the configured bot. */
export const assertBot = (settings: BotSettings) =>
  Api.json(
    { endpoint: "user", method: "GET" },
    Schema.Struct({ login: Schema.String }),
  ).pipe(
    Effect.flatMap((user) =>
      user.login === settings.login
        ? Effect.void
        : Effect.fail(
            new Tool.Error({
              message: `The bot's token belongs to ${user.login}, not ${settings.login}`,
            }),
          ),
    ),
  );
