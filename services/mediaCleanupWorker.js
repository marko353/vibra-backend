const crypto = require("crypto");
const User = require("../models/User");

const {
  acquireCleanupGate,
  releaseCleanupGate,
} = require("./mediaWriteGate");

const {
  getStatus,
  searchableText,
} = require("../scripts/processMediaCleanupJobs");

const {
  parsePhoto,
  checkAsset,
} = require("../scripts/verifyMediaCleanupJobs");

const DAY = 24 * 60 * 60 * 1000;
const INTERVAL = 60 * 60 * 1000;
const BATCH_SIZE = 5;

const REASONS = new Set([
  "profile_photo_deleted",
  "profile_photo_replaced",
  "account_deleted",
]);

let started = false;
let running = false;

// ==================================================
// CLOUDINARY
// ==================================================

function getCloudinary() {
  const cloudinary = require("cloudinary-cleanup").v2;

  const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
  const apiKey = process.env.CLOUDINARY_API_KEY;
  const apiSecret = process.env.CLOUDINARY_API_SECRET;

  if (!cloudName || !apiKey || !apiSecret) {
    throw new Error("Missing Cloudinary configuration");
  }

  cloudinary.config({
    cloud_name: cloudName,
    api_key: apiKey,
    api_secret: apiSecret,
  });

  if (
    typeof cloudinary.api.resource_by_asset_id !== "function" ||
    typeof cloudinary.api.delete_resources_by_asset_ids !== "function"
  ) {
    throw new Error("Unsupported Cloudinary SDK");
  }

  return cloudinary;
}

// ==================================================
// DATABASE
// ==================================================

function getDatabase() {
  if (
    User.db.readyState !== 1 ||
    !User.db.db ||
    User.db.name !== "test"
  ) {
    throw new Error("Invalid database connection");
  }

  return User.db.db;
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

function jobFilter(job) {
  return {
    _id: job._id,
    imageUrl: job.imageUrl,
    reason: job.reason,
    status: "pending",
    updatedAt: job.updatedAt,
    notBefore: job.notBefore,
  };
}

// ==================================================
// CHECK ALL REFERENCES
// ==================================================

async function referenceScan(db, photo, assetId) {
  const references = new Set();

  const collections = await db
    .listCollections({}, { nameOnly: true })
    .toArray();

  if (!collections.some((c) => c.name === "users")) {
    throw new Error("Missing users collection");
  }

  for (const { name } of collections) {
    if (
      name === "mediaCleanupJobs" ||
      name === "mediaWriteGate" ||
      name.startsWith("system.")
    ) {
      continue;
    }

    const cursor = db
      .collection(name)
      .find({}, { readPreference: "primary" })
      .batchSize(100);

    for await (const doc of cursor) {
      const value = searchableText(doc);

      if (
        value.includes(photo.photoId) ||
        value.includes(assetId.toLowerCase())
      ) {
        references.add(name);
      }
    }
  }

  return references;
}

// ==================================================
// ERROR HELPERS
// ==================================================

function isNotFound(error) {
  return Number(
    error?.http_code ??
    error?.error?.http_code
  ) === 404;
}

async function markForReview(queue, filter, reason) {
  await queue.updateOne(
    filter,
    {
      $set: {
        status: "needs_review",
        reviewAt: new Date(),
        reviewReason: reason,
      },

      $unset: {
        cleanupToken: "",
      },
    }
  );
}

// ==================================================
// PROCESS ONE CLEANUP JOB
// ==================================================

async function processJob(
  db,
  cloudinary,
  candidate,
  execute
) {
  const queue = db.collection("mediaCleanupJobs");
  let gateToken = null;
  let owner = null;

  let deletionStarted = false;
  let deletionConfirmed = false;

  try {
    // Ne blokiramo izmene korisnika u DRY RUN režimu.
    if (execute) {
      gateToken = await acquireCleanupGate();

      if (!gateToken) {
        console.log("[MEDIA CLEANUP] Media operation active");
        return "busy";
      }
    }

    const job = await queue.findOne({
      _id: candidate._id,
      status: "pending",
    }, {
      readPreference: "primary",
    });

    if (!job) {
      return "skipped";
    }

    const jobId = String(job._id).slice(0, 12);

    // ========== CHECK JOB ==========

    if (
      !REASONS.has(job.reason) ||
      !fingerprintMatches(job)
    ) {
      console.log("[MEDIA CLEANUP] Invalid job", {
        jobId,
      });

      if (execute) {
        await markForReview(
          queue,
          jobFilter(job),
          "invalid_job"
        );
      }

      return "skipped";
    }

    const photo = parsePhoto(
      job.imageUrl,
      process.env.CLOUDINARY_CLOUD_NAME
    );

    if (!photo) {
      if (execute) {
        await markForReview(
          queue,
          jobFilter(job),
          "invalid_photo_url"
        );
      }

      return "skipped";
    }

    job.photoId = photo.photoId;
    job.references = new Set();

    if (
      getStatus(job, Date.now()) !==
      "KANDIDAT_ZA_PROVERU"
    ) {
      return "skipped";
    }

    // ========== CHECK CLOUDINARY ASSET ==========

    let asset;

    try {
      asset = await cloudinary.api.resource(
        photo.publicId,
        {
          resource_type: "image",
          type: "upload",
        }
      );
    } catch (error) {
      if (isNotFound(error)) {
        if (execute) {
          await markForReview(
            queue,
            jobFilter(job),
            "asset_not_found"
          );
        }

        console.log("[MEDIA CLEANUP] Asset not found", {
          jobId,
        });

        return "skipped";
      }

      throw error;
    }

    if (
      checkAsset(photo, asset) !== "POTVRDJEN"
    ) {
      if (execute) {
        await markForReview(
          queue,
          jobFilter(job),
          "asset_mismatch"
        );
      }

      return "skipped";
    }

    // ========== CHECK REFERENCES ==========

    job.references = await referenceScan(
      db,
      photo,
      asset.asset_id
    );

    const status = getStatus(job, Date.now());

    if (status === "U_UPOTREBI") {
      console.log("[MEDIA CLEANUP] Photo still referenced", {
        jobId,
        collections: [...job.references],
      });

      if (execute) {
        await queue.updateOne(
          jobFilter(job),
          {
            $set: {
              lastCheckedAt: new Date(),
              nextCheckAt: new Date(Date.now() + DAY),
            },
          }
        );
      }

      return "protected";
    }

    if (status !== "KANDIDAT_ZA_PROVERU") {
      return "skipped";
    }

    // ========== DRY RUN ==========

    if (!execute) {
      console.log("[MEDIA CLEANUP] DRY RUN candidate", {
        jobId,
        reason: job.reason,
        KB: (asset.bytes / 1024).toFixed(1),
      });

      return "candidate";
    }

    // ========== CLAIM JOB ==========

    const token = crypto.randomUUID();

    const claimed = await queue.updateOne(
      jobFilter(job),
      {
        $set: {
          status: "processing",
          cleanupToken: token,
          processingAt: new Date(),
        },
      }
    );

    if (claimed.modifiedCount !== 1) {
      return "skipped";
    }

    owner = {
      _id: job._id,
      status: "processing",
      cleanupToken: token,
    };

    // ========== FINAL ASSET CHECK ==========

    const latest =
      await cloudinary.api.resource_by_asset_id(
        asset.asset_id
      );

    if (
      latest.asset_id !== asset.asset_id ||
      checkAsset(photo, latest) !== "POTVRDJEN"
    ) {
      throw new Error("Final asset check failed");
    }

    // ========== FINAL REFERENCE CHECK ==========

    job.references = await referenceScan(
      db,
      photo,
      asset.asset_id
    );

    if (
      getStatus(job, Date.now()) !==
      "KANDIDAT_ZA_PROVERU"
    ) {
      await queue.updateOne(
        owner,
        {
          $set: {
            status: "pending",
            nextCheckAt: new Date(Date.now() + DAY),
          },

          $unset: {
            cleanupToken: "",
            processingAt: "",
          },
        }
      );

      owner = null;

      return "protected";
    }

    const gate = await db
      .collection("mediaWriteGate")
      .findOne({
        _id: "profile-media-v1",
        cleanupToken: gateToken,
        writers: { $size: 0 },
      }, {
        readPreference: "primary",
      });

    if (!gate) {
      throw new Error("Cleanup gate lost");
    }

    if (!(await queue.findOne(owner, {
      readPreference: "primary",
    }))) {
      throw new Error("Cleanup job ownership lost");
    }

    // ========== PHYSICAL DELETE ==========

    deletionStarted = true;

    const result =
      await cloudinary.api.delete_resources_by_asset_ids(
        [asset.asset_id],
        { invalidate: true }
      );

    const deleted = result?.deleted || {};

    const confirmed =
      result?.partial !== true &&
      Object.keys(deleted).length === 1 &&
      (
        deleted[asset.asset_id] === "deleted" ||
        deleted[photo.publicId] === "deleted"
      );

    if (!confirmed) {
      throw new Error("Unclear Cloudinary delete result");
    }

    // ========== CONFIRM ASSET IS GONE ==========

    let missing = false;

    try {
      await cloudinary.api.resource_by_asset_id(
        asset.asset_id
      );
    } catch (error) {
      if (isNotFound(error)) {
        missing = true;
      } else {
        throw error;
      }
    }

    if (!missing) {
      throw new Error("Asset still exists");
    }

    const completed = await queue.updateOne(
      owner,
      {
        $set: {
          status: "deleted",
          assetId: asset.asset_id,
          deletedAt: new Date(),
          deletedBytes: asset.bytes,
        },

        $unset: {
          cleanupToken: "",
          processingAt: "",
          nextCheckAt: "",
        },
      }
    );

    if (completed.modifiedCount !== 1) {
      throw new Error("Could not save cleanup result");
    }

    deletionConfirmed = true;

    console.log("[MEDIA CLEANUP] DELETE CONFIRMED", {
      jobId,
      KB: (asset.bytes / 1024).toFixed(1),
    });

    return "deleted";

  } catch (error) {
    if (execute && owner && !deletionConfirmed) {
      try {
        await markForReview(
          queue,
          owner,
          "cleanup_failed"
        );
      } catch (reviewError) {
        console.error(
          "[MEDIA CLEANUP] Review state failed",
          reviewError.name
        );
      }
    }

    console.error("[MEDIA CLEANUP] Job failed", {
      name: error.name,
    });

    throw error;

  } finally {
    if (gateToken) {
      if (!deletionStarted || deletionConfirmed) {
        await releaseCleanupGate(gateToken);
      } else {
        console.error(
          "[MEDIA CLEANUP] Unconfirmed deletion. " +
          "Gate retained for manual review."
        );
      }
    }
  }
}

// ==================================================
// CLEANUP CYCLE
// ==================================================

async function runMediaCleanup() {
  if (running) return;

  running = true;

  try {
    const db = getDatabase();
    const queue = db.collection("mediaCleanupJobs");

    const execute =
      process.env.MEDIA_CLEANUP_EXECUTE === "true";

    const now = new Date();

    const jobs = await queue
      .find({
        status: "pending",

        reason: {
          $in: [...REASONS],
        },

        notBefore: {
          $lte: now,
        },

        updatedAt: {
          $lte: new Date(now.getTime() - DAY),
        },

        $or: [
          { nextCheckAt: { $exists: false } },
          { nextCheckAt: { $lte: now } },
        ],
      })
      .sort({
        notBefore: 1,
        _id: 1,
      })
      .limit(BATCH_SIZE)
      .toArray();

    if (!jobs.length) {
      const pending = await queue.countDocuments({
        status: "pending",
      });

      console.log("[MEDIA CLEANUP] No eligible jobs", {
        pending,
      });

      return;
    }

    const cloudinary = getCloudinary();

    let deleted = 0;

    for (const job of jobs) {
      const result = await processJob(
        db,
        cloudinary,
        job,
        execute
      );

      if (result === "busy") break;

      if (result === "deleted") {
        deleted++;
      }
    }

    console.log("[MEDIA CLEANUP] Cycle completed", {
      mode: execute ? "EXECUTE" : "DRY RUN",
      selected: jobs.length,
      deleted,
    });

  } catch (error) {
    console.error("[MEDIA CLEANUP] Cycle failed", {
      name: error.name,
    });
  } finally {
    running = false;
  }
}

// ==================================================
// START WORKER
// ==================================================

function startMediaCleanupWorker() {
  if (started) return;

  if (
    process.env.MEDIA_CLEANUP_ENABLED !== "true"
  ) {
    console.log("[MEDIA CLEANUP] Worker disabled");
    return;
  }

  started = true;

  console.log("[MEDIA CLEANUP] Worker started", {
    mode:
      process.env.MEDIA_CLEANUP_EXECUTE === "true"
        ? "EXECUTE"
        : "DRY RUN",

    intervalMinutes: INTERVAL / 60000,
    batchSize: BATCH_SIZE,
  });

  void runMediaCleanup();

  const timer = setInterval(
    () => void runMediaCleanup(),
    INTERVAL
  );

  timer.unref?.();
}

module.exports = {
  startMediaCleanupWorker,
};