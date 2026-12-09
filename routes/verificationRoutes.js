const express = require("express");
const multer = require("multer");
const { verificationConfig } = require("../config/verificationConfig");
const defaultAiAdapter = require("../services/faceAiAdapter");
const DefaultAttemptModel = require("../models/VerificationAttempt");
const {
  ServiceError,
  startVerification,
  submitVerification,
  getVerificationStatus,
  updatePreferences,
  withdrawConsent,
  getManualReviewQueue,
  adminReviewAttempt,
} = require("../services/verificationService");

const ALLOWED_MIME_TYPES = new Set(["image/jpeg", "image/jpg", "image/png", "image/webp"]);

function createUploadMiddleware() {
  return multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: verificationConfig.maxUploadBytes,
      files: 2,
    },
    fileFilter: (_req, file, cb) => {
      if (!ALLOWED_MIME_TYPES.has(file.mimetype)) {
        return cb(new ServiceError(400, "UNSUPPORTED_FILE_TYPE", "Only JPEG, PNG, or WebP images are allowed"));
      }
      return cb(null, true);
    },
  });
}

function handleError(err, res) {
  if (err instanceof ServiceError) {
    return res.status(err.statusCode).json({
      error: err.code,
      message: err.message,
      ...(err.details ? { details: err.details } : {}),
    });
  }
  if (err && err.name === "MulterError") {
    return res.status(400).json({
      error: "UPLOAD_ERROR",
      message: err.message,
    });
  }
  console.error("[VerificationRouteError]", err);
  return res.status(500).json({
    error: "INTERNAL_ERROR",
    message: "An unexpected error occurred during verification",
  });
}

/**
 * Express router factory so you can inject your existing Vibra auth middleware,
 * User model, photo loader, and Socket.io instance.
 */
function createVerificationRouter({
  UserModel,
  AttemptModel = DefaultAttemptModel,
  aiAdapter = defaultAiAdapter,
  fetchPhotoBuffer,
  resolvePrimaryPhotoId,
  authMiddleware,
  adminMiddleware,
  getIo = () => null,
  socketOptions = {},
}) {
  if (!UserModel) throw new Error("UserModel is required");
  if (!fetchPhotoBuffer) throw new Error("fetchPhotoBuffer(photoId, user) is required");
  if (!authMiddleware) throw new Error("authMiddleware is required");

  const router = express.Router();
  const upload = createUploadMiddleware();

  const getUserId = (req) => req.user?._id || req.user?.id || req.userId;

  router.post("/start", authMiddleware, async (req, res) => {
    try {
      const user = await UserModel.findById(getUserId(req));
      const primaryPhotoId =
        req.body?.primaryPhotoId ||
        (resolvePrimaryPhotoId ? resolvePrimaryPhotoId(user) : user?.photos?.[0]?._id);

      const result = await startVerification({
        user,
        primaryPhotoId,
        fetchPhotoBuffer,
        acceptBiometricConsent: Boolean(req.body?.acceptBiometricConsent),
        policyVersion: req.body?.policyVersion || verificationConfig.policyVersion,
        AttemptModel,
        aiAdapter,
      });

      return res.json(result);
    } catch (err) {
      return handleError(err, res);
    }
  });

  router.post(
    "/submit",
    authMiddleware,
    upload.fields([
      { name: "neutralFrame", maxCount: 1 },
      { name: "challengeFrame", maxCount: 1 },
    ]),
    async (req, res) => {
      try {
        const neutralFile = req.files?.neutralFrame?.[0];
        const challengeFile = req.files?.challengeFrame?.[0];
        const { attemptId } = req.body || {};

        if (!attemptId || !neutralFile || !challengeFile) {
          throw new ServiceError(
            400,
            "MISSING_SUBMISSION_FIELDS",
            "attemptId, neutralFrame, and challengeFrame are required"
          );
        }

        const user = await UserModel.findById(getUserId(req));
        const result = await submitVerification({
          user,
          attemptId,
          neutralBuffer: neutralFile.buffer,
          challengeBuffer: challengeFile.buffer,
          fetchPhotoBuffer,
          AttemptModel,
          aiAdapter,
          io: getIo(),
          socketOptions,
        });

        return res.json(result);
      } catch (err) {
        return handleError(err, res);
      }
    }
  );

  router.get("/status", authMiddleware, async (req, res) => {
    try {
      const user = await UserModel.findById(getUserId(req));
      const result = await getVerificationStatus({ user, AttemptModel });
      return res.json(result);
    } catch (err) {
      return handleError(err, res);
    }
  });

  router.patch("/preferences", authMiddleware, async (req, res) => {
    try {
      const user = await UserModel.findById(getUserId(req));
      const result = await updatePreferences({
        user,
        remindersEnabled: req.body?.remindersEnabled,
        dismissPrompt: Boolean(req.body?.dismissPrompt),
      });
      return res.json(result);
    } catch (err) {
      return handleError(err, res);
    }
  });

  router.delete("/consent", authMiddleware, async (req, res) => {
    try {
      const user = await UserModel.findById(getUserId(req));
      const result = await withdrawConsent({
        user,
        AttemptModel,
        io: getIo(),
        socketOptions,
      });
      return res.json(result);
    } catch (err) {
      return handleError(err, res);
    }
  });

  if (adminMiddleware) {
    router.get("/admin/queue", authMiddleware, adminMiddleware, async (req, res) => {
      try {
        const limit = Math.min(100, Number(req.query?.limit) || 50);
        const queue = await getManualReviewQueue({ AttemptModel, limit });
        return res.json({ items: queue });
      } catch (err) {
        return handleError(err, res);
      }
    });

    router.post(
      "/admin/:attemptId/decision",
      authMiddleware,
      adminMiddleware,
      async (req, res) => {
        try {
          const result = await adminReviewAttempt({
            attemptId: req.params.attemptId,
            decision: req.body?.decision,
            adminId: getUserId(req),
            reason: req.body?.reason || null,
            UserModel,
            AttemptModel,
            io: getIo(),
            socketOptions,
          });
          return res.json(result);
        } catch (err) {
          return handleError(err, res);
        }
      }
    );
  }

  router.use((err, _req, res, _next) => handleError(err, res));

  return router;
}

module.exports = { createVerificationRouter };