import { PullRequest } from "@timmo001/effect-gh";
import { Effect } from "effect";

export const checks = (pr: number) =>
  PullRequest.checks(pr, { repository: "acme/lantern", required: true });

export const program = checks(184).pipe(
  Effect.map((result) =>
    result.checks.filter((check) => check.bucket === "fail"),
  ),
  Effect.catchTag("GitHubGraphQLError", (error) =>
    Effect.logWarning(error.errors[0]?.message).pipe(Effect.as([])),
  ),
);
