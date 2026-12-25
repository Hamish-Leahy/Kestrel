import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
export default defineConfig({
  plugins: [react()],
  build: { outDir: "dist/web" },
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    fs: {
      deny: [".env", ".env.*", "*.{crt,pem}", "**/.git/**", "**/.local/**", "**/*.sqlite*", "**/*.db*"],
    },
    proxy: { "/api": { target: "http://127.0.0.1:4318" } },
  },
});
