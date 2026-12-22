// scripts/auditCloudinaryAssets.js
// DRY RUN: samo cita podatke. Ne brise i ne menja nista.

require("dotenv").config();

const mongoose = require("mongoose");
const cloudinary = require("../config/cloudinaryConfig");

const FOLDER = "profile_pictures";
const EXPECTED_DB = "test";

function urlKey(value) {
  if (typeof value !== "string") return null;

  try {
    const url = new URL(value);

    const prefix =
      "/" +
      process.env.CLOUDINARY_CLOUD_NAME +
      "/image/upload/";

    if (
      url.hostname !== "res.cloudinary.com" ||
      !url.pathname.startsWith(prefix)
    ) {
      return null;
    }

    return decodeURIComponent(
      url.pathname.slice(prefix.length)
    ).replace(/^v\d+\//, "");

  } catch {
    return null;
  }
}

async function main() {
  const uri =
    process.env.MONGO_URI ||
    process.env.MONGODB_URI;

  if (!uri) {
    throw new Error(
      "MongoDB URI nije konfigurisan."
    );
  }

  await mongoose.connect(uri, {
    autoIndex: false,
    autoCreate: false,
  });

  const db = mongoose.connection.db;

  if (db.databaseName !== EXPECTED_DB) {
    throw new Error(
      "Neocekivana baza. Provera zaustavljena."
    );
  }

  const users = await db.collection("users").find(
    {},
    {
      projection: {
        profilePictures: 1,
        avatar: 1,
        "verification.verifiedPhotoId": 1,
      },
    }
  ).toArray();

  const references = new Set();
  let unrecognized = 0;

  for (const user of users) {
    const urls = [
      ...(Array.isArray(user.profilePictures)
        ? user.profilePictures
        : []),
      user.avatar,
      user.verification?.verifiedPhotoId,
    ];

    for (const url of urls) {
      if (!url) continue;

      const key = urlKey(url);

      if (key) {
        references.add(key);
      } else {
        unrecognized++;
      }
    }
  }

  const assets = [];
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

    assets.push(...page.resources);
    cursor = page.next_cursor;

  } while (cursor);

  const images = assets.filter(
    (a) =>
      a.resource_type === "image" &&
      a.type === "upload"
  );

  const matched = new Set();

  let inUse = 0;
  let notFound = 0;
  let unknownAssets = 0;
  let candidateBytes = 0;

  for (const asset of images) {
    const key = urlKey(asset.secure_url);

    if (!key) {
      unknownAssets++;

    } else if (references.has(key)) {
      inUse++;
      matched.add(key);

    } else {
      notFound++;

      candidateBytes +=
        Number(asset.bytes) || 0;
    }
  }

  console.log("Baza:", db.databaseName);

  console.table({
    korisnici: users.length,

    jedinstveneReference: references.size,

    fajloviUFolderu: assets.length,

    profilneSlike: images.length,

    prepoznateSlikeUUpotrebi: inUse,

    bezReferenceUProverenimUserPoljima: notFound,

    neprepoznateReference: unrecognized,

    neprepoznatiFajlovi: unknownAssets,

    referenceVanRezultata:
      references.size - matched.size,

    MBKandidataZaProveru:
      (candidateBytes / 1000000).toFixed(2),
  });

  console.log(
    "DRY RUN zavrsen. Nista nije obrisano."
  );

  console.log(
    "Kandidati nisu automatski bezbedni za brisanje."
  );
}

main()
  .catch(() => {
    console.error(
      "Provera nije uspela. Proveri .env, naziv baze i Cloudinary SDK."
    );

    process.exitCode = 1;
  })
  .finally(async () => {
    await mongoose.disconnect();
  });