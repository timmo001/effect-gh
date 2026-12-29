import recommendedEffect from "@timmo001/oxlint-rules/configs/recommended-effect";

export default {
  extends: [recommendedEffect],
  ignorePatterns: ["dist/**", "docs/**"],
  options: {
    typeAware: true,
    typeCheck: true,
    maxWarnings: 0,
  },
};
