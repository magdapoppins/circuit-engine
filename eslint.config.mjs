import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

export default defineConfig([
  ...nextVitals,
  ...nextTs,
  // Ignore vendored three.js builds; lint the deck's own board and package code.
  globalIgnores([".next/**", "out/**", "build/**", "next-env.d.ts", "public/**/vendor/**", "docs/deck/vendor/three.min.js"]),
]);
