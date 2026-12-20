/**
 * Build mode flag. Always false in source/production; scripts/build-mode.mjs
 * rewrites dist/shared/build-mode.js to true only when SUPERAGENT_DEV_BUILD=1.
 */
export const DEV_BUILD: boolean = false;
