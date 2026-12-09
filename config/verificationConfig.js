/**
 * Centralized configuration for Vibra profile verification.
 * Thresholds and limits can be tuned via environment variables without code changes.
 */

const CHALLENGE_TYPES = Object.freeze({
  SMILE: "smile",
  TURN_LEFT: "turn_left",
  TURN_RIGHT: "turn_right",
});

const CHALLENGE_INSTRUCTIONS = Object.freeze({
  [CHALLENGE_TYPES.SMILE]: "Look straight, then give a clear smile",
  [CHALLENGE_TYPES.TURN_LEFT]: "Look straight, then turn your head slightly left",
  [CHALLENGE_TYPES.TURN_RIGHT]: "Look straight, then turn your head slightly right",
});

const VERIFICATION_STATUS = Object.freeze({
  UNVERIFIED: "unverified",
  PENDING: "pending",
  IN_REVIEW: "in_review",
  VERIFIED: "verified",
  REJECTED: "rejected",
  REVERIFICATION_REQUIRED: "reverification_required",
  REVOKED: "revoked",
});

const ATTEMPT_STATUS = Object.freeze({
  CREATED: "created",
  PROCESSING: "processing",
  PASSED: "passed",
  FAILED: "failed",
  MANUAL_REVIEW: "manual_review",
  EXPIRED: "expired",
});

const FAILURE_CODES = Object.freeze({
  INVALID_PROFILE_PHOTO: "invalid_profile_photo",
  NO_FACE_DETECTED: "no_face_detected",
  MULTIPLE_FACES: "multiple_faces",
  POOR_LIGHTING_OR_BLUR: "poor_lighting_or_blur",
  LIVENESS_FAILED: "liveness_failed",
  FRAME_IDENTITY_MISMATCH: "frame_identity_mismatch",
  FACE_MISMATCH: "face_mismatch",
  COOLDOWN_ACTIVE: "cooldown_active",
  CONSENT_REQUIRED: "consent_required",
});

function numEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

const verificationConfig = {
  policyVersion: process.env.BIOMETRIC_POLICY_VERSION || "2026-12-v1",
  sessionTtlMinutes: numEnv("VERIFICATION_SESSION_TTL_MIN", 15),
  maxAttempts24h: numEnv("VERIFICATION_MAX_ATTEMPTS_24H", 3),
  cooldownHours: numEnv("VERIFICATION_COOLDOWN_HOURS", 24),
  dismissFirstDays: numEnv("VERIFICATION_DISMISS_FIRST_DAYS", 7),
  dismissRepeatDays: numEnv("VERIFICATION_DISMISS_REPEAT_DAYS", 30),
  dismissEscalationCount: numEnv("VERIFICATION_DISMISS_ESCALATION_COUNT", 2),
  maxUploadBytes: numEnv("VERIFICATION_MAX_UPLOAD_BYTES", 5 * 1024 * 1024),

  // @vladmandic/face-api Euclidean distance thresholds (lower = closer match)
  faceMatchPassMaxDistance: numEnv("FACE_MATCH_PASS_MAX_DISTANCE", 0.48),
  faceMatchReviewMaxDistance: numEnv("FACE_MATCH_REVIEW_MAX_DISTANCE", 0.6),
  frameConsistencyMaxDistance: numEnv("FRAME_CONSISTENCY_MAX_DISTANCE", 0.45),

  // Detection & liveness thresholds
  detectorType: process.env.FACE_DETECTOR || "tiny", // "tiny" (low RAM for Render 512MB) | "ssd"
  minDetectionScore: numEnv("FACE_MIN_DETECTION_SCORE", 0.6),
  minFaceBoxWidthPx: numEnv("FACE_MIN_BOX_WIDTH_PX", 60),
  smileMinScore: numEnv("LIVENESS_SMILE_MIN_SCORE", 0.7),
  smileDeltaMin: numEnv("LIVENESS_SMILE_DELTA_MIN", 0.25),
  yawDeltaMin: numEnv("LIVENESS_YAW_DELTA_MIN", 0.12),
};

module.exports = {
  CHALLENGE_TYPES,
  CHALLENGE_INSTRUCTIONS,
  VERIFICATION_STATUS,
  ATTEMPT_STATUS,
  FAILURE_CODES,
  verificationConfig,
};