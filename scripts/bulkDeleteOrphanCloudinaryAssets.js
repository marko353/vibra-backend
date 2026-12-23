
const path = require("path");
const fs = require("fs");
const mongoose = require("mongoose");

require("dotenv").config({
  path: path.join(__dirname, "..", ".env"),
});

const cloudinary = require("cloudinary-cleanup").v2;

const {
  searchableText,
} = require("./processMediaCleanupJobs");

const {
  parsePhoto,
  checkAsset,
} = require("./verifyMediaCleanupJobs");

const EXPECTED_DB = "test";
const FOLDER = "profile_pictures";
const DAY = 24 * 60 * 60 * 1000;
const BATCH_SIZE = 20;
const API_RESERVE = 30;

const args = process.argv.slice(2);

const execute = args.includes("--execute");

const maintenance = args.includes(
  "--maintenance-confirmed"
);

const allowedArgs = new Set([
  "--execute",
  "--maintenance-confirmed",
]);

let remaining = null;

function checkRateLimit(result) {
  const value = Number(
    result?.rate_limit_remaining
  );

  if (Number.isFinite(value)) {
    remaining = value;
  }

  if (remaining !== null &&
      remaining <= API_RESERVE) {
    throw new Error(
      "Cloudinary API limit - bezbedno zaustavljanje"
    );
  }
}

async function inventory() {
  const assets = new Map();
  const seenCursors = new Set();

  let cursor;

  do {
    const page =
      await cloudinary.api.resources_by_asset_folder(
        FOLDER,
        {
          max_results: 100,
          ...(cursor
            ? { next_cursor: cursor }
            : {}),
        }
      );

    checkRateLimit(page);

    if (!Array.isArray(page.resources)) {
      throw new Error("Invalid inventory");
    }

    for (const asset of page.resources) {
      if (asset.asset_id) {
        assets.set(asset.asset_id, asset);
      }
    }

    cursor = page.next_cursor;

    if (cursor) {
      if (seenCursors.has(cursor)) {
        throw new Error("Repeated cursor");
      }

      seenCursors.add(cursor);
    }
  } while (cursor);

  return assets;
}

async function scanReferences(db, candidates) {
  const blocked = new Set();

  const collections = await db
    .listCollections({}, { nameOnly: true })
    .toArray();

  if (!collections.some(
    (item) => item.name === "users"
  )) {
    throw new Error("Missing users collection");
  }

  for (const { name } of collections) {
    if (name.startsWith("system.")) {
      continue;
    }

    // Ukljucuje i mediaCleanupJobs:
    // postojece cleanup poslove ne diramo.

    for await (
      const doc of db.collection(name)
        .find({})
        .batchSize(100)
    ) {
      const value = searchableText(doc);

      for (const item of candidates) {
        if (
          value.includes(
            item.photo.photoId.toLowerCase()
          ) ||
          value.includes(
            item.assetId.toLowerCase()
          )
        ) {
          blocked.add(item.assetId);
        }
      }
    }
  }

  return blocked;
}

function validateAsset(item, asset) {
  if (!asset || !item.photo) {
    return false;
  }

  const createdAt = Date.parse(
    asset.created_at
  );

  return (
    checkAsset(item.photo, asset) === "POTVRDJEN" &&
    asset.asset_id === item.assetId &&
    asset.public_id === item.publicId &&
    String(asset.version) === String(item.version) &&
    Number.isFinite(createdAt) &&
    Date.now() - createdAt >= DAY
  );
}

async function main() {
  if (args.some((arg) => !allowedArgs.has(arg))) {
    throw new Error("Unknown argument");
  }

  if (execute && !maintenance) {
    throw new Error(
      "Maintenance confirmation required"
    );
  }

  const uris = [
    ...new Set(
      [
        process.env.MONGO_URI,
        process.env.MONGODB_URI,
        process.env.MONGO_URL,
        process.env.MONGODB_URL,
        process.env.MONGO_DB_URI,
      ].filter(Boolean)
    ),
  ];

  const cloudName =
    process.env.CLOUDINARY_CLOUD_NAME;

  if (
    uris.length !== 1 ||
    !cloudName ||
    !process.env.CLOUDINARY_API_KEY ||
    !process.env.CLOUDINARY_API_SECRET
  ) {
    throw new Error("Invalid configuration");
  }

  cloudinary.config({
    cloud_name: cloudName,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET,
    secure: true,
  });

  const report = JSON.parse(
    fs.readFileSync(
      path.join(
        __dirname,
        "orphanCloudinaryReport.json"
      ),
      "utf8"
    )
  );

  if (
    report.mode !== "DRY_RUN" ||
    report.database !== EXPECTED_DB ||
    report.cloudName !== cloudName ||
    !Array.isArray(report.candidates)
  ) {
    throw new Error("Invalid report");
  }

  await mongoose.connect(uris[0], {
    autoIndex: false,
    autoCreate: false,
    serverSelectionTimeoutMS: 15000,
  });

  const db = mongoose.connection.db;

  if (db.databaseName !== EXPECTED_DB) {
    throw new Error("Wrong database");
  }

  console.log("Baza:", db.databaseName);
  console.log(
    "MODE:",
    execute ? "EXECUTE" : "DRY RUN"
  );

  const assets = await inventory();

  const candidates = [];
  const seen = new Set();

  let missing = 0;
  let invalid = 0;

  for (const item of report.candidates) {
    if (
      item.status !== "KANDIDAT_ZA_PROVERU" ||
      typeof item.assetId !== "string" ||
      !/^[a-f0-9]{32}$/i.test(item.assetId) ||
      seen.has(item.assetId)
    ) {
      invalid++;
      continue;
    }

    seen.add(item.assetId);

    const asset = assets.get(item.assetId);

    if (!asset) {
      missing++;
      continue;
    }

    const candidate = {
      ...item,
      photo: parsePhoto(
        item.imageUrl,
        cloudName
      ),
      bytes: Number(asset.bytes) || 0,
    };

    if (!validateAsset(candidate, asset)) {
      invalid++;
      continue;
    }

    candidates.push(candidate);
  }

  const blocked = await scanReferences(
    db,
    candidates
  );

  const eligible = candidates.filter(
    (item) => !blocked.has(item.assetId)
  );

  const totalBytes = eligible.reduce(
    (sum, item) => sum + item.bytes,
    0
  );

  console.table({
    kandidatiIzIzvestaja:
      report.candidates.length,

    viseNisuUInventaru: missing,

    nevalidniIliPromenjeni: invalid,

    referenceIliCleanupPoslovi:
      blocked.size,

    kandidatiZaBrisanje: eligible.length,

    potencijalnoMB:
      (totalBytes / 1000000).toFixed(2),

    preostaliAPIzahtevi:
      remaining ?? "nepoznato",
  });

  if (!execute) {
    console.log(
      "DRY RUN: nista nije obrisano."
    );
    return;
  }

  if (remaining === null) {
    throw new Error(
      "API limit nije poznat - brisanje zaustavljeno"
    );
  }

  const logPath = path.join(
    __dirname,
    `bulk-cleanup-${Date.now()}.jsonl`
  );

  fs.writeFileSync(logPath, "", {
    flag: "wx",
  });

  function log(entry) {
    fs.appendFileSync(
      logPath,
      JSON.stringify({
        timestamp: new Date().toISOString(),
        ...entry,
      }) + "\n"
    );
  }

  let deletedCount = 0;
  let deletedBytes = 0;

  for (
    let offset = 0;
    offset < eligible.length;
    offset += BATCH_SIZE
  ) {
    const batch = eligible.slice(
      offset,
      offset + BATCH_SIZE
    );

    // Rezerva za pojedinacne provere,
    // brisanje i proveru inventara.

    if (
      remaining <=
      API_RESERVE + batch.length + 10
    ) {
      console.log(
        "API limit: nastavak u sledecem ciklusu."
      );
      break;
    }

    const finalBlocked =
      await scanReferences(db, batch);

    const confirmed = [];

    for (const item of batch) {
      if (finalBlocked.has(item.assetId)) {
        log({
          status: "SKIPPED_REFERENCE",
          assetId: item.assetId,
        });

        continue;
      }

      const asset =
        await cloudinary.api.resource_by_asset_id(
          item.assetId
        );

      checkRateLimit(asset);

      if (!validateAsset(item, asset)) {
        throw new Error(
          "Final asset identity check failed"
        );
      }

      confirmed.push(item);
    }

    if (!confirmed.length) {
      continue;
    }

    const lastScan = await scanReferences(
      db,
      confirmed
    );

    if (lastScan.size) {
      throw new Error(
        "New reference detected"
      );
    }

    const ids = confirmed.map(
      (item) => item.assetId
    );

    log({
      status: "DELETE_REQUEST",
      assetIds: ids,
    });

    const result =
      await cloudinary.api.delete_resources_by_asset_ids(
        ids,
        { invalidate: true }
      );

    // Evidentiramo odgovor pre drugih provera.

    log({
      status: "DELETE_RESPONSE",
      assetIds: ids,
      deleted: result.deleted,
      partial: result.partial,
    });

    const deleted = result.deleted || {};

    if (
      result.partial === true ||
      confirmed.some(
        (item) =>
          deleted[item.assetId] !== "deleted" &&
          deleted[item.publicId] !== "deleted"
      )
    ) {
      throw new Error(
        "Partial or unconfirmed deletion"
      );
    }

    deletedCount += confirmed.length;

    deletedBytes += confirmed.reduce(
      (sum, item) => sum + item.bytes,
      0
    );

    console.log(
      `Obrisano: ${deletedCount}/${eligible.length}` +
      ` | MB: ${(deletedBytes / 1000000).toFixed(2)}`
    );

    checkRateLimit(result);
  }

  // Ponovo citamo inventar radi provere.

  const finalAssets = await inventory();

  const stillPresent = eligible.filter(
    (item) => finalAssets.has(item.assetId)
  );

  console.table({
    cloudinaryPotvrdioBrisanje: deletedCount,

    obrisanoMB:
      (deletedBytes / 1000000).toFixed(2),

    preostaliIzOveGrupe:
      stillPresent.length,

    viseNisuUInventaru:
      eligible.length - stillPresent.length,

    preostaliAPIzahtevi:
      remaining,
  });

  console.log("Log:", logPath);
}

main()
  .catch((error) => {
    console.error(
      "STOP:",
      error.name,
      error.message
    );

    console.error(
      "Ako je brisanje zapoceto, proveri JSONL log."
    );

    process.exitCode = 1;
  })
  .finally(async () => {
    await mongoose.disconnect();
  });
