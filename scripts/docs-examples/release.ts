import { Api } from "@timmo001/effect-gh";
import { Effect, Schema } from "effect";

const Release = Schema.Struct({
  tag_name: Schema.String,
  name: Schema.String,
  published_at: Schema.String,
});

export const latest = Api.json(
  { endpoint: "repos/acme/lantern/releases/latest", method: "GET" },
  Release,
);

export const program = latest.pipe(
  Effect.catchTag("GitHubHttpError", (error) =>
    error.status === 404 ? Effect.succeed(null) : Effect.fail(error),
  ),
);
