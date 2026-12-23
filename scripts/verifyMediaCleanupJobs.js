// scripts/verifyMediaCleanupJobs.js
// DRY RUN: MongoDB i Cloudinary samo za citanje.

const path = require("path");

const {
  getStatus,
  searchableText,
} = require("./processMediaCleanupJobs");

const LIMIT = 20;

function parsePhoto(value, cloudName) {
  if (typeof value !== "string") return null;

  try {
    const url = new URL(value);

    const prefix =
      "/" + cloudName + "/image/upload/";

    if (
      url.origin !== "https://res.cloudinary.com" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !url.pathname.startsWith(prefix)
    ) {
      return null;
    }

    const match = url.pathname
      .slice(prefix.length)
      .match(
        /^v([0-9]+)\/profile_pictures\/([A-Za-z0-9_-]+)\.(jpg|jpeg|png|webp|gif|avif|heic)$/
      );

    if (!match) return null;

    return {
      publicId: "profile_pictures/" + match[2],
      photoId: match[2].toLowerCase(),
      version: match[1],
      format: match[3],
    };

  } catch {
    return null;
  }
}

function checkAsset(photo, asset) {
  if (
    asset.public_id !== photo.publicId ||
    asset.resource_type !== "image" ||
    asset.type !== "upload" ||
    String(asset.version) !== photo.version ||
    asset.format !== photo.format ||
    typeof asset.asset_id !== "string" ||
    !asset.asset_id ||
    !Number.isSafeInteger(asset.bytes) ||
    asset.bytes <= 0
  ) {
    return "NEPODUDARANJE";
  }

  const folder =
    asset.asset_folder ?? asset.folder;

  if (folder == null) {
    return "FOLDER_NEPOTVRDJEN";
  }

  if (folder !== "profile_pictures") {
    return "DRUGI_FOLDER";
  }

  return "POTVRDJEN";
}

async function main() {
  require("dotenv").config({
    path: path.join(__dirname, "..", ".env"),
  });

  const mongoose = require("mongoose");

  const cloudinary = require(
    "../config/cloudinaryConfig"
  );

  const cloudName =
    process.env.CLOUDINARY_CLOUD_NAME;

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

  if (
    uris.length !== 1 ||
    !cloudName ||
    cloudinary.config().cloud_name !== cloudName
  ) {
    throw new Error("Proveri .env konfiguraciju.");
  }

  try {
    await mongoose.connect(uris[0], {
      autoIndex: false,
      autoCreate: false,
      serverSelectionTimeoutMS: 15000,
    });

    const db = mongoose.connection.db;

    if (db.databaseName !== "test") {
      throw new Error("Ocekivana baza: test.");
    }

    console.log("Baza:", db.databaseName);

    const queue =
      db.collection("mediaCleanupJobs");

    const total = await queue.countDocuments({
      status: "pending",
    });

    const jobs = await queue
      .find({ status: "pending" })
      .sort({ notBefore: 1, _id: 1 })
      .limit(LIMIT)
      .toArray();

    // ========== CLOUDINARY PROVERA ==========

    for (const job of jobs) {
      job.photo = parsePhoto(
        job.imageUrl,
        cloudName
      );

      job.photoId = job.photo?.photoId;
      job.references = new Set();
      job.cloudStatus = "NEPOZNAT_FORMAT";
      job.bytes = null;

      if (!job.photo) continue;

      try {
        const asset = await cloudinary.api.resource(
          job.photo.publicId,
          {
            resource_type: "image",
            type: "upload",
          }
        );

        job.cloudStatus = checkAsset(
          job.photo,
          asset
        );

        if (job.cloudStatus === "POTVRDJEN") {
          job.bytes = asset.bytes;
          job.assetId =
            asset.asset_id.toLowerCase();
        }

      } catch (err) {
        const code =
          err.http_code ?? err.error?.http_code;

        job.cloudStatus =
          Number(code) === 404
            ? "NIJE_PRONADJEN"
            : "API_GRESKA";
      }
    }

    // ========== MONGODB PROVERA ==========

    const collections = await db
      .listCollections({}, { nameOnly: true })
      .toArray();

    if (
      !collections.some((c) => c.name === "users")
    ) {
      throw new Error(
        "Kolekcija users nije pronadjena."
      );
    }

    for (const { name } of collections) {
      if (
        name === "mediaCleanupJobs" ||
        name.startsWith("system.")
      ) {
        continue;
      }

      for await (
        const doc of db
          .collection(name)
          .find({})
          .batchSize(100)
      ) {
        const value = searchableText(doc);

        for (const job of jobs) {
          if (
            (job.photoId &&
              value.includes(job.photoId)) ||
            (job.assetId &&
              value.includes(job.assetId))
          ) {
            job.references.add(name);
          }
        }
      }
    }

    // ========== REZULTATI ==========

    const now = Date.now();

    const rows = jobs.map((job) => ({
      jobId: String(job._id).slice(0, 12),

      razlog: job.reason,

      baza: getStatus(job, now),

      cloudinary: job.cloudStatus,

      reference:
        [...job.references].join(", ") || "-",

      KB:
        job.bytes === null
          ? "-"
          : (job.bytes / 1024).toFixed(1),
    }));

    console.table(rows);

    console.log("Pending ukupno:", total);
    console.log("Pregledano:", jobs.length);

    console.log(
      "Preostalo van pregleda:",
      Math.max(0, total - jobs.length)
    );

    const verified = new Map();

    for (const job of jobs) {
      if (
        job.cloudStatus === "POTVRDJEN" &&
        !job.references.size
      ) {
        verified.set(job.assetId, job.bytes);
      }
    }

    const bytes = [...verified.values()]
      .reduce((sum, n) => sum + n, 0);

    console.log(
      "Potvrdjeni fajlovi bez pronadjenih referenci:",
      verified.size
    );

    console.log(
      "Velicina originala u MB:",
      (bytes / 1024 / 1024).toFixed(2)
    );

    console.log(
      "DRY RUN: nista nije obrisano niti promenjeno."
    );

    console.log(
      "Rezultat nije odobrenje za fizicko brisanje."
    );

  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(
      "Provera zaustavljena:",
      error.name
    );

    process.exitCode = 1;
  });
}

module.exports = {
  parsePhoto,
  checkAsset,
};