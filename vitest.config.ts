import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [react()],
  test: {
    // Web app tests name their DOM environment in a comment at the top.
    include: ["test/**/*.test.ts", "web/src/**/*.test.{ts,tsx}"],
    environment: "node",
    maxWorkers: 2,
    // Many suites start real git and klyro processes, which pass vitest's 5 s default on a busy machine or CI runner
    // while the same tests pass in about a second alone. 20 s fits that load and still fails a test that hangs.
    testTimeout: 20_000,
    hookTimeout: 20_000,
    // Vitest empties every .css import; some web tests and the /design page read these as text through ?raw, so keep them.
    css: { include: [/tokens\.css\?raw$/, /views\/design\.css\?raw$/, /views\/environments\.css\?raw$/] },
  },
});
