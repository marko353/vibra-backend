const User = require("../models/User");

const {
  getPhotoId,
  searchableText,
  getStatus,
} = require("../scripts/processMediaCleanupJobs");

const EXPECTED_DB = "test";
const INTERVAL_MS = 60 * 60 * 1000;
const BATCH_SIZE = 20;

let running = false;
let timer = null;

// ==================================================
// DRY RUN CLEANUP CHECK
// ==================================================

async function runMediaCleanupCheck() {
  if (running) return;

  running = true;

  try {
    if (User.db.readyState !== 1) {
      console.warn("[MEDIA CLEANUP] MongoDB unavailable");
      return;
    }

    const db = User.db.db;
    const cloudName = process.env.CLOUDINARY_CLOUD_NAME;

    if (
      !db ||
      db.databaseName !== EXPECTED_DB ||
      !cloudName
    ) {
      throw new Error("Invalid cleanup configuration");
    }

    const queue = db.collection("mediaCleanupJobs");

    const total = await queue.countDocuments({
      status: "pending",
    });

    if (total === 0) {
      console.log("[MEDIA CLEANUP] No pending jobs");
      return;
    }

    const jobs = (
      await queue
        .find({
          status: "pending",
          notBefore: { $lte: new Date() },
        })
        .sort({
          notBefore: 1,
          _id: 1,
        })
        .limit(BATCH_SIZE)
        .toArray()
    ).map((job) => ({
      ...job,
      photoId: getPhotoId(job.imageUrl, cloudName),
      references: new Set(),
    }));

    if (!jobs.length) {
      console.log("[MEDIA CLEANUP] Waiting for 24h", {
        pending: total,
      });

      return;
    }

    const collections = (
      await db
        .listCollections({}, { nameOnly: true })
        .toArray()
    ).map((c) => c.name);

    if (!collections.includes("users")) {
      throw new Error("Users collection missing");
    }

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
      reason: job.reason,
      status: getStatus(job, now),
      references: [...job.references].join(", ") || "-",
    }));

    console.table(rows);

    console.log("[MEDIA CLEANUP] DRY RUN completed", {
      pending: total,
      checked: jobs.length,
      candidates: rows.filter(
        (row) => row.status === "KANDIDAT_ZA_PROVERU"
      ).length,
      deleted: 0,
    });

  } catch (error) {
    console.error("[MEDIA CLEANUP] Check failed", {
      name: error.name,
      message: error.message,
    });

  } finally {
    running = false;
  }
}

// ==================================================
// START WORKER
// ==================================================

function startMediaCleanupWorker() {
  if (process.env.MEDIA_CLEANUP_ENABLED !== "true") {
    console.log("[MEDIA CLEANUP] Worker disabled");
    return;
  }

  if (timer) return;

  console.log("[MEDIA CLEANUP] Worker started", {
    mode: "DRY RUN",
    intervalMinutes: 60,
    batchSize: BATCH_SIZE,
  });

  void runMediaCleanupCheck();

  timer = setInterval(() => {
    void runMediaCleanupCheck();
  }, INTERVAL_MS);

  timer.unref();
}

// ==================================================
// STOP WORKER
// ==================================================

function stopMediaCleanupWorker() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

module.exports = {
  startMediaCleanupWorker,
  stopMediaCleanupWorker,
  runMediaCleanupCheck,
};
