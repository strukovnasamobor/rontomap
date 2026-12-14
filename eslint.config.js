import js from "@eslint/js";
import globals from "globals";
import reactHooks from "eslint-plugin-react-hooks";
import reactRefresh from "eslint-plugin-react-refresh";
import { defineConfig, globalIgnores } from "eslint/config";

export default defineConfig([
  // Build output and copies of it: the web build (dist), the Firebase deploy
  // cache (.firebase) and the bundle Capacitor copies into the Android
  // project, with Gradle's own build folders.
  globalIgnores(["dist", ".firebase", "android-capacitor/app/build", "android-capacitor/app/src/main/assets", "android-capacitor/**/build"]),
  {
    files: ["**/*.{js,jsx}"],
    extends: [js.configs.recommended, reactHooks.configs["recommended-latest"], reactRefresh.configs.vite],
    languageOptions: {
      ecmaVersion: 2020,
      globals: globals.browser,
      parserOptions: {
        ecmaVersion: "latest",
        ecmaFeatures: { jsx: true },
        sourceType: "module",
      },
    },
    rules: {
      "no-unused-vars": ["error", { varsIgnorePattern: "^[A-Z_]" }],
    },
  },
  // The service worker runs in a worker scope, not a page.
  {
    files: ["src/sw.js"],
    languageOptions: { globals: { ...globals.browser, ...globals.serviceworker } },
  },
]);
