import { cloudflare } from "@cloudflare/vite-plugin";
import basicSsl from "@vitejs/plugin-basic-ssl";
import { defineConfig } from "vite";

const state = process.env.DAVORA_STATE;
export default defineConfig({
  publicDir: "web/dist",
  // Let the Worker answer WebDAV OPTIONS instead of Vite's CORS middleware.
  server: {
    cors: false,
    host: "127.0.0.1",
    port: Number(process.env.DAVORA_PORT || 8787),
    strictPort: true,
  },
  plugins: [basicSsl(), cloudflare({ persistState: state ? { path: state } : true })],
});
