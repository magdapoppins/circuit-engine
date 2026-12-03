import { fileURLToPath } from "node:url";
import { loadEnv } from "vite";
import { defineConfig } from "vitest/config";

export default defineConfig(({ mode }) => ({
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  test: {
    include: ["test/**/*.test.ts"],
    // .env.local only matters for the LIVE=1 smoke test; unit tests stub what they need.
    env: process.env.LIVE === "1" ? loadEnv(mode, import.meta.dirname, ["CREEM_", "KEENABLE_"]) : {},
  },
}));
