const crypto = require("crypto");

const cloudinary = require("../config/cloudinaryConfig");

const User = require("../models/User");

const {
  revokeIfMainPhotoChanged,
} = require("../services/verificationService");

// Privremena dijagnostika.
// Ukloniti nakon zavrsenog testiranja.
const debug = (label, data) =>
  console.log(label, data);

// ==================================================
// MEDIA CLEANUP QUEUE
// ==================================================

async function queueMediaCleanup(imageUrl, reason) {
  if (typeof imageUrl !== "string" || !imageUrl) {
    return;
  }

  const id = crypto
    .createHash("sha256")
    .update(imageUrl)
    .digest("hex");

  const now = new Date();

  const result = await User.db
    .collection("mediaCleanupJobs")
    .updateOne(
      { _id: id },
      {
        $setOnInsert: {
          imageUrl,
          createdAt: now,
        },

        $set: {
          reason,
          updatedAt: now,
          status: "pending",
        },

        $max: {
          notBefore: new Date(
            now.getTime() +
            24 * 60 * 60 * 1000
          ),
        },
      },
      { upsert: true }
    );

  debug("[CLEANUP QUEUED]", {
    database: User.db.name,
    reason,
    matched: result.matchedCount,
    inserted: result.upsertedCount,
  });
}

// ==================================================
// UPLOAD PROFILE PICTURE
// ==================================================

exports.uploadProfilePicture = async (req, res) => {
  let uploadedUrl = null;
  let profileSaved = false;

  try {
    const file = req.file;
    const userId = req.user.id;

    const rawPosition = req.body?.position;

    const position = Number.parseInt(
      rawPosition,
      10
    );

    // DIJAGNOSTIKA 1
    debug("[UPLOAD TEST]", {
      database: User.db.name,
      position: Number.isInteger(position)
        ? position
        : null,
      positionType: typeof rawPosition,
      hasFile: !!file,
    });

    if (!file) {
      return res.status(400).json({
        message: "No file uploaded",
      });
    }

    // Provera naloga PRE uploada.
    const user = await User.findById(userId);

    if (!user) {
      debug("[UPLOAD USER NOT FOUND]", {
        found: false,
      });

      return res.status(404).json({
        message: "User not found",
      });
    }

    const originalPictures = Array.from(
      user.profilePictures || []
    );

    const replacing =
      Number.isInteger(position) &&
      position >= 0 &&
      position < originalPictures.length;

    const previousUrl = replacing
      ? originalPictures[position]
      : null;

    // DIJAGNOSTIKA 2
    debug("[REPLACEMENT TEST]", {
      replacing,
      hasPreviousPhoto: !!previousUrl,
      picturesCount: originalPictures.length,
    });

    // ==================================================
    // CLOUDINARY UPLOAD
    // ==================================================

    const result = await new Promise(
      (resolve, reject) => {
        const stream =
          cloudinary.uploader.upload_stream(
            {
              folder: "profile_pictures",
            },
            (error, result) =>
              error
                ? reject(error)
                : resolve(result)
          );

        stream.end(file.buffer);
      }
    );

    uploadedUrl = result?.secure_url;

    if (
      typeof uploadedUrl !== "string" ||
      !uploadedUrl
    ) {
      throw new Error(
        "Cloudinary did not return a photo URL"
      );
    }

    // DIJAGNOSTIKA 3
    debug("[CLOUDINARY UPLOAD OK]", {
      hasUrl: true,
    });

    // ==================================================
    // EVIDENCIJA STARE FOTOGRAFIJE
    // ==================================================

    if (
      previousUrl &&
      previousUrl !== uploadedUrl
    ) {
      await queueMediaCleanup(
        previousUrl,
        "profile_photo_replaced"
      );
    }

    // ==================================================
    // ZASTITA OD ISTOVREMENIH IZMENA
    // ==================================================

    const picturesFilter = originalPictures.length
      ? {
          profilePictures: originalPictures,
        }
      : {
          $or: [
            { profilePictures: [] },
            {
              profilePictures: {
                $exists: false,
              },
            },
            { profilePictures: null },
          ],
        };

    user.$where = {
      $and: [
        user.$where || {},
        picturesFilter,
      ],
    };

    // ==================================================
    // ZAMENA ILI DODAVANJE FOTOGRAFIJE
    // ==================================================

    if (replacing) {
      user.profilePictures.set(
        position,
        uploadedUrl
      );
    } else {
      user.profilePictures.push(
        uploadedUrl
      );
    }

    user.avatar =
      user.profilePictures[0] || null;

    await user.save();

    profileSaved = true;

    user.$where = undefined;

    // DIJAGNOSTIKA 4
    debug("[PROFILE SAVE OK]", {
      picturesCount:
        user.profilePictures.length,
      replacing,
    });

    // ==================================================
    // PROVERA VERIFIKACIONOG BEDZA
    // ==================================================

    let verificationRevoked = false;

    try {
      const r =
        await revokeIfMainPhotoChanged({
          user,
          io: global.io,
        });

      verificationRevoked = r.revoked;

    } catch (e) {
      console.error(
        "[UPLOAD] photo binding failed:",
        e.name
      );
    }

    // ==================================================
    // USPESAN ODGOVOR
    // ==================================================

    return res.status(200).json({
      message: "Image uploaded successfully",
      imageUrl: uploadedUrl,
      verificationRevoked,
    });

  } catch (error) {

    console.error("[UPLOAD ERROR]", {
      name: error?.name,
      code: error?.code,
      hasUploadedUrl: !!uploadedUrl,
      profileSaved,
    });

    // Nepotvrdjen upis ne znaci da slika
    // nije sacuvana u bazi.
    // Evidentiramo je za naknadnu proveru,
    // bez automatskog brisanja.

    if (uploadedUrl && !profileSaved) {
      try {
        await queueMediaCleanup(
          uploadedUrl,
          "profile_upload_unconfirmed"
        );

      } catch (cleanupError) {
        console.error(
          "[UPLOAD] cleanup queue failed:",
          cleanupError.name
        );
      }
    }

    if (
      error.name === "VersionError" ||
      error.name === "DocumentNotFoundError"
    ) {
      return res.status(409).json({
        message:
          "Profile photos changed. Please try again.",
      });
    }

    return res.status(500).json({
      message: "Internal server error",
    });
  }
};