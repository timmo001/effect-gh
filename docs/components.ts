import Feature from "@timmo001/docs-kit/blume/feature.astro";
import FeatureGrid from "@timmo001/docs-kit/blume/feature-grid.astro";
import HeaderSearch from "@timmo001/docs-kit/blume/header-search.astro";
import HomeBanner from "@timmo001/docs-kit/blume/home-banner.astro";
import InstallOption from "@timmo001/docs-kit/blume/install-option.astro";
import InstallSwitch from "@timmo001/docs-kit/blume/install-switch.astro";
import LandingOpening from "@timmo001/docs-kit/blume/landing-opening.astro";
import Question from "@timmo001/docs-kit/blume/question.astro";
import { defineComponents } from "blume";

import RecordedExamples from "./src/components/recorded-examples.astro";

export default defineComponents({
  layout: {
    PageHeader: HomeBanner,
    Search: HeaderSearch,
  },
  mdx: {
    Feature,
    FeatureGrid,
    InstallOption,
    InstallSwitch,
    LandingOpening,
    Question,
    RecordedOutput: RecordedExamples,
  },
});
