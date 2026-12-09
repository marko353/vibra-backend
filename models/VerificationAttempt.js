const mongoose = require("mongoose");
const {
  ATTEMPT_STATUS,
  CHALLENGE_TYPES,
} = require("../config/verificationConfig");

const verificationAttemptSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    provider: {
      type: String,
      default: "local_face_api",
      required: true,
    },
    providerSessionId: {
      type: String,
      required: true,
      unique: true,
    },
    targetPhotoId: {
      type: String,
      required: true,
    },
    challengeType: {
      type: String,
      enum: Object.values(CHALLENGE_TYPES),
      required: true,
    },
    challengeInstruction: {
      type: String,
      required: true,
    },
    status: {
      type: String,
      enum: Object.values(ATTEMPT_STATUS),
      default: ATTEMPT_STATUS.CREATED,
    },
    failureCode: {
      type: String,
      default: null,
    },
    metrics: {
      profileToNeutralDistance: { type: Number, default: null },
      neutralToChallengeDistance: { type: Number, default: null },
      challengePassed: { type: Boolean, default: null },
    },
    // Čuva se privremeno samo kada status === "manual_review"
    reviewAssets: {
      neutralImageBase64: { type: String, default: null },
      challengeImageBase64: { type: String, default: null },
    },
    reviewedByAdminId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    reviewNote: {
      type: String,
      default: null,
    },
    expiresAt: {
      type: Date,
      required: true,
    },
  },
  {
    timestamps: true,
  }
);

verificationAttemptSchema.index({ userId: 1, createdAt: -1 });
verificationAttemptSchema.index({ status: 1, createdAt: 1 });

const VerificationAttempt =
  mongoose.models.VerificationAttempt ||
  mongoose.model("VerificationAttempt", verificationAttemptSchema);

module.exports = VerificationAttempt;