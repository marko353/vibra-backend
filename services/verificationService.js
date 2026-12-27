
const User = require("../models/User");
const VerificationAttempt = require("../models/VerificationAttempt");

const {
  MediaBusyError,
  withMediaWrite,
} = require("./mediaWriteGate");


const crypto = require("crypto");


const {
  ATTEMPT_STATUS,
  CHALLENGE_INSTRUCTIONS,
  CHALLENGE_TYPES,
  FAILURE_CODES,
  VERIFICATION_STATUS,
  verificationConfig,
} = require("../config/verificationConfig");
const { emitVerificationUpdate } = require("../utils/socketEmitter");

class ServiceError extends Error {
  constructor(statusCode, code, message, details = null) {
    super(message);
    this.name = "ServiceError";
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

function addHours(date, hours) {
  return new Date(date.getTime() + hours * 60 * 60 * 1000);
}

function addMinutes(date, minutes) {
  return new Date(date.getTime() + minutes * 60 * 1000);
}

function addDays(date, days) {
  return new Date(date.getTime() + days * 24 * 60 * 60 * 1000);
}

function pickRandomChallenge() {
  // Drugi korak je uvek osmeh, okretanje glave je izbačeno
  const challengeType = Object.values(CHALLENGE_TYPES).find((v) => /smile/i.test(v));
  return {
    challengeType,
    challengeInstruction: CHALLENGE_INSTRUCTIONS[challengeType],
  };
}

function isWithin24h(date, now) {
  if (!date) return false;
  return now.getTime() - new Date(date).getTime() < 24 * 60 * 60 * 1000;
}

// Da li je data slika trenutno glavna (index 0) na profilu
function isMainPhoto(user, photoId) {
  const main = user?.profilePictures?.[0] || null;
  return !!main && !!photoId && String(main) === String(photoId);
}

/**
 * Starts (or reuses) a verification attempt after checking consent, cooldown, and profile photo quality.
 */
async function startVerification({
  user,
  primaryPhotoId,
  fetchPhotoBuffer,
  acceptBiometricConsent = false,
  policyVersion = verificationConfig.policyVersion,
  AttemptModel,
  aiAdapter,
  now = new Date(),
}) {
  if (!user) {
    throw new ServiceError(404, "USER_NOT_FOUND", "User not found");
  }

  const verification = user.verification || {};
  if (verification.status === VERIFICATION_STATUS.VERIFIED && verification.isVerified) {
    throw new ServiceError(409, "ALREADY_VERIFIED", "Profile is already verified");
  }

  if (verification.status === VERIFICATION_STATUS.IN_REVIEW) {
    return {
      status: VERIFICATION_STATUS.IN_REVIEW,
      attemptId: verification.activeAttemptId || null,
      reused: true,
    };
  }

  if (acceptBiometricConsent) {
    user.verificationConsent = {
      biometricAccepted: true,
      acceptedAt: now,
      policyVersion,
      withdrawnAt: null,
    };
  }

  const consent = user.verificationConsent || {};
  if (!consent.biometricAccepted || consent.withdrawnAt) {
    throw new ServiceError(
      400,
      FAILURE_CODES.CONSENT_REQUIRED,
      "Explicit biometric consent is required before verification"
    );
  }

  if (verification.cooldownUntil && new Date(verification.cooldownUntil) > now) {
    throw new ServiceError(
      429,
      FAILURE_CODES.COOLDOWN_ACTIVE,
      "Too many failed verification attempts. Please try again later.",
      { cooldownUntil: verification.cooldownUntil }
    );
  }

  const recentFailureCount = isWithin24h(verification.lastAttemptAt, now)
    ? verification.failedAttempts24h || 0
    : 0;

  if (recentFailureCount >= verificationConfig.maxAttempts24h) {
    const cooldownUntil = addHours(now, verificationConfig.cooldownHours);
    user.verification.cooldownUntil = cooldownUntil;
    await user.save();
    throw new ServiceError(
      429,
      FAILURE_CODES.COOLDOWN_ACTIVE,
      "Daily verification attempt limit reached.",
      { cooldownUntil }
    );
  }

  if (!primaryPhotoId) {
    throw new ServiceError(
      422,
      FAILURE_CODES.INVALID_PROFILE_PHOTO,
      "A clear solo profile photo is required before starting verification"
    );
  }

  const normalizedPhotoId = String(primaryPhotoId);

  // Verifikacija se radi samo na trenutnoj glavnoj slici
  if (!isMainPhoto(user, normalizedPhotoId)) {
    throw new ServiceError(
      422,
      FAILURE_CODES.INVALID_PROFILE_PHOTO,
      "Verification can only be started with your current main photo"
    );
  }

  // Reuse an active, unexpired attempt for the same profile photo
  if (verification.activeAttemptId) {
    const existingAttempt = await AttemptModel.findOne({
      _id: verification.activeAttemptId,
      userId: user._id,
      status: ATTEMPT_STATUS.CREATED,
      expiresAt: { $gt: now },
    });

    if (existingAttempt && existingAttempt.targetPhotoId === normalizedPhotoId) {
      return {
        status: VERIFICATION_STATUS.PENDING,
        attemptId: existingAttempt._id,
        challengeType: existingAttempt.challengeType,
        challengeInstruction: existingAttempt.challengeInstruction,
        expiresAt: existingAttempt.expiresAt,
        reused: true,
      };
    }
  }

  // Pre-flight check on profile photo before opening camera on mobile
  const profileBuffer = await fetchPhotoBuffer(normalizedPhotoId, user);
  const photoCheck = await aiAdapter.validateProfilePhoto(profileBuffer);
  if (!photoCheck.ok) {
    throw new ServiceError(
      422,
      FAILURE_CODES.INVALID_PROFILE_PHOTO,
      "Profile photo does not contain a single clear face",
      { detailCode: photoCheck.detailCode }
    );
  }

  const { challengeType, challengeInstruction } = pickRandomChallenge();
  const expiresAt = addMinutes(now, verificationConfig.sessionTtlMinutes);

  const attempt = await AttemptModel.create({
    userId: user._id,
    provider: "local_face_api",
    providerSessionId: crypto.randomUUID(),
    targetPhotoId: normalizedPhotoId,
    challengeType,
    challengeInstruction,
    status: ATTEMPT_STATUS.CREATED,
    expiresAt,
  });

  user.verification.status = VERIFICATION_STATUS.PENDING;
  user.verification.activeAttemptId = attempt._id;
  user.verification.failedAttempts24h = recentFailureCount;
  await user.save();

  return {
    status: VERIFICATION_STATUS.PENDING,
    attemptId: attempt._id,
    challengeType: attempt.challengeType,
    challengeInstruction: attempt.challengeInstruction,
    expiresAt: attempt.expiresAt,
    reused: false,
  };
}

/**
 * Processes two live camera frames (neutral + challenge) against the user's profile photo.
 */
async function submitVerification({
  user,
  attemptId,
  neutralBuffer,
  challengeBuffer,
  fetchPhotoBuffer,
  AttemptModel,
  aiAdapter,
  io = null,
  socketOptions = {},
  now = new Date(),
}) {
  if (!user) {
    throw new ServiceError(404, "USER_NOT_FOUND", "User not found");
  }

  const attempt = await AttemptModel.findOne({
    _id: attemptId,
    userId: user._id,
  });

  if (!attempt) {
    throw new ServiceError(404, "ATTEMPT_NOT_FOUND", "Verification session not found");
  }

  if (attempt.status !== ATTEMPT_STATUS.CREATED) {
    throw new ServiceError(
      409,
      "ATTEMPT_ALREADY_PROCESSED",
      "This verification session has already been processed"
    );
  }

  if (new Date(attempt.expiresAt) <= now) {
    attempt.status = ATTEMPT_STATUS.EXPIRED;
    await attempt.save();
    throw new ServiceError(410, "ATTEMPT_EXPIRED", "Verification session expired");
  }

  // Glavna slika se promenila posle starta sesije: sesija više ne važi
  if (!isMainPhoto(user, attempt.targetPhotoId)) {
    attempt.status = ATTEMPT_STATUS.EXPIRED;
    user.verification.activeAttemptId = null;
    await Promise.all([attempt.save(), user.save()]);
    throw new ServiceError(
      409,
      "MAIN_PHOTO_CHANGED",
      "Your main photo changed. Please start verification again."
    );
  }

  attempt.status = ATTEMPT_STATUS.PROCESSING;
  await attempt.save();

  const profileBuffer = await fetchPhotoBuffer(attempt.targetPhotoId, user);
  const result = await aiAdapter.verifyChallengeAndMatch({
    profileBuffer,
    neutralBuffer,
    challengeBuffer,
    challengeType: attempt.challengeType,
  });

  attempt.status = result.decision;
  attempt.failureCode = result.failureCode || null;
  attempt.metrics = result.metrics || {};

  if (result.decision === ATTEMPT_STATUS.PASSED) {
    user.verification.status = VERIFICATION_STATUS.VERIFIED;
    user.verification.isVerified = true;
    user.verification.level = "selfie";
    user.verification.verifiedAt = now;
    user.verification.verifiedPhotoId = attempt.targetPhotoId;
    user.verification.activeAttemptId = null;
    user.verification.failedAttempts24h = 0;
    user.verification.cooldownUntil = null;
    user.verification.lastAttemptAt = now;
  } else if (result.decision === ATTEMPT_STATUS.MANUAL_REVIEW) {
    attempt.reviewAssets = {
      neutralImageBase64: neutralBuffer.toString("base64"),
      challengeImageBase64: challengeBuffer.toString("base64"),
    };
    user.verification.status = VERIFICATION_STATUS.IN_REVIEW;
    user.verification.isVerified = false;
    user.verification.verifiedPhotoId = attempt.targetPhotoId;
    user.verification.activeAttemptId = null;
    user.verification.lastAttemptAt = now;
  } else {
    const prevFailures = isWithin24h(user.verification.lastAttemptAt, now)
      ? user.verification.failedAttempts24h || 0
      : 0;
    const nextFailures = prevFailures + 1;

    user.verification.status = VERIFICATION_STATUS.REJECTED;
    user.verification.isVerified = false;
    user.verification.activeAttemptId = null;
    user.verification.failedAttempts24h = nextFailures;
    user.verification.lastAttemptAt = now;

    if (nextFailures >= verificationConfig.maxAttempts24h) {
      user.verification.cooldownUntil = addHours(now, verificationConfig.cooldownHours);
    }
  }

  await Promise.all([attempt.save(), user.save()]);

  const socketPayload = {
    status: user.verification.status,
    isVerified: user.verification.isVerified,
    level: user.verification.level,
    failureCode: attempt.failureCode,
    cooldownUntil: user.verification.cooldownUntil,
  };
  emitVerificationUpdate(io, user._id, socketPayload, socketOptions);

  return {
    attemptId: attempt._id,
    decision: attempt.status,
    ...socketPayload,
  };
}

/**
 * Returns the user's current verification state for mobile UI hydration/fallback polling.
 */
async function getVerificationStatus({ user, AttemptModel }) {
  if (!user) {
    throw new ServiceError(404, "USER_NOT_FOUND", "User not found");
  }

  // Auto-clear stuck IN_REVIEW status if the main photo changed before this fix deployed.
  if (user.verification?.status === VERIFICATION_STATUS.IN_REVIEW) {
    await revokeIfMainPhotoChanged({
      user,
      AttemptModel: AttemptModel || VerificationAttempt,
    });
  }

  const latestAttempt = await AttemptModel.findOne({ userId: user._id })
    .sort({ createdAt: -1 })
    .select("status failureCode challengeType challengeInstruction expiresAt createdAt");

  return {
    status: user.verification?.status || VERIFICATION_STATUS.UNVERIFIED,
    isVerified: Boolean(user.verification?.isVerified),
    level: user.verification?.level || "none",
    verifiedAt: user.verification?.verifiedAt || null,
    verifiedPhotoId: user.verification?.verifiedPhotoId || null,
    cooldownUntil: user.verification?.cooldownUntil || null,
    preferences: {
      remindersEnabled: user.verificationPreferences?.remindersEnabled ?? true,
      dismissedUntil: user.verificationPreferences?.dismissedUntil || null,
    },
    consent: {
      biometricAccepted: Boolean(user.verificationConsent?.biometricAccepted),
      policyVersion: user.verificationConsent?.policyVersion || null,
    },
    latestAttempt: latestAttempt || null,
  };
}

/**
 * Updates reminder toggle or records a popup dismissal ("Maybe later" -> 7d / 30d backoff).
 */
async function updatePreferences({
  user,
  remindersEnabled,
  dismissPrompt = false,
  now = new Date(),
}) {
  if (!user) {
    throw new ServiceError(404, "USER_NOT_FOUND", "User not found");
  }

  if (!user.verificationPreferences) {
    user.verificationPreferences = {};
  }

  if (typeof remindersEnabled === "boolean") {
    user.verificationPreferences.remindersEnabled = remindersEnabled;
  }

  if (dismissPrompt) {
    const nextCount = (user.verificationPreferences.dismissCount || 0) + 1;
    const pauseDays =
      nextCount >= verificationConfig.dismissEscalationCount
        ? verificationConfig.dismissRepeatDays
        : verificationConfig.dismissFirstDays;

    user.verificationPreferences.dismissCount = nextCount;
    user.verificationPreferences.dismissedUntil = addDays(now, pauseDays);
    user.verificationPreferences.lastPromptAt = now;
  }

  await user.save();

  return {
    remindersEnabled: user.verificationPreferences.remindersEnabled,
    dismissedUntil: user.verificationPreferences.dismissedUntil,
    dismissCount: user.verificationPreferences.dismissCount,
  };
}

/**
 * Withdraws biometric consent (GDPR): removes temporary review assets and revokes badge.
 */
async function withdrawConsent({
  user,
  AttemptModel,
  io = null,
  socketOptions = {},
  now = new Date(),
}) {
  if (!user) {
    throw new ServiceError(404, "USER_NOT_FOUND", "User not found");
  }

  await AttemptModel.updateMany(
    { userId: user._id },
    {
      $set: {
        "reviewAssets.neutralImageBase64": null,
        "reviewAssets.challengeImageBase64": null,
      },
    }
  );

  user.verificationConsent = {
    biometricAccepted: false,
    acceptedAt: user.verificationConsent?.acceptedAt || null,
    policyVersion: user.verificationConsent?.policyVersion || null,
    withdrawnAt: now,
  };

  user.verification.status = VERIFICATION_STATUS.REVOKED;
  user.verification.isVerified = false;
  user.verification.level = "none";
  user.verification.verifiedAt = null;
  user.verification.verifiedPhotoId = null;
  user.verification.activeAttemptId = null;

  await user.save();

  const payload = {
    status: user.verification.status,
    isVerified: false,
    level: "none",
    failureCode: null,
    cooldownUntil: user.verification.cooldownUntil,
  };
  emitVerificationUpdate(io, user._id, payload, socketOptions);

  return payload;
}

/**
 * Photo Binding: poziva se posle SVAKE promene profilePictures (upload, delete, reorder).
 * Ako glavna slika (index 0) nije ona sa kojom je urađena ili pokrenuta verifikacija,
 * bedž / pregled pada i verifikacija kreće ispočetka.
 */
async function revokeIfMainPhotoChanged({
  user,
  io = null,
  socketOptions = {},
  AttemptModel = VerificationAttempt,
}) {
  const v = user?.verification;
  if (!v) return { revoked: false };

  const isInReview = v.status === VERIFICATION_STATUS.IN_REVIEW;
  if (!v.isVerified && !isInReview) return { revoked: false };

  let boundPhotoId = v.verifiedPhotoId || null;

  // Legacy IN_REVIEW records created before verifiedPhotoId was stored on submit.
  if (!boundPhotoId && isInReview && AttemptModel) {
    const pendingAttempt = await AttemptModel.findOne({
      userId: user._id,
      status: ATTEMPT_STATUS.MANUAL_REVIEW,
    })
      .sort({ createdAt: -1 })
      .select("_id targetPhotoId");

    boundPhotoId = pendingAttempt?.targetPhotoId || null;
  }

  // If the bound photo is still the main photo, keep current status.
  if (boundPhotoId && isMainPhoto(user, boundPhotoId)) {
    return { revoked: false };
  }

  // If IN_REVIEW has no bound photo AND no pending manual_review attempt exists,
  // still reset it if we cannot verify it matches the current main photo.
  v.isVerified = false;
  v.status = VERIFICATION_STATUS.REVERIFICATION_REQUIRED;
  v.level = "none";
  v.verifiedAt = null;
  v.verifiedPhotoId = null;
  v.activeAttemptId = null;
  await user.save();

  if (isInReview && AttemptModel) {
    await AttemptModel.updateMany(
      {
        userId: user._id,
        status: ATTEMPT_STATUS.MANUAL_REVIEW,
      },
      {
        $set: {
          status: ATTEMPT_STATUS.EXPIRED,
          reviewNote: "Main photo changed during review",
          "reviewAssets.neutralImageBase64": null,
          "reviewAssets.challengeImageBase64": null,
        },
      }
    );
  }

  emitVerificationUpdate(
    io,
    user._id,
    {
      status: v.status,
      isVerified: false,
      level: v.level,
      failureCode: null,
      cooldownUntil: v.cooldownUntil,
    },
    socketOptions
  );

  return { revoked: true };
}

// Stari naziv ostaje da ništa ne pukne
const handleProfilePhotoDeleted = (args) => revokeIfMainPhotoChanged(args);

/**
 * Lists attempts awaiting manual review (for admin moderation dashboard).
 */
async function getManualReviewQueue({ AttemptModel, limit = 50 }) {
  return AttemptModel.find({ status: ATTEMPT_STATUS.MANUAL_REVIEW })
    .sort({ createdAt: 1 })
    .limit(limit)
    .populate("userId", "name photos verification");
}

/**
 * Resolves a manual_review attempt and deletes temporary review images immediately.
 */
async function adminReviewAttempt({
  attemptId,
  decision,
  adminId,
  reason = null,
  UserModel,
  AttemptModel,
  io = null,
  socketOptions = {},
  now = new Date(),
}) {
  if (decision !== "approve" && decision !== "reject") {
    throw new ServiceError(400, "INVALID_DECISION", "Decision must be approve or reject");
  }

  const attempt = await AttemptModel.findById(attemptId);
  if (!attempt) {
    throw new ServiceError(404, "ATTEMPT_NOT_FOUND", "Attempt not found");
  }
  if (attempt.status !== ATTEMPT_STATUS.MANUAL_REVIEW) {
    throw new ServiceError(409, "NOT_IN_REVIEW", "Attempt is not awaiting manual review");
  }

  const user = await UserModel.findById(attempt.userId);
  if (!user) {
    throw new ServiceError(404, "USER_NOT_FOUND", "User not found");
  }

  attempt.reviewedByAdminId = adminId;
  attempt.reviewNote = reason;
  // Clear stored review images immediately after moderation decision
  attempt.reviewAssets = {
    neutralImageBase64: null,
    challengeImageBase64: null,
  };

  if (decision === "approve" && !isMainPhoto(user, attempt.targetPhotoId)) {
    // Korisnik je u međuvremenu promenio glavnu sliku: odobrenje više ne važi
    attempt.status = ATTEMPT_STATUS.EXPIRED;
    attempt.reviewNote = reason || "Main photo changed during review";
    user.verification.status = VERIFICATION_STATUS.REVERIFICATION_REQUIRED;
    user.verification.isVerified = false;
    user.verification.verifiedPhotoId = null;
    user.verification.activeAttemptId = null;
  } else if (decision === "approve") {
    attempt.status = ATTEMPT_STATUS.PASSED;
    user.verification.status = VERIFICATION_STATUS.VERIFIED;
    user.verification.isVerified = true;
    user.verification.level = "selfie";
    user.verification.verifiedAt = now;
    user.verification.verifiedPhotoId = attempt.targetPhotoId;
    user.verification.failedAttempts24h = 0;
    user.verification.cooldownUntil = null;
  } else {
    attempt.status = ATTEMPT_STATUS.FAILED;
    attempt.failureCode = FAILURE_CODES.FACE_MISMATCH;
    user.verification.status = VERIFICATION_STATUS.REJECTED;
    user.verification.isVerified = false;
  }

  await Promise.all([attempt.save(), user.save()]);

  const payload = {
    status: user.verification.status,
    isVerified: user.verification.isVerified,
    level: user.verification.level,
    failureCode: attempt.failureCode,
    cooldownUntil: user.verification.cooldownUntil,
  };
  emitVerificationUpdate(io, user._id, payload, socketOptions);

  return { attemptId: attempt._id, ...payload };
}

// ==================================================
// VERIFICATION MEDIA PROTECTION
// ==================================================

function withGuardedUser(operation) {
  return async (args) => {
    if (!args.user?._id) {
      throw new ServiceError(
        404,
        "USER_NOT_FOUND",
        "User not found"
      );
    }

    try {
      return await withMediaWrite(
        args.user._id,
        async () => {
          const freshUser = await User.findById(
            args.user._id
          );

          if (!freshUser) {
            throw new ServiceError(
              404,
              "USER_NOT_FOUND",
              "User not found"
            );
          }

          return await operation({
            ...args,
            user: freshUser,
          });
        }
      );
    } catch (error) {
      if (error instanceof MediaBusyError) {
        throw new ServiceError(
          409,
          error.code,
          error.message
        );
      }

      throw error;
    }
  };
}

// ==================================================
// ADMIN REVIEW PROTECTION
// ==================================================

async function guardedAdminReviewAttempt(args) {
  const initial = await args.AttemptModel
    .findById(args.attemptId)
    .select("userId")
    .lean();

  if (!initial) {
    throw new ServiceError(
      404,
      "ATTEMPT_NOT_FOUND",
      "Attempt not found"
    );
  }

  try {
    return await withMediaWrite(
      initial.userId,
      async () => {
        const current = await args.AttemptModel
          .findById(args.attemptId)
          .select("userId")
          .lean();

        if (
          !current ||
          String(current.userId) !==
            String(initial.userId)
        ) {
          throw new ServiceError(
            409,
            "ATTEMPT_CHANGED",
            "Verification attempt changed"
          );
        }

        return await adminReviewAttempt(args);
      }
    );
  } catch (error) {
    if (error instanceof MediaBusyError) {
      throw new ServiceError(
        409,
        error.code,
        error.message
      );
    }

    throw error;
  }
}

// ==================================================
// EXPORTS
// ==================================================

module.exports = {
  ServiceError,

  startVerification:
    withGuardedUser(startVerification),

  submitVerification:
    withGuardedUser(submitVerification),

  getVerificationStatus,

  updatePreferences:
    withGuardedUser(updatePreferences),

  withdrawConsent:
    withGuardedUser(withdrawConsent),

  revokeIfMainPhotoChanged,

  handleProfilePhotoDeleted,

  getManualReviewQueue,

  adminReviewAttempt:
    guardedAdminReviewAttempt,
};