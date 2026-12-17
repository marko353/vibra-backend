const cloudinary = require("../config/cloudinaryConfig");
const User = require("../models/User");
const { revokeIfMainPhotoChanged } = require("../services/verificationService");

exports.uploadProfilePicture = async (req, res) => {
  try {
    const file = req.file;
    const userId = req.user.id;

    if (!file) {
      return res.status(400).json({ message: "No file uploaded" });
    }

    const result = await new Promise((resolve, reject) => {
      const stream = cloudinary.uploader.upload_stream(
        { folder: "profile_pictures" },
        (error, result) => (error ? reject(error) : resolve(result))
      );
      stream.end(file.buffer);
    });

    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    // Frontend šalje `position`: ako slot već ima sliku, zameni je, inače dodaj
    const position = Number.parseInt(req.body.position, 10);
    if (Number.isInteger(position) && position >= 0 && position < user.profilePictures.length) {
      user.profilePictures.set(position, result.secure_url);
    } else {
      user.profilePictures.push(result.secure_url);
    }
    user.avatar = user.profilePictures[0] || null;
    await user.save();

    // Ako je zamenjena glavna slika, bedž pada
    let verificationRevoked = false;
    try {
      const r = await revokeIfMainPhotoChanged({ user, io: global.io });
      verificationRevoked = r.revoked;
    } catch (e) {
      console.error("[UPLOAD] photo binding failed:", e.message);
    }

    res.status(200).json({
      message: "Image uploaded successfully",
      imageUrl: result.secure_url,
      verificationRevoked,
    });
  } catch (error) {
    console.error("Error uploading profile picture:", error);
    res.status(500).json({ message: "Internal server error" });
  }
};