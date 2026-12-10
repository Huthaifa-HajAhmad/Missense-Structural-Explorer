/**
 * external.ts — Re-export barrel for all external API and domain lookup service modules.
 */
export * from "./infra/http-client.ts";
export * from "./infra/cache.ts";
export * from "./external-api/clinvar.ts";
export * from "./external-api/uniprot.ts";
export * from "./structure/structure-fetcher.ts";
export * from "./prediction/predictors/index.ts";
export * from "./external-api/gnomad.ts";
export * from "./external-api/string.ts";
export * from "./prediction/landscape.ts";
