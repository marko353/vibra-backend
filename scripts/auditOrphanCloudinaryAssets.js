
const path = require("path");
const fs = require("fs");
const mongoose = require("mongoose");

require("dotenv").config({
  path: path.join(__dirname, "..", ".env"),
});

const cloudinary = require("../config/cloudinaryConfig");

const {
  searchableText,
} = require("./processMediaCleanupJobs");

const {
  parsePhoto,
  checkAsset,
} = require("./verifyMediaCleanupJobs");

const FOLDER = "profile_pictures";
const EXPECTED_DB = "test";
const DAY = 24 * 60 * 60 * 1000;

async function main() {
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
    cloudinary.config().cloud_name !== cloudName
  ) {
    throw new Error("Invalid configuration");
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
  console.log("MODE: DRY RUN");

  // ==========================================
  // 1. CLOUDINARY INVENTAR
  // ==========================================

  const assets = [];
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

    if (!Array.isArray(page.resources)) {
      throw new Error("Invalid Cloudinary response");
    }

    assets.push(...page.resources);

    cursor = page.next_cursor;

    if (cursor) {
      if (seenCursors.has(cursor)) {
        throw new Error("Repeated cursor");
      }

      seenCursors.add(cursor);
    }

  } while (cursor);

  const images = assets.filter(
    (asset) =>
      asset.resource_type === "image" &&
      asset.type === "upload"
  );

  console.log("Profilne slike:", images.length);

  // ==========================================
  // 2. IDENTIFIKACIJA FOTOGRAFIJA
  // ==========================================

  const records = images.map((asset) => {
    const photo = parsePhoto(
      asset.secure_url,
      cloudName
    );

    return {
      asset,
      photo,
      cloudStatus: photo
        ? checkAsset(photo, asset)
        : "NEPOZNAT_FORMAT",

      references: new Set(),
    };
  });

  // ==========================================
  // 3. PROVERA SVIH APLIKACIONIH KOLEKCIJA
  // ==========================================

  const collections = await db
    .listCollections({}, { nameOnly: true })
    .toArray();

  if (
    !collections.some((c) => c.name === "users")
  ) {
    throw new Error("Missing users collection");
  }

  const scannedCollections = [];
  let scannedDocuments = 0;

  for (const { name } of collections) {
    if (
      name === "mediaCleanupJobs" ||
      name.startsWith("system.")
    ) {
      continue;
    }

    console.log("Proveravam:", name);

    scannedCollections.push(name);

    for await (
      const doc of db
        .collection(name)
        .find({})
        .batchSize(100)
    ) {
      scannedDocuments++;

      const value = searchableText(doc);

      for (const record of records) {
        const photoId =
          record.photo?.photoId;

        const assetId =
          typeof record.asset.asset_id === "string"
            ? record.asset.asset_id.toLowerCase()
            : null;

        if (
          (photoId && value.includes(photoId)) ||
          (assetId && value.includes(assetId))
        ) {
          record.references.add(name);
        }
      }
    }
  }

  // ==========================================
  // 4. KLASIFIKACIJA
  // ==========================================

  const now = Date.now();

  const results = records.map((record) => {
    const { asset, photo, references } = record;

    const createdAt = Date.parse(
      asset.created_at
    );

    let status;

    if (references.size > 0) {
      status = "U_UPOTREBI";

    } else if (
      record.cloudStatus !== "POTVRDJEN"
    ) {
      status = "POTREBNA_PROVERA";

    } else if (
      !Number.isFinite(createdAt) ||
      createdAt > now
    ) {
      status = "NEVALIDAN_DATUM";

    } else if (now - createdAt < DAY) {
      status = "MLADJA_OD_24H";

    } else {
      status = "KANDIDAT_ZA_PROVERU";
    }

    return {
      assetId: asset.asset_id,
      publicId: asset.public_id,
      version: asset.version,
      format: asset.format,
      imageUrl: asset.secure_url,
      createdAt: asset.created_at,
      bytes: Number(asset.bytes) || 0,
      cloudStatus: record.cloudStatus,
      references: [...references],
      status,
    };
  });

  const candidates = results.filter(
    (item) =>
      item.status === "KANDIDAT_ZA_PROVERU"
  );

  const candidateBytes = candidates.reduce(
    (sum, item) => sum + item.bytes,
    0
  );

  // ==========================================
  // 5. REZULTATI
  // ==========================================

  const summary = {
    ukupnoFajlova: assets.length,
    profilneSlike: images.length,

    uUpotrebi: results.filter(
      (r) => r.status === "U_UPOTREBI"
    ).length,

    kandidatiZaProveru: candidates.length,

    mladjeOd24h: results.filter(
      (r) => r.status === "MLADJA_OD_24H"
    ).length,

    potrebnaDodatnaProvera: results.filter(
      (r) =>
        r.status === "POTREBNA_PROVERA" ||
        r.status === "NEVALIDAN_DATUM"
    ).length,

    pregledaneKolekcije:
      scannedCollections.length,

    pregledaniDokumenti:
      scannedDocuments,

    MBKandidata:
      (candidateBytes / 1000000).toFixed(2),
  };

  console.table(summary);

  // ==========================================
  // 6. LOKALNI JSON IZVESTAJ
  // ==========================================

  const report = {
    generatedAt: new Date().toISOString(),
    mode: "DRY_RUN",
    database: db.databaseName,
    cloudName,
    scannedCollections,
    summary,
    candidates,
    results,
  };

  const reportPath = path.join(
    __dirname,
    "orphanCloudinaryReport.json"
  );

  fs.writeFileSync(
    reportPath,
    JSON.stringify(report, null, 2),
    {
      encoding: "utf8",
      flag: "wx",
    }
  );

  console.log("Izvestaj:", reportPath);

  console.log(
    "DRY RUN: nijedna fotografija nije obrisana."
  );

  console.log(
    "Kandidati nisu automatski odobreni za brisanje."
  );
}

main()
  .catch((error) => {
    console.error(
      "STOP - provera nije uspela:",
      error.name,
      error.message
    );

    process.exitCode = 1;
  })
  .finally(async () => {
    await mongoose.disconnect();
  });
