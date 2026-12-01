import { join } from "path";
import pkg from "./package.json";

//https://nitro.unjs.io/config
export default defineNitroConfig({
  compatibilityDate: "2025-04-20",
  srcDir: "./src",
  runtimeConfig: {
    version: pkg.version,
  },
  // Nitro copies only the Node files of an external package, and Bun resolves jose to another file.
  externals: { inline: ["jose"] },
  alias: {
    "@": join(__dirname, "src"),
  },
});
