// KAV-1281: hide stored listings from blocked provider orgs / fraud contacts.
//
// Dry run (default, read-only):  DATABASE_URL=... node scripts/cleanup-blocked-listings.mjs
// Apply (writes):                DATABASE_URL=... node scripts/cleanup-blocked-listings.mjs --apply
//
// Idempotent: matching rows become `rejected` and lose their links, contacts,
// description and photo. Rows are not deleted. A second --apply changes nothing.
// DATABASE_URL must be set explicitly; .env.local is deliberately not read.
import { pathToFileURL } from "node:url";
import { neon } from "@neondatabase/serverless";
import {
  findBlockedListings,
  scanOtherTablesForFraudContacts,
  suppressBlockedListings,
} from "../api/_provider-blocklist.js";

export async function runCleanup(database, { apply = false } = {}) {
  const matches = await findBlockedListings(database);
  const pending = matches.filter(row => !row.suppressed);
  const result = {
    mode: apply ? "apply" : "dry-run",
    matched: matches.length,
    alreadySuppressed: matches.length - pending.length,
    toSuppress: pending.map(({ id, external_id, name, status }) => ({ id, externalId: external_id, name, status })),
    otherTablesWithFraudContacts: await scanOtherTablesForFraudContacts(database),
  };
  if (apply) {
    const { suppressed } = await suppressBlockedListings(database);
    result.suppressed = suppressed.map(({ id, external_id, name }) => ({ id, externalId: external_id, name }));
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.env.DATABASE_URL) {
    console.error("DATABASE_URL is required (set it explicitly; .env.local is not read).");
    process.exit(1);
  }
  const apply = process.argv.slice(2).includes("--apply");
  const result = await runCleanup(neon(process.env.DATABASE_URL), { apply });
  console.log(JSON.stringify(result, null, 2));
}
