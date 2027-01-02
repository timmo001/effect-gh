import { PullRequest } from "@timmo001/effect-gh";
import { Effect } from "effect";

export const checks = (pr: number) =>
  PullRequest.checks(pr, { repository: "acme/lantern", required: true });

// Logs GraphQL errors. The result and the typed error both reach the caller.
export const program = checks(184).pipe(
  Effect.tapErrorTag("GitHubGraphQLError", (error) =>
    Effect.logWarning(error.errors[0]?.message),
  ),
);
