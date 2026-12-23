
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
const DAY = 24 * 60 * 60 * 1000;

const args = process.argv.slice(2);
const execute = args.includes("--execute");
const maintenance = args.includes(
  "--maintenance-confirmed"
);

const assetArg = args.find(
  (arg) => arg.startsWith("--asset=")
);

const requestedAsset = assetArg
  ? assetArg.slice("--asset=".length)
  : null;

async function findReferences(db, photo, assetId) {
  const collections = await db
    .listCollections({}, { nameOnly: true })
    .toArray();

  if (!collections.some((c) => c.name === "users")) {
    throw new Error("Missing users collection");
  }

  const references = new Set();

  for (const { name } of collections) {
    if (
      name === "mediaCleanupJobs" ||
      name.startsWith("system.")
    ) {
      continue;
    }

    for await (
      const doc of db.collection(name).find({})
    ) {
      const value = searchableText(doc);

      if (
        value.includes(photo.photoId.toLowerCase()) ||
        value.includes(assetId.toLowerCase())
      ) {
        references.add(name);
      }
    }
  }

  return [...references];
}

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
    !process.env.CLOUDINARY_API_KEY ||
    !process.env.CLOUDINARY_API_SECRET
  ) {
    throw new Error("Invalid configuration");
  }

  if (
    execute &&
    (!maintenance || !requestedAsset)
  ) {
    throw new Error(
      "Execute requires asset ID and maintenance confirmation"
    );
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

  const candidates = report.candidates
    .filter(
      (item) =>
        item.status === "KANDIDAT_ZA_PROVERU" &&
        typeof item.assetId === "string" &&
        /^[a-f0-9]{32}$/i.test(item.assetId)
    )
    .sort(
      (a, b) =>
        Date.parse(a.createdAt) -
        Date.parse(b.createdAt)
    );

  const candidate = requestedAsset
    ? candidates.find(
        (item) => item.assetId === requestedAsset
      )
    : candidates[0];

  if (!candidate) {
    throw new Error("Candidate not found");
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

  const photo = parsePhoto(
    candidate.imageUrl,
    cloudName
  );

  if (!photo) {
    throw new Error("Invalid photo URL");
  }

  const asset =
    await cloudinary.api.resource_by_asset_id(
      candidate.assetId
    );

  if (
    checkAsset(photo, asset) !== "POTVRDJEN" ||
    asset.asset_id !== candidate.assetId ||
    asset.public_id !== candidate.publicId ||
    String(asset.version) !==
      String(candidate.version)
  ) {
    throw new Error("Asset identity mismatch");
  }

  const createdAt = Date.parse(asset.created_at);

  if (
    !Number.isFinite(createdAt) ||
    Date.now() - createdAt < DAY
  ) {
    throw new Error("Asset age check failed");
  }

  const references = await findReferences(
    db,
    photo,
    candidate.assetId
  );

  console.table({
    assetId: candidate.assetId,
    publicId: asset.public_id,
    createdAt: asset.created_at,
    KB: (asset.bytes / 1000).toFixed(2),
    reference: references.length,
    status: references.length
      ? "U_UPOTREBI"
      : "KANDIDAT",
  });

  if (references.length) {
    console.log("Reference:", references);
    throw new Error("Asset is still referenced");
  }

  // Ne zaobilazimo postojece cleanup poslove.

  const jobs = db.collection("mediaCleanupJobs");

  for await (const job of jobs.find({})) {
    const value = searchableText(job);

    if (
      value.includes(photo.photoId.toLowerCase()) ||
      value.includes(
        candidate.assetId.toLowerCase()
      )
    ) {
      throw new Error(
        "Asset belongs to an existing cleanup job"
      );
    }
  }

  if (!execute) {
    console.log(
      "DRY RUN: fotografija nije obrisana."
    );
    return;
  }

  // Zavrsna provera neposredno pre brisanja.

  const finalAsset =
    await cloudinary.api.resource_by_asset_id(
      candidate.assetId
    );

  if (
    checkAsset(photo, finalAsset) !== "POTVRDJEN" ||
    finalAsset.asset_id !== candidate.assetId ||
    finalAsset.public_id !== candidate.publicId ||
    String(finalAsset.version) !==
      String(candidate.version)
  ) {
    throw new Error("Final asset check failed");
  }

  const finalReferences = await findReferences(
    db,
    photo,
    candidate.assetId
  );

  if (finalReferences.length) {
    throw new Error("New reference detected");
  }

  console.log("Brisem:", candidate.assetId);

  const result =
    await cloudinary.api.delete_resources_by_asset_ids(
      [candidate.assetId],
      {
        invalidate: true,
      }
    );

  console.log("Cloudinary rezultat:", result);

  const deleted = result?.deleted || {};

  if (
    deleted[candidate.assetId] !== "deleted" &&
    deleted[candidate.publicId] !== "deleted"
  ) {
    throw new Error(
      "Deletion not confirmed - inspect Cloudinary"
    );
  }

  let confirmed = false;

  try {
    await cloudinary.api.resource_by_asset_id(
      candidate.assetId
    );
  } catch (error) {
    if (
      Number(
        error.http_code ||
        error.error?.http_code
      ) === 404
    ) {
      confirmed = true;
    } else {
      throw error;
    }
  }

  if (!confirmed) {
    throw new Error(
      "Asset absence not confirmed"
    );
  }

  console.log(
    "SUCCESS: fotografija je fizicki obrisana."
  );

  console.log(
    "Potvrdjeno: Cloudinary API vraca 404."
  );
}

main()
  .catch((error) => {
    console.error(
      "STOP:",
      error.name,
      error.message
    );

    process.exitCode = 1;
  })
  .finally(async () => {
    await mongoose.disconnect();
  });
