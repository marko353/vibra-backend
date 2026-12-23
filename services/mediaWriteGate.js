const crypto = require("crypto");
const User = require("../models/User");

const GATE_ID = "profile-media-v1";

const WRITE_OPTIONS = {
  writeConcern: { w: "majority" },
};

class MediaBusyError extends Error {
  constructor() {
    super(
      "Another profile photo operation is in progress. Please try again."
    );

    this.name = "MediaBusyError";
    this.statusCode = 409;
    this.code = "MEDIA_OPERATION_BUSY";
  }
}

// ==================================================
// DATABASE
// ==================================================

function getCollection() {
  if (!User.db.db || User.db.readyState !== 1) {
    throw new Error(
      "Media gate database is not connected"
    );
  }

  return User.db.db.collection("mediaWriteGate");
}

async function ensureGate(queue) {
  try {
    await queue.updateOne(
      { _id: GATE_ID },
      {
        $setOnInsert: {
          writers: [],
          cleanupToken: null,
        },
      },
      {
        ...WRITE_OPTIONS,
        upsert: true,
      }
    );
  } catch (error) {
    if (error.code !== 11000) {
      throw error;
    }
  }
}

function normalizeUserId(value) {
  const id = String(value || "").toLowerCase();

  if (!/^[a-f0-9]{24}$/.test(id)) {
    throw new Error("Invalid media gate user ID");
  }

  return id;
}

// ==================================================
// MEDIA WRITE LOCK
// ==================================================

async function withMediaWrite(userId, operation) {
  const id = normalizeUserId(userId);
  const queue = getCollection();

  await ensureGate(queue);

  const token = crypto.randomUUID();

  const result = await queue.updateOne(
    {
      _id: GATE_ID,

      cleanupToken: {
        $type: "null",
      },

      writers: {
        $type: "array",
        $not: {
          $elemMatch: {
            userId: id,
          },
        },
      },
    },
    {
      $push: {
        writers: {
          userId: id,
          token,
          startedAt: new Date(),
        },
      },
    },
    WRITE_OPTIONS
  );

  if (result.modifiedCount !== 1) {
    throw new MediaBusyError();
  }

  try {
    return await operation();
  } finally {
    try {
      const released = await queue.updateOne(
        {
          _id: GATE_ID,
          "writers.token": token,
        },
        {
          $pull: {
            writers: { token },
          },
        },
        WRITE_OPTIONS
      );

      if (released.modifiedCount !== 1) {
        throw new Error(
          "Media writer token was not released"
        );
      }
    } catch (error) {
      console.error(
        "[MEDIA GATE] Writer release failed",
        error.name
      );
    }
  }
}

// ==================================================
// CONTROLLER PROTECTION
// ==================================================

function guardMediaController(handler) {
  return async function guardedHandler(
    req,
    res,
    next
  ) {
    const userId =
      req.user?.id ||
      req.user?._id ||
      req.user?.userId;

    if (
      !/^[a-f0-9]{24}$/i.test(
        String(userId || "")
      )
    ) {
      return res.status(401).json({
        message: "Unauthorized",
      });
    }

    try {
      return await withMediaWrite(
        userId,
        () => handler(req, res, next)
      );
    } catch (error) {
      if (error instanceof MediaBusyError) {
        return res.status(409).json({
          code: error.code,
          message: error.message,
        });
      }

      if (res.headersSent) {
        if (typeof next === "function") {
          return next(error);
        }

        return;
      }

      console.error(
        "[MEDIA GATE] Controller failed",
        error.name
      );

      return res.status(503).json({
        message:
          "Profile photo service temporarily unavailable",
      });
    }
  };
}

// ==================================================
// CLEANUP LOCK
// ==================================================

async function acquireCleanupGate() {
  const queue = getCollection();

  await ensureGate(queue);

  const token = crypto.randomUUID();

  const acquired = await queue.updateOne(
    {
      _id: GATE_ID,

      cleanupToken: {
        $type: "null",
      },

      writers: {
        $size: 0,
      },
    },
    {
      $set: {
        cleanupToken: token,
        cleanupStartedAt: new Date(),
      },
    },
    WRITE_OPTIONS
  );

  if (acquired.modifiedCount !== 1) {
    return null;
  }

  return token;
}

// ==================================================
// RELEASE CLEANUP LOCK
// ==================================================

async function releaseCleanupGate(token) {
  if (typeof token !== "string" || !token) {
    throw new Error("Missing cleanup token");
  }

  const result = await getCollection().updateOne(
    {
      _id: GATE_ID,
      cleanupToken: token,
    },
    {
      $set: {
        cleanupToken: null,
      },

      $unset: {
        cleanupStartedAt: "",
      },
    },
    WRITE_OPTIONS
  );

  if (result.modifiedCount !== 1) {
    throw new Error(
      "Cleanup gate ownership lost"
    );
  }
}

module.exports = {
  MediaBusyError,
  withMediaWrite,
  guardMediaController,
  acquireCleanupGate,
  releaseCleanupGate,
};