// scripts/executeMediaCleanupJobs.js
// Default: DRY RUN. Execute only with ALL writers stopped.
// Never run this as a cron job in its current form.

const path = require("path");
const crypto = require("crypto");

const {
  getStatus,
  searchableText,
} = require("./processMediaCleanupJobs");

const {
  parsePhoto,
  checkAsset,
} = require("./verifyMediaCleanupJobs");

const REASONS = new Set([
  "profile_photo_deleted",
  "profile_photo_replaced",
  "account_deleted",
]);

function readArgs(args) {
  const result = {};

  for (const arg of args) {
    if (
      arg === "--execute" ||
      arg === "--maintenance-confirmed"
    ) {
      if (result[arg]) {
        throw new Error("Duplicate flag");
      }

      result[arg] = true;

    } else if (
      /^--(job|asset)=[a-f0-9]+$/i.test(arg)
    ) {
      const [key, value] = arg.split("=");

      if (result[key]) {
        throw new Error("Duplicate parameter");
      }

      result[key] = value;

    } else {
      throw new Error("Unknown parameter");
    }
  }

  if (
    result["--job"] &&
    !/^[a-f0-9]{64}$/.test(result["--job"])
  ) {
    throw new Error("Invalid job ID");
  }

  if (
    result["--execute"] &&
    (
      !result["--job"] ||
      !result["--asset"] ||
      !result["--maintenance-confirmed"]
    )
  ) {
    throw new Error(
      "Execution requires job ID, asset ID and maintenance confirmation"
    );
  }

  return result;
}

function fingerprintMatches(job) {
  return (
    typeof job.imageUrl === "string" &&
    crypto
      .createHash("sha256")
      .update(job.imageUrl)
      .digest("hex") === job._id
  );
}

async function referenceScan(db, photo, assetId) {
  const refs = new Set();

  const collections = await db
    .listCollections({}, { nameOnly: true })
    .toArray();

  if (
    !collections.some((c) => c.name === "users")
  ) {
    throw new Error("Missing users collection");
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

      if (
        value.includes(photo.photoId) ||
        value.includes(assetId.toLowerCase())
      ) {
        refs.add(name);
      }
    }
  }

  return refs;
}

async function main() {
  const args = readArgs(process.argv.slice(2));

  const execute = !!args["--execute"];

  console.log(
    "MODE:",
    execute ? "EXECUTE - ONE ASSET" : "DRY RUN"
  );

  require("dotenv").config({
    path: path.join(__dirname, "..", ".env"),
  });

  const mongoose = require("mongoose");

const cloudinary = require("cloudinary-cleanup").v2;

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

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
    throw new Error("Invalid configuration");
  }

  try {
    await mongoose.connect(uris[0], {
      autoIndex: false,
      autoCreate: false,
      serverSelectionTimeoutMS: 15000,
    });

    const db = mongoose.connection.db;

    if (db.databaseName !== "test") {
      throw new Error("Wrong database");
    }

    const queue =
      db.collection("mediaCleanupJobs");

    const query = { status: "pending" };

    if (args["--job"]) {
      query._id = args["--job"];
    }

    const job = await queue.findOne(query, {
      sort: { notBefore: 1, _id: 1 },
    });

    if (!job) {
      console.log(
        "Nema odgovarajuceg pending kandidata."
      );
      return;
    }

    if (
      !REASONS.has(job.reason) ||
      !fingerprintMatches(job)
    ) {
      throw new Error(
        "Unknown reason or invalid fingerprint"
      );
    }

    const photo = parsePhoto(
      job.imageUrl,
      cloudName
    );

    if (!photo) {
      throw new Error("Invalid photo URL");
    }

    const asset = await cloudinary.api.resource(
      photo.publicId,
      {
        resource_type: "image",
        type: "upload",
      }
    );

    const cloudStatus = checkAsset(photo, asset);

    if (cloudStatus !== "POTVRDJEN") {
      console.log(
        "STOP - Cloudinary:",
        cloudStatus
      );
      return;
    }

    job.photoId = photo.photoId;

    job.references = await referenceScan(
      db,
      photo,
      asset.asset_id
    );

    const status = getStatus(job, Date.now());

    console.table([
      {
        jobId: job._id,
        assetId: asset.asset_id,
        razlog: job.reason,
        status,
        reference:
          [...job.references].join(", ") || "-",
        KB: (asset.bytes / 1024).toFixed(1),
        notBefore: job.notBefore,
      },
    ]);

    // ========== DRY RUN ==========

    if (!execute) {
      console.log(
        "DRY RUN - nista nije obrisano niti promenjeno."
      );
      return;
    }

    // ========== EXECUTE PROVERE ==========

    if (
      status !== "KANDIDAT_ZA_PROVERU" ||
      args["--asset"] !== asset.asset_id
    ) {
      console.log(
        "STOP - kandidat nije podoban ili asset ID ne odgovara."
      );
      return;
    }

    if (
      typeof cloudinary.api.delete_resources_by_asset_ids !==
        "function" ||
      typeof cloudinary.api.resource_by_asset_id !==
        "function"
    ) {
      throw new Error(
        "SDK does not support asset ID operations"
      );
    }

    // Atomska rezervacija zapisa.
    // Ne zakljucava celu aplikaciju niti Cloudinary.

    const token = crypto.randomUUID();

    const claimed = await queue.updateOne(
      {
        _id: job._id,
        status: "pending",
        imageUrl: job.imageUrl,
        reason: job.reason,
        updatedAt: job.updatedAt,
        notBefore: job.notBefore,
      },
      {
        $set: {
          status: "processing",
          cleanupToken: token,
          processingAt: new Date(),
        },
      }
    );

    if (claimed.modifiedCount !== 1) {
      throw new Error("Job changed");
    }

    const owner = {
      _id: job._id,
      status: "processing",
      cleanupToken: token,
    };

    try {
      // Zavrsna provera svih referenci.

      job.references = await referenceScan(
        db,
        photo,
        asset.asset_id
      );

      if (
        getStatus(job, Date.now()) !==
        "KANDIDAT_ZA_PROVERU"
      ) {
        throw new Error(
          "Final reference check failed"
        );
      }

      const latest =
        await cloudinary.api.resource_by_asset_id(
          asset.asset_id
        );

      if (
        latest.asset_id !== asset.asset_id ||
        checkAsset(photo, latest) !== "POTVRDJEN"
      ) {
        throw new Error(
          "Final asset check failed"
        );
      }

      if (!(await queue.findOne(owner))) {
        throw new Error("Claim lost");
      }

      // ========== CLOUDINARY DELETE ==========

      const result =
        await cloudinary.api.delete_resources_by_asset_ids(
          [asset.asset_id],
          { invalidate: true }
        );

      const deleted = result?.deleted || {};

      const confirmed =
        Object.keys(deleted).length === 1 &&
        (
          deleted[asset.asset_id] === "deleted" ||
          deleted[photo.publicId] === "deleted"
        );

      if (!confirmed) {
        throw new Error(
          "Unclear delete response"
        );
      }

      // Potvrdi da fajl vise ne postoji.

      let missing = false;

      try {
        await cloudinary.api.resource_by_asset_id(
          asset.asset_id
        );

      } catch (e) {
        if (
          Number(
            e.http_code ?? e.error?.http_code
          ) === 404
        ) {
          missing = true;
        } else {
          throw e;
        }
      }

      if (!missing) {
        throw new Error("Asset still exists");
      }

      const done = await queue.updateOne(
        owner,
        {
          $set: {
            status: "deleted",
            deletedAt: new Date(),
            assetId: asset.asset_id,
          },
          $unset: {
            cleanupToken: "",
          },
        }
      );

      if (done.modifiedCount !== 1) {
        throw new Error(
          "Could not record result"
        );
      }

      console.log(
        "DELETE CONFIRMED - jedan fajl obrisan."
      );

    } catch (e) {
      // Ne ponavljati automatski neizvesno brisanje.

      await queue.updateOne(owner, {
        $set: {
          status: "needs_review",
          reviewAt: new Date(),
        },
        $unset: {
          cleanupToken: "",
        },
      });

      console.error(
        "STOP - potrebna rucna provera; ne ponavljaj EXECUTE."
      );

      process.exitCode = 1;
    }

  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) {
  main().catch(() => {
    console.error(
      "STOP - provera nije uspela. Nije odobren nastavak."
    );

    process.exitCode = 1;
  });
}

module.exports = {
  readArgs,
  fingerprintMatches,
};