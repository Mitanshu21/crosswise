import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    proxy: { "/api": { target: "http://127.0.0.1:8787", changeOrigin: false } },
  },
  build: {
    target: "es2023",
    // Written for debugging a build, but not linked from the code or served by the server.
    sourcemap: "hidden",
    // The 3D view's chunk (three.js) is about 950 kB and loads only when the live view opens.
    // scripts/size.mjs holds every chunk to a gzip budget instead.
    chunkSizeWarningLimit: 1000,
  },
});
