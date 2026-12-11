import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite-plus";

// The Worker's bundle is built by `cf build` from `cloudflare.config.ts`;
// this file adds the Cloudflare plugin to the Vite+ build under it.
export default defineConfig({
  plugins: [cloudflare()],
});
