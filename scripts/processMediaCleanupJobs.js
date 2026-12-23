// scripts/processMediaCleanupJobs.js

// DRY RUN ONLY:
// Bez pisanja u MongoDB i bez Cloudinary brisanja.

const path = require("path");

const DAY = 24 * 60 * 60 * 1000;
const LIMIT = 100;
const EXPECTED_DB = "test";

function getPhotoId(value, cloudName) {
  if (typeof value !== "string") return null;

  try {
    const url = new URL(value);

    if (
      url.origin !== "https://res.cloudinary.com" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    ) {
      return null;
    }

    const prefix =
      "/" + cloudName + "/image/upload/";

    if (!url.pathname.startsWith(prefix)) {
      return null;
    }

    const match = url.pathname
      .slice(prefix.length)
      .match(
        /^v\d+\/profile_pictures\/([A-Za-z0-9_-]+)\.(jpg|jpeg|png|webp|gif|avif|heic)$/i
      );

    return match ? match[1].toLowerCase() : null;

  } catch {
    return null;
  }
}

function searchableText(doc) {
  let value = JSON.stringify(doc).toLowerCase();
  const raw = value;

  // Prepoznaje i URL-enkodirane reference.
  for (let i = 0; i < 2; i++) {
    value = value.replace(
      /%([0-9a-f]{2})/gi,
      (_, hex) =>
        String.fromCharCode(parseInt(hex, 16))
    );
  }

  return raw + " " + value.toLowerCase();
}

function getStatus(job, now) {
  if (!job.photoId) {
    return "NEPOZNAT_FORMAT";
  }

  if (job.references.size) {
    return "U_UPOTREBI";
  }

  if (
    !(job.notBefore instanceof Date) ||
    !(job.updatedAt instanceof Date) ||
    !Number.isFinite(job.notBefore.getTime()) ||
    !Number.isFinite(job.updatedAt.getTime())
  ) {
    return "NEVALIDAN_DATUM";
  }

  if (
    now <
    Math.max(
      job.notBefore.getTime(),
      job.updatedAt.getTime() + DAY
    )
  ) {
    return "CEKA_24H";
  }

  return "KANDIDAT_ZA_PROVERU";
}

async function main() {
  require("dotenv").config({
    path: path.join(__dirname, "..", ".env"),
  });

  const mongoose = require("mongoose");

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

  if (uris.length !== 1 || !cloudName) {
    console.error(
      "Proveri MongoDB URI i CLOUDINARY_CLOUD_NAME u .env."
    );

    throw new Error("Nejasna konfiguracija.");
  }

  try {
    await mongoose.connect(uris[0], {
      autoIndex: false,
      autoCreate: false,
      serverSelectionTimeoutMS: 15000,
    });

    const db = mongoose.connection.db;

    if (db.databaseName !== EXPECTED_DB) {
      console.error(
        "Pogresna baza. Ocekivana baza: test."
      );

      throw new Error("Pogresna baza.");
    }

    console.log("Baza:", db.databaseName);

    const jobsCollection =
      db.collection("mediaCleanupJobs");

    const total =
      await jobsCollection.countDocuments({
        status: "pending",
      });

    const jobs = (
      await jobsCollection
        .find({ status: "pending" })
        .sort({
          notBefore: 1,
          _id: 1,
        })
        .limit(LIMIT)
        .toArray()
    ).map((job) => ({
      ...job,
      photoId: getPhotoId(
        job.imageUrl,
        cloudName
      ),
      references: new Set(),
    }));

    const collections = (
      await db
        .listCollections(
          {},
          { nameOnly: true }
        )
        .toArray()
    ).map((c) => c.name);

    if (!collections.includes("users")) {
      throw new Error(
        "Kolekcija users nije pronadjena."
      );
    }

    // Proverava sve dostupne aplikacione kolekcije,
    // osim same evidencije kandidata.

    for (const name of collections) {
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
            job.photoId &&
            value.includes(job.photoId)
          ) {
            job.references.add(name);
          }
        }
      }
    }

    const now = Date.now();

    const rows = jobs.map((job) => ({
      jobId: String(job._id).slice(0, 12),
      razlog: job.reason,
      status: getStatus(job, now),
      reference:
        [...job.references].join(", ") || "-",
    }));

    console.table(rows);

    console.log("Pending ukupno:", total);
    console.log("Pregledano:", jobs.length);

    console.log(
      "Preostalo van ovog pregleda:",
      Math.max(0, total - jobs.length)
    );

    console.log(
      "DRY RUN zavrsen. Nista nije obrisano niti promenjeno."
    );

    console.log(
      "Kandidati nisu potvrda da je fizicko brisanje bezbedno."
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
  getPhotoId,
  searchableText,
  getStatus,
};