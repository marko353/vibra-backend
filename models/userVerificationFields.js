const mongoose = require("mongoose");
const { VERIFICATION_STATUS } = require("../config/verificationConfig");

const userVerificationFields = {
  verification: {
    status: {
      type: String,
      enum: Object.values(VERIFICATION_STATUS),
      default: VERIFICATION_STATUS.UNVERIFIED,
    },
    isVerified: {
      type: Boolean,
      default: false,
      index: true,
    },
    level: {
      type: String,
      enum: ["none", "selfie", "id_document"],
      default: "none",
    },
    verifiedAt: { type: Date, default: null },
    verifiedPhotoId: { type: String, default: null },
    activeAttemptId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "VerificationAttempt",
      default: null,
    },
    cooldownUntil: { type: Date, default: null },
    failedAttempts24h: { type: Number, default: 0 },
    lastAttemptAt: { type: Date, default: null },
  },

  verificationConsent: {
    biometricAccepted: { type: Boolean, default: false },
    acceptedAt: { type: Date, default: null },
    policyVersion: { type: String, default: null },
    withdrawnAt: { type: Date, default: null },
  },

  verificationPreferences: {
    remindersEnabled: { type: Boolean, default: true },
    dismissedUntil: { type: Date, default: null },
    dismissCount: { type: Number, default: 0 },
    lastPromptAt: { type: Date, default: null },
  },
};

function applyVerificationFieldsToUserSchema(userSchema) {
  userSchema.add(userVerificationFields);
  return userSchema;
}

module.exports = {
  userVerificationFields,
  applyVerificationFieldsToUserSchema,
};