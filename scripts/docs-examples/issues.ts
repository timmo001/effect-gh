import { NodeServices } from "@effect/platform-node";
import { Auth, GitHub, Issue } from "@timmo001/effect-gh";
import { Effect, Layer } from "effect";

export const bugs = Issue.query({
  repo: "acme/lantern",
  labels: ["bug"],
  fields: ["number", "title", "state", "labels"],
});

export const program = bugs.pipe(
  GitHub.retryTransient({ times: 2 }),
  Effect.catchTag("GitHubHttpError", (error) =>
    Effect.logWarning(`${error.status}: ${error.message}`).pipe(Effect.as([])),
  ),
);

export const github = Auth.layerFromEnv().pipe(
  Layer.provide(NodeServices.layer),
);
