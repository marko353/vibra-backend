const crypto = require("crypto");
const cloudinary = require("../config/cloudinaryConfig");
const User = require("../models/User");
const {
  revokeIfMainPhotoChanged,
} = require("../services/verificationService");

// Evidencija kandidata: samo upis u MongoDB,
// bez fizickog brisanja.
async function queueMediaCleanup(imageUrl, reason) {
  if (typeof imageUrl !== "string" || !imageUrl) {
    return;
  }

  const id = crypto
    .createHash("sha256")
    .update(imageUrl)
    .digest("hex");

  const now = new Date();

  await User.db.collection("mediaCleanupJobs").updateOne(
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
          now.getTime() + 24 * 60 * 60 * 1000
        ),
      },
    },
    { upsert: true }
  );
}

exports.uploadProfilePicture = async (req, res) => {
  let uploadedUrl = null;
  let profileSaved = false;

  try {
    const file = req.file;
    const userId = req.user.id;

    if (!file) {
      return res.status(400).json({
        message: "No file uploaded",
      });
    }

    // Provera naloga PRE uploada.
    const user = await User.findById(userId);

    if (!user) {
      return res.status(404).json({
        message: "User not found",
      });
    }

    const originalPictures = Array.from(
      user.profilePictures || []
    );

    const position = Number.parseInt(
      req.body.position,
      10
    );

    const replacing =
      Number.isInteger(position) &&
      position >= 0 &&
      position < originalPictures.length;

    const previousUrl = replacing
      ? originalPictures[position]
      : null;

    const result = await new Promise((resolve, reject) => {
      const stream = cloudinary.uploader.upload_stream(
        {
          folder: "profile_pictures",
        },
        (error, result) =>
          error ? reject(error) : resolve(result)
      );

      stream.end(file.buffer);
    });

    uploadedUrl = result?.secure_url;

    if (
      typeof uploadedUrl !== "string" ||
      !uploadedUrl
    ) {
      throw new Error(
        "Cloudinary did not return a photo URL"
      );
    }

    // Kandidat se pamti PRE zamene,
    // kako referenca ne bi bila izgubljena.
    // Ako save ne uspe, kasnija provera ga
    // i dalje vidi kao aktivnu sliku.
    if (previousUrl && previousUrl !== uploadedUrl) {
      await queueMediaCleanup(
        previousUrl,
        "profile_photo_replaced"
      );
    }

    // Dodatni filter za save:
    // ne prepisuj listu promenjenu drugim zahtevom.
    // Zadrzavamo Mongoose save validaciju i middleware.
    const picturesFilter = originalPictures.length
      ? {
          profilePictures: originalPictures,
        }
      : {
          $or: [
            { profilePictures: [] },
            { profilePictures: { $exists: false } },
            { profilePictures: null },
          ],
        };

    user.$where = {
      $and: [
        user.$where || {},
        picturesFilter,
      ],
    };

    if (replacing) {
      user.profilePictures.set(
        position,
        uploadedUrl
      );
    } else {
      user.profilePictures.push(uploadedUrl);
    }

    user.avatar =
      user.profilePictures[0] || null;

    await user.save();

    profileSaved = true;

    // $where je potreban samo za ovaj save,
    // ne i za verifikaciju.
    user.$where = undefined;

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

    return res.status(200).json({
      message: "Image uploaded successfully",
      imageUrl: uploadedUrl,
      verificationRevoked,
    });

  } catch (error) {
    // MongoDB timeout ne dokazuje da save
    // nije izvrsen.
    // Zato se nova slika evidentira,
    // a ne brise automatski.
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

    console.error(
      "Error uploading profile picture:",
      error.name
    );

    return res.status(500).json({
      message: "Internal server error",
    });
  }
};