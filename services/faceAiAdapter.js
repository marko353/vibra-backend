const path = require("path");
const { pathToFileURL } = require("url");
const {
  ATTEMPT_STATUS,
  CHALLENGE_TYPES,
  FAILURE_CODES,
  verificationConfig,
} = require("../config/verificationConfig");

let tf = null;
let faceapi = null;
let sharp = null;
let modelsInitPromise = null;

function resolveModelPath() {
  if (process.env.FACE_API_MODEL_PATH) {
    return path.resolve(process.env.FACE_API_MODEL_PATH);
  }
  const pkgDir = path.dirname(require.resolve("@vladmandic/face-api/package.json"));
  return path.join(pkgDir, "model");
}

function useTinyDetector() {
  return verificationConfig.detectorType === "tiny";
}

/**
 * Initializes TensorFlow.js WASM backend (no C++ / Python / node-gyp required)
 * with an automatic fallback to pure-JS CPU backend if WASM cannot be loaded.
 */
async function ensureModelsLoaded() {
  if (modelsInitPromise) return modelsInitPromise;

  modelsInitPromise = (async () => {
    tf = require("@tensorflow/tfjs");
    const wasm = require("@tensorflow/tfjs-backend-wasm");
    faceapi = require("@vladmandic/face-api/dist/face-api.node-wasm.js");
    sharp = require("sharp");

    const wasmDir = path.join(
      path.dirname(require.resolve("@tensorflow/tfjs-backend-wasm/package.json")),
      "dist"
    );

    try {
      wasm.setWasmPaths(pathToFileURL(wasmDir + path.sep).href);
      await tf.setBackend("wasm");
      await tf.ready();
    } catch (wasmErr) {
      console.warn(
        "[faceAiAdapter] Local WASM init failed, falling back to CPU backend:",
        wasmErr.message
      );
      await tf.setBackend("cpu");
      await tf.ready();
    }

    const modelPath = resolveModelPath();
    const detectorNet = useTinyDetector()
      ? faceapi.nets.tinyFaceDetector
      : faceapi.nets.ssdMobilenetv1;

    await Promise.all([
      detectorNet.loadFromDisk(modelPath),
      faceapi.nets.faceLandmark68Net.loadFromDisk(modelPath),
      faceapi.nets.faceExpressionNet.loadFromDisk(modelPath),
      faceapi.nets.faceRecognitionNet.loadFromDisk(modelPath),
    ]);
  })().catch((err) => {
    modelsInitPromise = null;
    throw err;
  });

  return modelsInitPromise;
}

function getDetectorOptions() {
  if (useTinyDetector()) {
    return new faceapi.TinyFaceDetectorOptions({
      inputSize: 320,
      scoreThreshold: verificationConfig.minDetectionScore,
    });
  }
  return new faceapi.SsdMobilenetv1Options({
    minConfidence: verificationConfig.minDetectionScore,
  });
}

function computeYawRatio(landmarks) {
  const positions = landmarks.positions;
  const leftEyeOuter = positions[36];
  const rightEyeOuter = positions[45];
  const noseTip = positions[30];

  const eyeMidX = (leftEyeOuter.x + rightEyeOuter.x) / 2;
  const eyeSpan = Math.max(1, Math.abs(rightEyeOuter.x - leftEyeOuter.x));
  return (noseTip.x - eyeMidX) / eyeSpan;
}

/**
 * Decodes JPEG/PNG/WebP buffer using sharp (with EXIF auto-rotation and 640px cap)
 * into a 3D TensorFlow tensor without requiring @tensorflow/tfjs-node or node-canvas.
 */
async function decodeBufferToTensor(imageBuffer) {
  const { data, info } = await sharp(imageBuffer)
    .rotate()
    .resize({ width: 640, withoutEnlargement: true })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  return tf.tensor3d(
    new Int32Array(data),
    [info.height, info.width, info.channels],
    "int32"
  );
}

async function analyzeImageBuffer(imageBuffer) {
  if (!Buffer.isBuffer(imageBuffer) || imageBuffer.length === 0) {
    throw new Error("Image buffer is empty or invalid");
  }

  await ensureModelsLoaded();

  const tensor = await decodeBufferToTensor(imageBuffer);
  try {
    const detections = await faceapi
      .detectAllFaces(tensor, getDetectorOptions())
      .withFaceLandmarks()
      .withFaceExpressions()
      .withFaceDescriptors();

    if (detections.length === 0) {
      return { ok: false, failureCode: FAILURE_CODES.NO_FACE_DETECTED, faceCount: 0 };
    }
    if (detections.length > 1) {
      return {
        ok: false,
        failureCode: FAILURE_CODES.MULTIPLE_FACES,
        faceCount: detections.length,
      };
    }

    const single = detections[0];
    if (single.detection.box.width < verificationConfig.minFaceBoxWidthPx) {
      return {
        ok: false,
        failureCode: FAILURE_CODES.POOR_LIGHTING_OR_BLUR,
        faceCount: 1,
      };
    }

    return {
      ok: true,
      faceCount: 1,
      score: single.detection.score,
      box: single.detection.box,
      descriptor: single.descriptor,
      happyScore: single.expressions?.happy ?? 0,
      yawRatio: computeYawRatio(single.landmarks),
    };
  } finally {
    tf.dispose(tensor);
  }
}

async function validateProfilePhoto(profileBuffer) {
  const analysis = await analyzeImageBuffer(profileBuffer);
  if (!analysis.ok) {
    return {
      ok: false,
      failureCode: FAILURE_CODES.INVALID_PROFILE_PHOTO,
      detailCode: analysis.failureCode,
    };
  }
  return { ok: true, analysis };
}

function evaluateLivenessChallenge(neutral, challenge, challengeType) {
  if (challengeType === CHALLENGE_TYPES.SMILE) {
    const happyDelta = challenge.happyScore - neutral.happyScore;
    return (
      challenge.happyScore >= verificationConfig.smileMinScore ||
      happyDelta >= verificationConfig.smileDeltaMin
    );
  }

  if (
    challengeType === CHALLENGE_TYPES.TURN_LEFT ||
    challengeType === CHALLENGE_TYPES.TURN_RIGHT
  ) {
    const yawDelta = Math.abs(challenge.yawRatio - neutral.yawRatio);
    return yawDelta >= verificationConfig.yawDeltaMin;
  }

  return false;
}

async function verifyChallengeAndMatch({
  profileBuffer,
  neutralBuffer,
  challengeBuffer,
  challengeType,
}) {
  await ensureModelsLoaded();

  const profile = await analyzeImageBuffer(profileBuffer);
  if (!profile.ok) {
    return {
      decision: ATTEMPT_STATUS.FAILED,
      failureCode: FAILURE_CODES.INVALID_PROFILE_PHOTO,
      metrics: null,
    };
  }

  const neutral = await analyzeImageBuffer(neutralBuffer);
  if (!neutral.ok) {
    return {
      decision: ATTEMPT_STATUS.FAILED,
      failureCode: neutral.failureCode,
      metrics: null,
    };
  }

  const challenge = await analyzeImageBuffer(challengeBuffer);
  if (!challenge.ok) {
    return {
      decision: ATTEMPT_STATUS.FAILED,
      failureCode: challenge.failureCode,
      metrics: null,
    };
  }

  const profileToNeutralDistance = faceapi.euclideanDistance(
    profile.descriptor,
    neutral.descriptor
  );
  const neutralToChallengeDistance = faceapi.euclideanDistance(
    neutral.descriptor,
    challenge.descriptor
  );
  const challengePassed = evaluateLivenessChallenge(
    neutral,
    challenge,
    challengeType
  );

  const metrics = {
    profileToNeutralDistance: Number(profileToNeutralDistance.toFixed(4)),
    neutralToChallengeDistance: Number(neutralToChallengeDistance.toFixed(4)),
    challengePassed,
  };

  if (neutralToChallengeDistance > verificationConfig.frameConsistencyMaxDistance) {
    return {
      decision: ATTEMPT_STATUS.FAILED,
      failureCode: FAILURE_CODES.FRAME_IDENTITY_MISMATCH,
      metrics,
    };
  }

  if (!challengePassed) {
    return {
      decision: ATTEMPT_STATUS.FAILED,
      failureCode: FAILURE_CODES.LIVENESS_FAILED,
      metrics,
    };
  }

  if (profileToNeutralDistance <= verificationConfig.faceMatchPassMaxDistance) {
    return {
      decision: ATTEMPT_STATUS.PASSED,
      failureCode: null,
      metrics,
    };
  }

  if (profileToNeutralDistance <= verificationConfig.faceMatchReviewMaxDistance) {
    return {
      decision: ATTEMPT_STATUS.MANUAL_REVIEW,
      failureCode: null,
      metrics,
    };
  }

  return {
    decision: ATTEMPT_STATUS.FAILED,
    failureCode: FAILURE_CODES.FACE_MISMATCH,
    metrics,
  };
}

module.exports = {
  ensureModelsLoaded,
  analyzeImageBuffer,
  validateProfilePhoto,
  evaluateLivenessChallenge,
  verifyChallengeAndMatch,
};