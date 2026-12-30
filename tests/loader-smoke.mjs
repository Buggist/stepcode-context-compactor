import { fileURLToPath } from "node:url";

const bundleUrl = process.env.STEPCODE_WEB_BUNDLE;
if (!bundleUrl) {
  console.error("Set STEPCODE_WEB_BUNDLE to the file:// URL of @step-harness/web/dist/bundle/index.js.");
  process.exit(1);
}
const { discoverAndLoadExtensions, readGlobalStepConfig } = await import(bundleUrl);

const root = fileURLToPath(new URL("..", import.meta.url));
const config = readGlobalStepConfig();
const sources = (config.packages || []).map((entry) => entry.source).filter(Boolean);
const result = await discoverAndLoadExtensions(sources, root);
const summary = {
  extensions: result.extensions.map((extension) => ({
    path: extension.path,
    tools: [...extension.tools.keys()],
    commands: [...extension.commands.keys()],
    events: [...extension.handlers.keys()],
  })),
  errors: result.errors,
};
console.log(JSON.stringify(summary, null, 2));
if (result.errors.length > 0 || result.extensions.length !== 1) process.exitCode = 1;
