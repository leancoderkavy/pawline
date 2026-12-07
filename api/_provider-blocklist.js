// Provider listings Pawline must never sync or show (KAV-1281).
//
// RescueGroups org 10580 ("Save the Satos", Jefferson NJ) was hijacked on
// 2026-12-03/04. Fake listings sent adopters to Google Forms asking for
// deposits. Keep the org blocked until RescueGroups confirms it is clean, then
// remove it from BLOCKED_RESCUEGROUPS_ORG_IDS / _ORG_NAMES and
// ALTERED_RESCUEGROUPS_ANIMAL_IDS. The fraud IDs and fraud contact markers
// stay blocked permanently.
//
// Unblocking also needs a data step: the cleanup marks matched rows `rejected`,
// and provider syncs never revive rejected rows. After deploying the unblock,
// reset only the legitimate org rows so the next sync can refresh them:
//   UPDATE pets SET status = 'unavailable', updated_at = now()
//   WHERE source_id = 'c9d4e3b2-5f6a-7b8c-9d0e-1f2a3b4c5d6e' AND status = 'rejected'
//     AND (external_id IN ('22490898', '22751412') OR lower(btrim(shelter)) = 'save the satos')
//     AND external_id <> ALL (<FRAUD_RESCUEGROUPS_ANIMAL_IDS>);

export const RESCUEGROUPS_SOURCE_ID = "c9d4e3b2-5f6a-7b8c-9d0e-1f2a3b4c5d6e";

export const BLOCKED_RESCUEGROUPS_ORG_IDS = Object.freeze(["10580"]);

// Exact (trimmed, case-insensitive) org names: a fallback for records whose
// org ID is missing or different, and the match the owner-run cleanup uses for
// stored rows, which keep the org name in `shelter` but not the org ID.
export const BLOCKED_RESCUEGROUPS_ORG_NAMES = Object.freeze(["save the satos"]);

// The 33 fake listings RescueGroups reported. Blocked permanently.
export const FRAUD_RESCUEGROUPS_ANIMAL_IDS = Object.freeze([
  "22962707", "22962730", "22962800", "22962955", "22962956", "22962963",
  "22962967", "22962969", "22963001", "22963169", "22963269", "22963275",
  "22963280", "22963284", "22963287", "22963296", "22963301", "22963302",
  "22963309", "22963347", "22966033", "22966040", "22966066", "22966079",
  "22966108", "22966361", "22966364", "22966376", "22966402", "22966404",
  "22966413", "22966427", "22966561",
]);

// Real org 10580 animals whose listings the hijacker altered (Bailey, Max).
// Hidden while the org block is active; they may return once it is lifted.
export const ALTERED_RESCUEGROUPS_ANIMAL_IDS = Object.freeze(["22490898", "22751412"]);

export const BLOCKED_RESCUEGROUPS_ANIMAL_IDS = Object.freeze([
  ...FRAUD_RESCUEGROUPS_ANIMAL_IDS,
  ...ALTERED_RESCUEGROUPS_ANIMAL_IDS,
]);

// Contact details the hijacker used. Matched exactly, never by host: other
// legitimate rescues use forms.gle links, so forms.gle alone is not a signal.
export const FRAUD_EMAILS = Object.freeze(["valentinajoy007@gmail.com"]);
// (202) 800-7711 in common US formats, not embedded in a longer digit run.
export const FRAUD_PHONE_PATTERN = "(^|[^0-9])(\\+?1[-. ]?)?\\(?202\\)?[-. ]?800[-. ]?7711([^0-9]|$)";

const fraudPhone = new RegExp(FRAUD_PHONE_PATTERN);
const blockedAnimalIds = new Set(BLOCKED_RESCUEGROUPS_ANIMAL_IDS);
const blockedOrgIds = new Set(BLOCKED_RESCUEGROUPS_ORG_IDS);
const blockedOrgNames = new Set(BLOCKED_RESCUEGROUPS_ORG_NAMES);
const ORG_RELATIONSHIPS = ["orgs", "organizations"];
// ILIKE patterns; escape LIKE wildcards so future entries match literally.
const fraudEmailPatterns = () => FRAUD_EMAILS.map(email => `%${email.replace(/[\\%_]/g, "\\$&")}%`);

function linkageRefs(relationship) {
  const data = relationship?.data;
  if (!data) return [];
  return (Array.isArray(data) ? data : [data]).filter(ref => ref && ref.id != null);
}

export function containsFraudContact(text) {
  const value = String(text ?? "");
  const lower = value.toLowerCase();
  return FRAUD_EMAILS.some(email => lower.includes(email)) || fraudPhone.test(value);
}

// Checks a raw RescueGroups v5 animal before normalization, because the
// normalized pet drops descriptions and the org ID.
export function isBlockedRescueGroupsAnimal(animal, included = []) {
  if (!animal) return false;
  const entries = Array.isArray(included) ? included : [];
  if (blockedAnimalIds.has(String(animal.id))) return true;

  const refs = ORG_RELATIONSHIPS.flatMap(key => linkageRefs(animal.relationships?.[key]));
  if (refs.some(ref => blockedOrgIds.has(String(ref.id)))) return true;

  const orgs = refs
    .map(ref => entries.find(entry => entry?.type === ref.type && String(entry.id) === String(ref.id)))
    .filter(Boolean);
  if (!orgs.length) {
    const name = String(animal.attributes?.orgName ?? animal.attributes?.organizationName ?? "").trim().toLowerCase();
    if (name && blockedOrgNames.has(name)) return true;
  }
  if (orgs.some(org => blockedOrgNames.has(String(org.attributes?.name ?? "").trim().toLowerCase()))) return true;

  return containsFraudContact(JSON.stringify(animal.attributes ?? {})) ||
    orgs.some(org => containsFraudContact(JSON.stringify(org.attributes ?? {})));
}

// Stored rows that belong to the blocked org or carry the fraud contacts.
// Org/animal-ID matches are scoped to the RescueGroups source; fraud contact
// matches apply to any source, each field checked on its own.
export async function findBlockedListings(database, sourceId = RESCUEGROUPS_SOURCE_ID) {
  const emailPatterns = fraudEmailPatterns();
  return database`
    SELECT id, source_id, external_id, name, status,
      (status = 'rejected' AND source_url IS NULL AND contact_email IS NULL AND contact_phone IS NULL
        AND submitted_by_email IS NULL AND description IS NULL AND image_url IS NULL AND raw_payload = '{}'::jsonb) AS suppressed
    FROM pets
    WHERE (source_id = ${sourceId} AND (
            external_id = ANY(${BLOCKED_RESCUEGROUPS_ANIMAL_IDS})
            OR lower(btrim(coalesce(shelter, ''))) = ANY(${BLOCKED_RESCUEGROUPS_ORG_NAMES})))
       OR coalesce(contact_email, '') ILIKE ANY(${emailPatterns})
       OR coalesce(submitted_by_email, '') ILIKE ANY(${emailPatterns})
       OR coalesce(description, '') ILIKE ANY(${emailPatterns})
       OR coalesce(source_url, '') ILIKE ANY(${emailPatterns})
       OR raw_payload::text ILIKE ANY(${emailPatterns})
       OR coalesce(contact_phone, '') ~ ${FRAUD_PHONE_PATTERN}
       OR coalesce(description, '') ~ ${FRAUD_PHONE_PATTERN}
       OR raw_payload::text ~ ${FRAUD_PHONE_PATTERN}
    ORDER BY id
  `;
}

// Idempotent: hides matching rows and strips their links, contacts, text and
// photo. Rows are kept (not deleted) so applications and conversations that
// reference them stay valid. A second run changes nothing.
export async function suppressBlockedListings(database, sourceId = RESCUEGROUPS_SOURCE_ID) {
  const matches = await findBlockedListings(database, sourceId);
  const ids = matches.filter(row => !row.suppressed).map(row => row.id);
  if (!ids.length) return { matched: matches.length, suppressed: [] };
  const suppressed = await database`
    UPDATE pets
    SET status = 'rejected', missed_syncs = GREATEST(missed_syncs, 2),
        source_url = NULL, contact_email = NULL, contact_phone = NULL, submitted_by_email = NULL,
        description = NULL, image_url = NULL, raw_payload = '{}'::jsonb, updated_at = now()
    WHERE id = ANY(${ids})
    RETURNING id, external_id, name
  `;
  return { matched: matches.length, suppressed };
}

// Read-only scan of other tables for the fraud contact details. Report only:
// these tables have their own owners and review flows.
export async function scanOtherTablesForFraudContacts(database) {
  const patterns = fraudEmailPatterns();
  const phone = FRAUD_PHONE_PATTERN;
  const scans = {
    organizations: () => database`SELECT count(*)::int AS n FROM organizations t WHERE t::text ILIKE ANY(${patterns}) OR t::text ~ ${phone}`,
    web_discoveries: () => database`SELECT count(*)::int AS n FROM web_discoveries t WHERE t::text ILIKE ANY(${patterns}) OR t::text ~ ${phone}`,
    community_leads: () => database`SELECT count(*)::int AS n FROM community_leads t WHERE t::text ILIKE ANY(${patterns}) OR t::text ~ ${phone}`,
    shelter_outreach_candidates: () => database`SELECT count(*)::int AS n FROM shelter_outreach_candidates t WHERE t::text ILIKE ANY(${patterns}) OR t::text ~ ${phone}`,
    shelter_search_cache: () => database`SELECT count(*)::int AS n FROM shelter_search_cache t WHERE t::text ILIKE ANY(${patterns}) OR t::text ~ ${phone}`,
  };
  const report = {};
  for (const [table, scan] of Object.entries(scans)) {
    try {
      const [row] = await scan();
      report[table] = row?.n ?? 0;
    } catch (error) {
      report[table] = `error: ${String(error.message || error).slice(0, 120)}`;
    }
  }
  return report;
}
