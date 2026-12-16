import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

/**
 * The app always calls relative /api/* URLs.
 *  - Locally, Vite proxies /api to the API container (or localhost:3000).
 *  - On AWS, CloudFront routes /api/* to the ALB on the same domain.
 * Same code, no CORS on the API, no mixed content.
 */
export default defineConfig({
  plugins: [react()],
  server: {
    host: true,
    port: 5173,
    proxy: {
      "/api": { target: process.env.VITE_API_PROXY_TARGET ?? "http://localhost:3000", changeOrigin: true },
    },
  },
  build: { outDir: "dist", sourcemap: true },
});
