const crypto = require("crypto");
const User = require("../models/User");

const CLEANUP_DELAY_MS = 24 * 60 * 60 * 1000;

const ALLOWED_REASONS = new Set([
  "profile_photo_deleted",
  "profile_photo_replaced",
  "profile_upload_unconfirmed",
  "account_deleted",
]);

async function queueMediaCleanup(imageUrl, reason) {
  if (typeof imageUrl !== "string" || !imageUrl.trim()) {
    return;
  }

  if (!ALLOWED_REASONS.has(reason)) {
    throw new Error("Invalid cleanup reason");
  }

  const id = crypto
    .createHash("sha256")
    .update(imageUrl)
    .digest("hex");

  const now = new Date();
  const queue = User.db.collection("mediaCleanupJobs");

  try {
    const result = await queue.updateOne(
      {
        _id: id,
        imageUrl,
        status: "pending",
      },
      {
        $setOnInsert: {
          imageUrl,
          createdAt: now,
          status: "pending",
        },
        $set: {
          reason,
          updatedAt: now,
        },
        $max: {
          notBefore: new Date(
            now.getTime() + CLEANUP_DELAY_MS
          ),
        },
      },
      { upsert: true }
    );

    console.log("[CLEANUP QUEUED]", {
      database: User.db.name,
      reason,
      matched: result.matchedCount,
      inserted: result.upsertedCount,
    });

  } catch (error) {
    if (error.code !== 11000) {
      throw error;
    }

    const existing = await queue.findOne({
      _id: id,
    });

    if (
      existing &&
      existing.imageUrl === imageUrl &&
      [
        "processing",
        "deleted",
        "needs_review",
      ].includes(existing.status)
    ) {
      console.log("[CLEANUP PROTECTED]", {
        status: existing.status,
      });

      return;
    }

    throw error;
  }
}

module.exports = {
  queueMediaCleanup,
  CLEANUP_DELAY_MS,
};
