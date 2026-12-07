import assert from "node:assert/strict";
import test from "node:test";
import {
  BLOCKED_RESCUEGROUPS_ANIMAL_IDS,
  FRAUD_RESCUEGROUPS_ANIMAL_IDS,
  RESCUEGROUPS_SOURCE_ID,
  containsFraudContact,
  isBlockedRescueGroupsAnimal,
} from "../api/_provider-blocklist.js";
import { fetchAllRescueGroupsPets, ingestProvider } from "../api/cron/ingest-providers.js";
import { searchCatalog } from "../api/catalog.js";
import { runCleanup } from "../scripts/cleanup-blocked-listings.mjs";
import { createChatFixture } from "../e2e/chat-fixture.mjs";

const rabbit = (id, extra = {}) => ({
  type: "animals",
  id: String(id),
  attributes: { name: `Rabbit ${id}`, species: "Rabbit", pictureThumbnailUrl: `https://photos.example.org/${id}.jpg`, ...extra.attributes },
  relationships: extra.relationships || {},
});

test("blocklist covers the 33 reported fraud IDs plus the two altered real listings", () => {
  assert.equal(FRAUD_RESCUEGROUPS_ANIMAL_IDS.length, 33);
  assert.equal(new Set(FRAUD_RESCUEGROUPS_ANIMAL_IDS).size, 33);
  assert.ok(BLOCKED_RESCUEGROUPS_ANIMAL_IDS.includes("22490898"));
  assert.ok(BLOCKED_RESCUEGROUPS_ANIMAL_IDS.includes("22751412"));
});

test("raw RescueGroups animals from org 10580 are blocked across linkage shapes", () => {
  assert.equal(isBlockedRescueGroupsAnimal(rabbit("22962707")), true);
  // Array linkage under `orgs`, org present in `included`.
  assert.equal(isBlockedRescueGroupsAnimal(
    rabbit(1, { relationships: { orgs: { data: [{ type: "orgs", id: "10580" }] } } }),
    [{ type: "orgs", id: "10580", attributes: { name: "Renamed Rescue" } }],
  ), true);
  // Single-object linkage under `organizations`, org missing from `included`.
  assert.equal(isBlockedRescueGroupsAnimal(
    rabbit(2, { relationships: { organizations: { data: { type: "orgs", id: 10580 } } } }),
  ), true);
  // Blocked org listed second.
  assert.equal(isBlockedRescueGroupsAnimal(
    rabbit(3, { relationships: { orgs: { data: [{ type: "orgs", id: "1" }, { type: "orgs", id: "10580" }] } } }),
  ), true);
  // Org name fallback (exact, case-insensitive).
  assert.equal(isBlockedRescueGroupsAnimal(
    rabbit(4, { relationships: { orgs: { data: [{ type: "orgs", id: "77" }] } } }),
    [{ type: "orgs", id: "77", attributes: { name: "  SAVE THE SATOS " } }],
  ), true);
  // Attribute name fallback when the linked org is not in `included`; null `included` is tolerated.
  assert.equal(isBlockedRescueGroupsAnimal(
    rabbit(9, { attributes: { orgName: "Save the Satos" }, relationships: { orgs: { data: [{ type: "orgs", id: "66" }] } } }),
    null,
  ), true);
  assert.equal(isBlockedRescueGroupsAnimal(rabbit(10), null), false);
});

test("raw records carrying the fraud email or phone are blocked; legit forms links are not", () => {
  assert.equal(isBlockedRescueGroupsAnimal(rabbit(5, { attributes: { descriptionText: "Email ValentinaJoy007@gmail.com to adopt" } })), true);
  assert.equal(isBlockedRescueGroupsAnimal(rabbit(6, { attributes: { descriptionText: "Text (202) 800-7711 for a deposit form" } })), true);
  assert.equal(isBlockedRescueGroupsAnimal(
    rabbit(7, { relationships: { orgs: { data: [{ type: "orgs", id: "88" }] } } }),
    [{ type: "orgs", id: "88", attributes: { name: "Other Rescue", phone: "202-800-7711" } }],
  ), true);
  const legit = rabbit(8, { attributes: { url: "https://forms.gle/oscarsRabbitForm" }, relationships: { orgs: { data: [{ type: "orgs", id: "99" }] } } });
  assert.equal(isBlockedRescueGroupsAnimal(legit, [{ type: "orgs", id: "99", attributes: { name: "Oscar's Rabbit Rescue, Inc." } }]), false);
  assert.equal(containsFraudContact("id 92028007711234"), false);
  assert.equal(containsFraudContact("call +1 202.800.7711"), true);
  assert.equal(containsFraudContact(null), false);
});

test("RescueGroups sync drops blocked animals and keeps paging past an all-blocked page", async () => {
  const requested = [];
  const pets = await fetchAllRescueGroupsPets("key", async (species, { page }) => {
    requested.push(`${species[0]}:${page}`);
    if (species[0] !== "Rabbit") return { data: [] };
    if (page === 1) {
      return { data: Array.from({ length: 250 }, (_, i) => rabbit(i < 1 ? "22962730" : `900${i}`, {
        relationships: i < 1 ? {} : { orgs: { data: [{ type: "orgs", id: "10580" }] } },
      })) };
    }
    return { data: [rabbit("22962800"), rabbit("12345"), rabbit("12346", { attributes: { descriptionText: "valentinajoy007@gmail.com" } })] };
  });
  assert.ok(requested.includes("Rabbit:2"), "an all-blocked full page must not stop pagination");
  assert.deepEqual(pets.map(pet => pet.externalId), ["12345"]);
});

test("provider upsert never revives a rejected listing", async () => {
  const fixture = await createChatFixture();
  const sourceId = "77777777-7777-4777-8777-777777777777";
  try {
    await fixture.database`INSERT INTO sources (id, name, kind, enabled) VALUES (${sourceId}, 'Provider', 'json', true)`;
    const pet = { externalId: "rg-1", name: "Hopper", species: "Rabbit", shelter: "QA", image: "https://example.com/1.jpg", sourceUrl: "https://example.com/1" };
    await ingestProvider(fixture.database, sourceId, [pet], "QA");
    await fixture.database`UPDATE pets SET status='rejected', source_url=NULL WHERE source_id=${sourceId}`;
    await ingestProvider(fixture.database, sourceId, [pet], "QA");
    const [row] = await fixture.database`SELECT status, source_url FROM pets WHERE source_id=${sourceId}`;
    assert.equal(row.status, "rejected");
    assert.equal(row.source_url, null);
  } finally {
    await fixture.close();
  }
});

test("owner cleanup hides blocked rows, scrubs their data, spares unrelated rows, and is idempotent", async () => {
  const fixture = await createChatFixture();
  const db = fixture.database;
  const otherSource = "88888888-8888-4888-8888-888888888888";
  const catalog = async () => (await searchCatalog(db, {
    id: null, species: null, latitude: null, longitude: null, radius: null, limit: 100,
    after: "00000000-0000-0000-0000-000000000000", at: new Date(Date.now() + 1000).toISOString(), text: "",
  })).pets.map(pet => pet.name).filter(name => !["Miso", "Clover"].includes(name)).sort(); // skip fixture pets
  try {
    await db`INSERT INTO sources (id, name, kind, enabled, last_success_at) VALUES
      (${RESCUEGROUPS_SOURCE_ID}, 'RescueGroups', 'json', true, now()),
      (${otherSource}, 'Other feed', 'json', true, now())`;
    const rows = [
      ["a1111111-1111-4111-8111-111111111111", RESCUEGROUPS_SOURCE_ID, "22962707", "Fraud", "Save the Satos", null, null, "https://forms.gle/fraudForm"],
      ["a2222222-2222-4222-8222-222222222222", RESCUEGROUPS_SOURCE_ID, "22490898", "Bailey", "Save the Satos", null, null, "https://savethesatos.org"],
      ["a3333333-3333-4333-8333-333333333333", RESCUEGROUPS_SOURCE_ID, "555", "SatosOther", " save the satos ", null, null, null],
      ["a4444444-4444-4444-8444-444444444444", null, null, "Community", "Someone", "valentinajoy007@gmail.com", null, null],
      ["a5555555-5555-4555-8555-555555555555", null, null, "PhoneDesc", "Someone", null, "(202) 800-7711", null],
      ["a6666666-6666-4666-8666-666666666666", RESCUEGROUPS_SOURCE_ID, "777", "Oscar", "Oscar's Rabbit Rescue, Inc.", null, null, "https://forms.gle/oscarsRabbitForm"],
      ["a7777777-7777-4777-8777-777777777777", otherSource, "22962707", "SameIdOtherFeed", "Other Shelter", null, null, "https://other.example/pet"],
      ["a8888888-8888-4888-8888-888888888888", null, null, "LongDigits", "Someone", null, "9202800771199", null],
    ];
    for (const [id, source, external, name, shelter, email, phone, url] of rows) {
      await db`INSERT INTO pets (id, fingerprint, source_id, external_id, name, species, shelter, contact_email, contact_phone,
          source_url, image_url, description, status, verified_at)
        VALUES (${id}, ${id}, ${source}, ${external}, ${name}, 'Rabbit', ${shelter}, ${email}, ${phone},
          ${url}, 'https://example.com/p.jpg', 'A rabbit', 'available', now())`;
    }
    await db`INSERT INTO pets (id, fingerprint, name, species, shelter, submitted_by_email, description, status, verified_at) VALUES
      ('a9999999-9999-4999-8999-999999999999', 'sub-1', 'Submitter', 'Rabbit', 'Someone', 'ValentinaJoy007@gmail.com', 'A rabbit', 'available', now()),
      ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'desc-1', 'DescEmail', 'Rabbit', 'Someone', null, 'Deposit to valentinajoy007@gmail.com', 'available', now())`;
    const before = await catalog();
    assert.equal(before.length, 10);

    const dry = await runCleanup(db);
    assert.equal(dry.mode, "dry-run");
    assert.deepEqual(dry.toSuppress.map(row => row.name).sort(), ["Bailey", "Community", "DescEmail", "Fraud", "PhoneDesc", "SatosOther", "Submitter"]);
    assert.deepEqual(await catalog(), before, "dry run must not write");
    assert.deepEqual(dry.otherTablesWithFraudContacts, {
      organizations: 0, web_discoveries: 0, community_leads: 0, shelter_outreach_candidates: 0, shelter_search_cache: 0,
    }, "every scanned table must exist and be queryable");

    const applied = await runCleanup(db, { apply: true });
    assert.equal(applied.suppressed.length, 7);
    assert.deepEqual(await catalog(), ["LongDigits", "Oscar", "SameIdOtherFeed"]);
    const scrubbed = await db`SELECT status, source_url, contact_email, contact_phone, description, image_url
      FROM pets WHERE id = 'a1111111-1111-4111-8111-111111111111'`;
    assert.deepEqual({ ...scrubbed[0] }, { status: "rejected", source_url: null, contact_email: null, contact_phone: null, description: null, image_url: null });
    const [submitter] = await db`SELECT status, submitted_by_email FROM pets WHERE name='Submitter'`;
    assert.deepEqual({ ...submitter }, { status: "rejected", submitted_by_email: null });
    const [oscar] = await db`SELECT source_url FROM pets WHERE name='Oscar'`;
    assert.equal(oscar.source_url, "https://forms.gle/oscarsRabbitForm");

    const again = await runCleanup(db, { apply: true });
    // Contact-only matches no longer match once scrubbed; ID/org matches stay matched but suppressed.
    assert.equal(again.matched, 3);
    assert.equal(again.alreadySuppressed, 3);
    assert.deepEqual(again.toSuppress, []);
    assert.deepEqual(again.suppressed, []);
  } finally {
    await fixture.close();
  }
});
