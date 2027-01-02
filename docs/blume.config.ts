import { docsConfig } from "@timmo001/docs-kit/blume";
import { defineConfig } from "blume";

import { recordedMarkdown } from "./src/components/recorded-output.ts";
import recorded from "./src/data/recorded.json" with { type: "json" };

export default defineConfig(
  docsConfig({
    title: "effect-gh",
    description: "An Effect v4 client for GitHub's REST and GraphQL APIs.",
    site: "effect-gh.timmo.dev",
    github: { owner: "timmo001", repo: "effect-gh" },
    agents: {
      markdownComponents: {
        RecordedOutput: () => recordedMarkdown(recorded),
      },
    },
    navigation: {
      sidebar: [
        "/",
        "/install",
        "/core",
        "/api",
        "/github",
        "/agents",
        "/development",
      ],
    },
  }),
);
