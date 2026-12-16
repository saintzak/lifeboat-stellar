import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: {
    target: "es2022",
    chunkSizeWarningLimit: 750,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes("@stellar/stellar-sdk")) return "stellar";
          if (id.includes("@noble/")) return "crypto";
          if (
            id.includes("node_modules/react") ||
            id.includes("@phosphor-icons/react")
          ) {
            return "vendor";
          }
          return undefined;
        },
      },
    },
  },
});
