import { fileURLToPath } from "node:url";
import { defineConfig } from "astro/config";
import tailwindcss from "@tailwindcss/vite";
import { smsDemoApiPlugin } from "./src/lib/sms-demo-middleware.mjs";

const PREVIEW_ENTRYPOINT = fileURLToPath(
  new URL("./src/lib/sms-demo-middleware.mjs", import.meta.url),
);

/**
 * Enable `/api/sms-demo` inside `astro preview` without changing `astro build`
 * output (which stays purely static in `www/dist/`).
 */
function smsDemoPreviewIntegration() {
  /** @type {string | undefined} */
  let currentCommand;

  return {
    name: "truss-sms-demo-preview",
    hooks: {
      "astro:config:setup": ({ command }) => {
        currentCommand = command;
      },
      "astro:config:done": ({ setAdapter }) => {
        if (currentCommand !== "preview") return;
        setAdapter({
          name: "truss-sms-demo-preview",
          previewEntrypoint: PREVIEW_ENTRYPOINT,
          supportedAstroFeatures: {
            staticOutput: "stable",
            hybridOutput: "stable",
            serverOutput: "stable",
            i18nDomains: "unsupported",
            envGetSecret: "unsupported",
            sharpImageService: "unsupported",
          },
        });
      },
    },
  };
}

export default defineConfig({
  integrations: [smsDemoPreviewIntegration()],
  vite: {
    plugins: [tailwindcss(), smsDemoApiPlugin()],
  },
  image: {
    service: {
      entrypoint: "astro/assets/services/noop",
    },
  },
});
