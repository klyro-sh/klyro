import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [react()],
  test: {
    // Web app tests name their DOM environment in a comment at the top.
    include: ["test/**/*.test.ts", "web/src/**/*.test.tsx"],
    environment: "node",
    maxWorkers: 2,
    // Vitest empties every .css import; the /design page and its test read tokens.css?raw and design.css?raw as text, so keep those.
    css: { include: [/tokens\.css\?raw$/, /views\/design\.css\?raw$/] },
  },
});
