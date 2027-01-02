const User = require("../models/User");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");
const Conversation = require("../models/Conversation");
const Message = require("../models/Message");
const Match = require("../models/Match");
const Report = require("../models/Report");
const {
  sendMatchNotification,
  sendMessageNotification,
  sendLikeNotification,
} = require("../notificationService");
const {
  consumeSuperLike,
  refundSuperLike,
  isPremiumActive,
} = require("../utils/superLikes");
const {
  queueMediaCleanup: queueProfilePhotoCleanup,
} = require("../services/mediaCleanupService");
const { sendReportEmail } = require("../utils/sendReportEmail");
const mongoose = require("mongoose");
const {
  revokeIfMainPhotoChanged,
  handleProfilePhotoDeleted,
} = require("../services/verificationService");
const VerificationAttempt = require("../models/VerificationAttempt");

const {
  moderateText,
  rejectionPayload,
  unavailablePayload,
  ModerationUnavailableError,
} = require("../services/sightengineService");

// ================= KONSTANTE =================

const REWIND_REQUIRES_PREMIUM = true;
const UNLIMITED_KM = 200;
const MAX_POTENTIAL_MATCHES = 200;

const PUBLIC_PROFILE_FIELDS = `
  fullName
  profilePictures
  avatar
  birthDate
  bio
  relationshipType
  interests
  height
  languages
  horoscope
  familyPlans
  communicationStyle
  loveStyle
  pets
  drinks
  smokes
  workout
  diet
  jobTitle
  education
  location
  locationCity
  showLocation
  gender
  sexualOrientation
  verification.isVerified
`;

const REPORT_REASONS = [
  "Fake profile",
  "Inappropriate photos",
  "Harassment or offensive behavior",
  "Spam or scam",
  "Underage",
  "Other",
];

const DUMMY_HASH = bcrypt.hashSync(
  "dummy-password-for-timing",
  10
);

const isMongoConnected = () =>
  mongoose.connection.readyState === 1;

const isValidId = (id) =>
  typeof id === "string" &&
  mongoose.Types.ObjectId.isValid(id);

// ================= HELPER FUNKCIJE =================

function tryParseJSON(value) {
  if (typeof value !== "string") return value;

  try {
    return JSON.parse(value);
  } catch (e) {
    return value;
  }
}

function parseArrayLike(value) {
  if (Array.isArray(value)) return value;

  if (typeof value === "string") {
    const parsed = tryParseJSON(value);

    if (Array.isArray(parsed)) return parsed;

    return value
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }

  return [value];
}

async function safely(label, fn) {
  try {
    await fn();
  } catch (e) {
    console.error(
      `[Controller] ${label} failed:`,
      e.message
    );
  }
}

// Lajk se čuva kod druge strane.
async function getLikedByMeIds(userId, candidateIds = null) {
  const q = { likes: userId };

  if (candidateIds) {
    q._id = { $in: candidateIds };
  }

  const docs = await User.find(q)
    .select("_id")
    .lean();

  return docs.map((d) => d._id);
}

// Blokirani korisnici u oba smera.
async function getBlockedEitherWayIds(user) {
  const usersWhoBlockedMe = await User.find({
    blockedUsers: user._id,
  })
    .select("_id")
    .lean();

  return [
    ...(user.blockedUsers || []),
    ...usersWhoBlockedMe.map((u) => u._id),
  ];
}

async function getOrCreateConversation(
  userA,
  userB,
  participants
) {
  if (
    typeof Conversation.findOrCreateForPair === "function"
  ) {
    return Conversation.findOrCreateForPair(
      userA,
      userB,
      participants
    );
  }

  let conversation = await Conversation.findOne({
    "participants.user": {
      $all: [userA, userB],
    },
  });

  if (!conversation) {
    conversation = await Conversation.create({
      participants:
        participants ||
        [{ user: userA }, { user: userB }],
    });
  }

  return conversation;
}


// ================= GEO FILTER =================

function buildGeoFilter(
  user,
  query,
  defaultDistanceKm = 200
) {
  if (!query.maxDistance) return null;

  const coords = resolveGeoCoords(user, query);
  if (!coords) return null;

  const requestedDistance = Number(query.maxDistance);

  const distanceKm =
    Number.isFinite(requestedDistance) &&
    requestedDistance > 0
      ? requestedDistance
      : defaultDistanceKm;

  if (
    !Number.isFinite(distanceKm) ||
    distanceKm <= 0 ||
    distanceKm >= UNLIMITED_KM
  ) {
    return null;
  }

  return {
    $near: {
      $geometry: {
        type: "Point",
        coordinates: coords,
      },
      $maxDistance: distanceKm * 1000,
    },
  };
}
function applyGeoFilter(filter, geoFilter) {
  if (!geoFilter) return false;

  const { $geometry, $maxDistance } = geoFilter.$near;

  filter.$or = [
    {
      location: {
        $geoWithin: {
          $centerSphere: [
            $geometry.coordinates,
            $maxDistance / 6378100,
          ],
        },
      },
    },
    {
      "location.coordinates.0": {
        $exists: false,
      },
    },
    {
      "location.coordinates": [0, 0],
    },
  ];

  return true;
}

function isValidCoords(c) {
  if (!Array.isArray(c) || c.length !== 2) return false;

  const validNumbers = c.every((n) =>
    (
      typeof n === "number" ||
      (typeof n === "string" && n.trim() !== "")
    ) &&
    Number.isFinite(Number(n))
  );

  if (!validNumbers) return false;

  const [lon, lat] = c.map(Number);

  return (
    lon >= -180 && lon <= 180 &&
    lat >= -90 && lat <= 90 &&
    !(lon === 0 && lat === 0)
  );
}

function resolveGeoCoords(user, query = {}) {
  const queryCoords = [
    query.longitude,
    query.latitude
  ];

  if (isValidCoords(queryCoords)) {
    return queryCoords.map(Number);
  }

  const savedCoords = user?.location?.coordinates;

  return isValidCoords(savedCoords)
    ? savedCoords.map(Number)
    : null;
}

function distanceBetween(myCoords, theirLocation) {
  const theirCoords = theirLocation?.coordinates;

  if (
    !isValidCoords(myCoords) ||
    !isValidCoords(theirCoords)
  ) {
    return null;
  }

  const toRad = (d) =>
    (Number(d) * Math.PI) / 180;

  const [lon1, lat1] = myCoords;
  const [lon2, lat2] = theirCoords;

  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);

  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) *
      Math.cos(toRad(lat2)) *
      Math.sin(dLon / 2) ** 2;

  const km =
    6371 *
    2 *
    Math.atan2(
      Math.sqrt(a),
      Math.sqrt(1 - a)
    );

  return km < 1 ? 0 : Math.round(km);
}

function withDistance(profile, myCoords) {
  profile.distanceKm = profile.showLocation
    ? distanceBetween(myCoords, profile.location)
    : null;

  return profile;
}

function toPublicProfile(doc, myCoords) {
  withDistance(doc, myCoords);

  const city = doc.showLocation
    ? doc.locationCity || null
    : null;

  delete doc.location;

  doc.locationCity = city;

  if (city) {
    doc.location = {
      locationCity: city,
    };
  }

  return doc;
}


// ================= FINALIZE MATCH =================
async function finalizeMatch(userId, targetId) {
  const userIsFirst =
    String(userId) <= String(targetId);

  const firstId = userIsFirst
    ? userId
    : targetId;

  const secondId = userIsFirst
    ? targetId
    : userId;

  const contains = (list, id) =>
    (list || []).some(
      (value) => value.equals(id)
    );

  const buildUpdate = (otherId, isSwiper) => ({
    $addToSet: {
      matches: otherId,
    },
    $pull: {
      likes: otherId,
      superLikedBy: otherId,
      unseenSuperLikes: otherId,
      seenSuperLikes: otherId,
    },
    ...(isSwiper && {
      $unset: {
        lastSwipe: "",
      },
    }),
  });

  const session = await mongoose.startSession();

  let result = {
    won: false,
    code: null,
  };

  try {
    await session.withTransaction(async () => {
      result = {
        won: false,
        code: null,
      };

      // Ponovna provera trenutnog stanja korisnika.
      const firstUser = await User.findById(firstId)
        .select("matches likes blockedUsers")
        .session(session)
        .lean();

      const secondUser = await User.findById(secondId)
        .select("matches likes blockedUsers")
        .session(session)
        .lean();

      if (!firstUser || !secondUser) {
        result.code = "MATCH_STATE_CHANGED";
        return;
      }

      // Provera blokade u oba smera.
      if (
        contains(firstUser.blockedUsers, secondId) ||
        contains(secondUser.blockedUsers, firstId)
      ) {
        result.code = "BLOCKED";
        return;
      }

      const firstMatched = contains(
        firstUser.matches,
        secondId
      );

      const secondMatched = contains(
        secondUser.matches,
        firstId
      );

      // Match je vec uspesno kreiran.
      if (firstMatched && secondMatched) {
        return;
      }

      // Stanje mora biti uskladjeno.
      // Obostrani Like i dalje mora da postoji.
      if (
        firstMatched ||
        secondMatched ||
        !contains(firstUser.likes, secondId) ||
        !contains(secondUser.likes, firstId)
      ) {
        result.code = "MATCH_STATE_CHANGED";
        return;
      }

      const first = await User.updateOne(
        {
          _id: firstId,
          blockedUsers: { $ne: secondId },
          matches: { $ne: secondId },
          likes: secondId,
        },
        buildUpdate(secondId, userIsFirst),
        { session }
      );

      if (first.modifiedCount !== 1) {
        throw new Error(
          "Match state changed during update"
        );
      }

      const second = await User.updateOne(
        {
          _id: secondId,
          blockedUsers: { $ne: firstId },
          matches: { $ne: firstId },
          likes: firstId,
        },
        buildUpdate(firstId, !userIsFirst),
        { session }
      );

      if (second.modifiedCount !== 1) {
        throw new Error(
          "Match state changed during update"
        );
      }

      result.won = true;
    });

    return result;
  } finally {
    await session.endSession();
  }
}
// ================= LOGIN =================

exports.login = async (req, res) => {
  try {
    const { email, password } = req.body;

    if (
      typeof email !== "string" ||
      typeof password !== "string" ||
      !email ||
      !password
    ) {
      return res.status(400).json({
        message: "Email and password are required",
      });
    }

    const user = await User.findOne({
      email,
    }).select("+password");

    const hash =
      user && typeof user.password === "string"
        ? user.password
        : DUMMY_HASH;

    const isMatch = await bcrypt.compare(
      password,
      hash
    );

    if (!user || !user.password || !isMatch) {
      return res.status(401).json({
        message: "Invalid email or password",
      });
    }

    const token = jwt.sign(
      { id: user._id },
      process.env.JWT_SECRET,
      { expiresIn: "20d" }
    );

    const safeUser = user.toObject();

    delete safeUser.password;

    res.status(200).json({
      token,
      user: safeUser,
    });
  } catch (error) {
    console.error(
      "[Controller] LOGIN - Error:",
      error
    );

    res.status(500).json({
      message: "Server error",
    });
  }
};

// ================= GET ALL USERS =================

exports.getAllUsers = async (req, res) => {
  try {
    const me = await User.findById(req.user.id)
      .select("blockedUsers")
      .lean();

    if (!me) {
      return res.status(404).json({
        message: "User not found",
      });
    }

    const excluded =
      await getBlockedEitherWayIds(me);

    const filter = {
      _id: {
        $nin: [me._id, ...excluded],
      },
    };

    if (
      req.query.gender === "male" ||
      req.query.gender === "female"
    ) {
      filter.gender = req.query.gender;
    }

    const lat = Number(req.query.latitude);
    const lon = Number(req.query.longitude);

    const hasCoords =
      req.query.latitude !== undefined &&
      req.query.longitude !== undefined &&
      Number.isFinite(lat) &&
      Number.isFinite(lon);

    if (req.query.maxDistance && hasCoords) {
      filter.location = {
        $near: {
          $geometry: {
            type: "Point",
            coordinates: [lon, lat],
          },
          $maxDistance:
            Number(req.query.maxDistance) * 1000 ||
            200000,
        },
      };
    }

    let users = await User.find(
      filter,
      "fullName profilePictures birthDate avatar location locationCity showLocation height relationshipType education jobTitle horoscope workout interests pets drinks smokes gender"
    )
      .limit(MAX_POTENTIAL_MATCHES)
      .lean();

    const myCoords = hasCoords
      ? [lon, lat]
      : null;

    users = users.map((u) =>
      toPublicProfile(u, myCoords)
    );

    res.status(200).json({
      users,
    });
  } catch (error) {
    console.error(
      "[Controller] GET ALL USERS - Error:",
      error
    );

    res.status(500).json({
      message: "Server error",
    });
  }
};

// ================= GET PROFILE =================

exports.getProfile = async (req, res) => {
  if (!isMongoConnected()) {
    console.error(
      "[GET PROFILE] MongoDB not connected"
    );

    return res.status(503).json({
      message:
        "Database unavailable. Please try again later.",
    });
  }

  try {
    const user = await User.findById(req.user.id)
      .select("-password")
      .lean();

    if (!user) {
      console.warn(
        `[GET PROFILE] User not found: ${req.user.id}`
      );

      return res.status(404).json({
        message: "User not found",
      });
    }

    res.status(200).json(user);
  } catch (error) {
    console.error(
      "[Controller] GET PROFILE - Error:",
      error.message
    );

    if (
      error.name === "MongooseError" ||
      error.name === "MongoNetworkError"
    ) {
      return res.status(503).json({
        message:
          "Database unavailable. Please try again later.",
      });
    }

    res.status(500).json({
      message: "Server error",
    });
  }
};

// ================= GET PROFILE BY ID =================

exports.getProfileById = async (req, res) => {
  try {
    const { userId } = req.params;

    if (!mongoose.Types.ObjectId.isValid(userId)) {
      return res.status(400).json({
        message: "Nevalidan korisnik",
      });
    }

    if (String(userId) === String(req.user.id)) {
      const me = await User.findById(userId)
        .select("-password")
        .lean();

      if (!me) {
        return res.status(404).json({
          message: "User not found",
        });
      }

      return res.status(200).json(me);
    }

    const [viewer, target] = await Promise.all([
      User.findById(req.user.id)
        .select("location blockedUsers")
        .lean(),

      User.findById(userId)
        .select(
          `${PUBLIC_PROFILE_FIELDS} blockedUsers`
        )
        .lean(),
    ]);

    if (!viewer || !target) {
      return res.status(404).json({
        message: "User not found",
      });
    }

    const blocked =
      (viewer.blockedUsers || []).some((id) =>
        id.equals(target._id)
      ) ||
      (target.blockedUsers || []).some((id) =>
        id.equals(viewer._id)
      );

    if (blocked) {
      return res.status(404).json({
        message: "User not found",
      });
    }

    delete target.blockedUsers;

    return res.status(200).json(
      toPublicProfile(
        target,
        viewer.location?.coordinates
      )
    );
  } catch (error) {
    console.error(
      "[Controller] GET PROFILE BY ID - Error:",
      error
    );

    res.status(500).json({
      message: "Server error",
    });
  }
};

// ================= UPDATE PROFILE =================

exports.updateProfile = async (req, res) => {
  try {
    const userId = req.user.id;
    let updateData = req.body;

    if (
      !updateData ||
      typeof updateData !== "object" ||
      Array.isArray(updateData)
    ) {
      return res.status(400).json({
        message: "Nevalidan zahtev",
      });
    }

    if (
      updateData.field &&
      updateData.value !== undefined
    ) {
      updateData = {
        [updateData.field]: updateData.value,
      };
    }

    if (
      updateData.gender &&
      !["male", "female", "other"].includes(
        updateData.gender
      )
    ) {
      return res.status(400).json({
        message:
          'Pol može biti samo "male", "female" ili "other".',
      });
    }

    const allowedUpdates = [
      "bio",
      "jobTitle",
      "education",
      "location",
      "showLocation",
      "gender",
      "sexualOrientation",
      "relationshipType",
      "horoscope",
      "familyPlans",
      "communicationStyle",
      "loveStyle",
      "pets",
      "drinks",
      "smokes",
      "workout",
      "diet",
      "height",
      "languages",
      "interests",
      "notifications",
    ];

    const finalUpdatePayload = {};

    Object.keys(updateData).forEach((key) => {
      if (allowedUpdates.includes(key)) {
        finalUpdatePayload[key] = updateData[key];
      }
    });

    for (const key of ["bio", "jobTitle"]) {
      if (
        finalUpdatePayload[key] !== undefined &&
        typeof finalUpdatePayload[key] !== "string"
      ) {
        return res.status(400).json({
          message: `Nevalidno polje: ${key}`,
        });
      }
    }

    if (updateData.locationCity !== undefined) {
      if (
        typeof updateData.locationCity !== "string" ||
        updateData.locationCity.length > 100
      ) {
        return res.status(400).json({
          message: "Nevalidan grad",
        });
      }

      finalUpdatePayload.locationCity =
        updateData.locationCity;
    }

    if (finalUpdatePayload.location) {
      const loc = finalUpdatePayload.location;

      const lat = Number(loc.latitude);
      const lon = Number(loc.longitude);

      if (
        Number.isFinite(lat) &&
        Number.isFinite(lon) &&
        !(lat === 0 && lon === 0)
      ) {
        finalUpdatePayload.location = {
          type: "Point",
          coordinates: [lon, lat],
        };

        if (
          !finalUpdatePayload.locationCity &&
          typeof loc.locationCity === "string"
        ) {
          finalUpdatePayload.locationCity =
            loc.locationCity.slice(0, 100);
        }
      } else if (
        Array.isArray(loc.coordinates) &&
        loc.coordinates.length === 2 &&
        loc.coordinates.every((n) =>
          Number.isFinite(Number(n))
        )
      ) {
        finalUpdatePayload.location = {
          type: "Point",
          coordinates: loc.coordinates.map(Number),
        };
      } else {
        delete finalUpdatePayload.location;
      }
    }

    const textFields = ["bio", "jobTitle"].filter(
      (k) =>
        typeof finalUpdatePayload[k] === "string" &&
        finalUpdatePayload[k].trim()
    );

    if (textFields.length > 0) {
      const current = await User.findById(userId)
        .select("bio jobTitle")
        .lean();

      const changedText = textFields
        .filter(
          (k) =>
            finalUpdatePayload[k].trim() !==
            (current?.[k] || "").trim()
        )
        .map((k) => finalUpdatePayload[k])
        .join("\n");

      if (changedText) {
        try {
          const { ok, reasons, matches } =
            await moderateText(changedText);

          if (!ok) {
            console.warn(
              `[MODERATION] Tekst profila odbijen (user ${userId}):`,
              reasons,
              matches
            );
          }
        } catch (err) {
          if (
            err instanceof ModerationUnavailableError
          ) {
            console.error(
              "[MODERATION] Sightengine nedostupan:",
              err.message
            );

            return res.status(503).json(
              unavailablePayload("text")
            );
          }

          throw err;
        }
      }
    }

    if (Object.keys(finalUpdatePayload).length === 0) {
      const user = await User.findById(userId)
        .select("-password")
        .lean();

      return res.status(200).json(user);
    }

    const updatedUser =
      await User.findByIdAndUpdate(
        userId,
        {
          $set: finalUpdatePayload,
        },
        {
          new: true,
          runValidators: true,
        }
      )
        .select("-password")
        .lean();

    if (!updatedUser) {
      return res.status(404).json({
        message: "User not found.",
      });
    }

    return res.status(200).json(updatedUser);
  } catch (error) {
    console.error(
      "[Controller] UPDATE PROFILE - Error:",
      error
    );

    return res.status(500).json({
      message: "Server error",
    });
  }
};

// ================= DELETE PROFILE PICTURE =================

// Evidencija fotografija za naknadno ciscenje.
// Fajl se ovde NE brise sa Cloudinary-ja.



exports.deleteProfilePicture = async (req, res) => {
  try {
    const { imageUrl } = req.body || {};

    if (typeof imageUrl !== "string" || !imageUrl) {
      return res.status(400).json({
        message: "Nevalidna slika",
      });
    }

    const user = await User.findById(req.user.id);

    if (!user) {
      return res.status(404).json({
        message: "User not found",
      });
    }

    const originalPictures = Array.from(user.profilePictures || []);
    const ownsPhoto = originalPictures.includes(imageUrl);

    console.log("[DELETE PHOTO TEST]", {
      database: User.db.name,
      ownsPhoto,
      picturesCount: originalPictures.length,
    });

    // Ne diraj tudje ili vec uklonjene slike.
    if (!ownsPhoto) {
      return res.status(200).json({
        message: "Image deleted",
        verificationRevoked: false,
      });
    }

    // Evidentiraj kandidata pre uklanjanja reference.
    await queueProfilePhotoCleanup(
      imageUrl,
      "profile_photo_deleted"
    );

    const pictures = originalPictures.filter(
      (pic) => pic !== imageUrl
    );

    // Ne prepisuj listu koja je u medjuvremenu promenjena.
    user.$where = {
      $and: [
        user.$where || {},
        { profilePictures: originalPictures },
      ],
    };

    user.profilePictures = pictures;
    user.avatar = pictures[0] || null;

    await user.save();
    user.$where = undefined;

    console.log("[DELETE PHOTO SAVE OK]", {
      picturesCount: pictures.length,
    });

    let verificationRevoked = false;

    await safely("photo binding", async () => {
      const result = await handleProfilePhotoDeleted({
        user,
        deletedPhotoId: imageUrl,
        io: global.io,
      });

      verificationRevoked = result.revoked;
    });

    return res.status(200).json({
      message: "Image deleted",
      verificationRevoked,
    });

  } catch (error) {
    console.error(
      "[Controller] DELETE PROFILE PICTURE - Error:",
      error.name
    );

    if (
      error.name === "VersionError" ||
      error.name === "DocumentNotFoundError"
    ) {
      return res.status(409).json({
        message: "Profile photos changed. Please try again.",
      });
    }

    return res.status(500).json({
      message: "Server error",
    });
  }
};
// ================= REORDER PROFILE PICTURES =================

exports.reorderProfilePictures = async (req, res) => {
  try {
    const { pictures } = req.body;

    if (
      !Array.isArray(pictures) ||
      pictures.some((p) => typeof p !== "string")
    ) {
      return res.status(400).json({
        message: "Nevalidan format slika",
      });
    }

    const user = await User.findById(req.user.id);

    if (!user) {
      return res.status(404).json({
        message: "Korisnik nije pronađen",
      });
    }

    const current = [
      ...(user.profilePictures || []),
    ].sort();

    const incoming = [...pictures].sort();

    const samePictures =
      current.length === incoming.length &&
      current.every((p, i) => p === incoming[i]);

    if (!samePictures) {
      return res.status(400).json({
        message: "Nevalidan skup slika",
      });
    }

    const originalPictures = Array.from(
  user.profilePictures || []
);

user.$where = {
  $and: [
    user.$where || {},
    { profilePictures: originalPictures },
  ],
};

user.profilePictures = pictures;
user.avatar = pictures[0] || null;

await user.save();

user.$where = undefined;


    let verificationRevoked = false;

    await safely("photo binding", async () => {
      const result =
        await revokeIfMainPhotoChanged({
          user,
          io: global.io,
        });

      verificationRevoked = result.revoked;
    });

    return res.json({
      success: true,
      profilePictures: pictures,
      verificationRevoked,
    });
  } catch (error) {
    console.error(
      "[REORDER PROFILE PICTURES ERROR]",
      error
    );
    if (
  error.name === "VersionError" ||
  error.name === "DocumentNotFoundError"
) {
  return res.status(409).json({
    message: "Profile photos changed. Please try again.",
  });
}

    return res.status(500).json({
      message: "Greška pri promeni redosleda slika",
    });
  }
};

// ================= AGE FILTER =================

// Datum rođenja predstavlja kalendarski dan u UTC-u.
// Raspon uključuje celu najmlađu i najstariju dozvoljenu godinu života.
function getBirthDateRange(min, max, now = new Date()) {
  const minAge = Number.isFinite(Number(min))
    ? Math.max(18, Math.trunc(Number(min)))
    : 18;

  const maxAge = Number.isFinite(Number(max))
    ? Math.trunc(Number(max))
    : 99;

  const cutoff = (yearsAgo) => {
    const year = now.getUTCFullYear() - yearsAgo;
    const month = now.getUTCMonth();

    const lastDay = new Date(
      Date.UTC(year, month + 1, 0)
    ).getUTCDate();

    return new Date(
      Date.UTC(
        year,
        month,
        Math.min(now.getUTCDate(), lastDay)
      )
    );
  };

  const minBirthDate = cutoff(maxAge + 1);
  minBirthDate.setUTCDate(minBirthDate.getUTCDate() + 1);

  const maxBirthDate = cutoff(minAge);
  maxBirthDate.setUTCHours(23, 59, 59, 999);

  return { minBirthDate, maxBirthDate };
}
// ================= POTENTIAL MATCHES =================

exports.getPotentialMatches = async (req, res) => {
  try {
    const user = await User.findById(
      req.user.id
    ).lean();

    if (!user) {
      return res.status(404).json({
        message: "User not found",
      });
    }

    if (
      req.query.refresh === "true" &&
      (user.dislikes || []).length > 0
    ) {
      await User.updateOne(
        { _id: user._id },
        { $set: { dislikes: [] } }
      );

      user.dislikes = [];
    }

    const { minAge, maxAge, gender } = req.query;

    const min = Number(minAge) || 18;
    const max = Number(maxAge) || 99;

   const { minBirthDate, maxBirthDate } =
  getBirthDateRange(min, max);

    const blockedIds =
      await getBlockedEitherWayIds(user);

    const likedByMe =
      await getLikedByMeIds(user._id);

    const filter = {
      _id: {
        $nin: [
          user._id,
          ...(user.matches || []),
          ...blockedIds,
          ...likedByMe,
          ...(user.dislikes || []),
        ],
      },
      birthDate: {
        $gte: minBirthDate,
        $lte: maxBirthDate,
      },
    };

    if (gender === "male" || gender === "female") {
      filter.gender = gender;
    }

    applyGeoFilter(
      filter,
      buildGeoFilter(user, req.query)
    );

    let potentialMatches = await User.find(filter)
      .select(PUBLIC_PROFILE_FIELDS)
      .limit(MAX_POTENTIAL_MATCHES)
      .lean();

    const myCoords = resolveGeoCoords(user, req.query);

    potentialMatches = potentialMatches.map((u) =>
      toPublicProfile(u, myCoords)
    );

    res.status(200).json({
      users: potentialMatches,
    });
  } catch (error) {
    console.error("[MATCHES] Error:", error);

    res.status(500).json({
      message: "Server error",
    });
  }
};

// ================= DISCOVER =================

const DISCOVER_BATCH_WINDOW_MS =
  24 * 60 * 60 * 1000;

const DISCOVER_SECTION_LIMIT = 3;
const DISCOVER_NEW_LIMIT = 2;

const DISCOVER_NEW_WINDOW_MS =
  7 * 24 * 60 * 60 * 1000;

const DISCOVER_CANDIDATE_POOL_SIZE = 60;

const DISCOVER_SELECT_FIELDS =
  PUBLIC_PROFILE_FIELDS;

function countSharedInterests(
  userInterests = [],
  candidateInterests = []
) {
  const userSet = new Set(
    (userInterests || []).map((i) =>
      String(i).toLowerCase()
    )
  );

  return (candidateInterests || []).filter((i) =>
    userSet.has(String(i).toLowerCase())
  ).length;
}

function toDiscoverProfile(
  doc,
  liked = false,
  myCoords = null
) {
  const out = {
    ...doc,
    liked,
  };

  withDistance(out, myCoords);

  delete out.location;

  if (!out.showLocation) {
    out.locationCity = null;
  }

  return out;
}

async function buildDiscoverBaseFilter(user) {
  const ageRange =
    user.filters?.ageRange || [18, 99];

  const min = ageRange[0] || 18;
  const max = ageRange[1] || 99;

  const { minBirthDate, maxBirthDate } =
    getBirthDateRange(min, max);

  const blockedIds =
    await getBlockedEitherWayIds(user);

  const filter = {
    _id: {
      $nin: [
        user._id,
        ...(user.matches || []),
        ...blockedIds,
      ],
    },
    birthDate: {
      $gte: minBirthDate,
      $lte: maxBirthDate,
    },
  };

  const likedByMe =
    await getLikedByMeIds(user._id);

  filter._id.$nin.push(
    ...likedByMe,
    ...(user.dislikes || [])
  );

  const genderFilter = user.filters?.gender;

  if (
    genderFilter === "male" ||
    genderFilter === "female"
  ) {
    filter.gender = genderFilter;
  }

  // Discover nema geografsko ograničenje.

  return filter;
}

exports.getDiscoverFeed = async (req, res) => {
  try {
    // Najviše tri pokušaja generisanja i završno čitanje.
    for (let attempt = 0; attempt < 4; attempt++) {
      const user = await User.findById(req.user.id).lean();

      if (!user) {
        return res.status(404).json({
          message: "User not found",
        });
      }

      const now = Date.now();

      const myCoords = resolveGeoCoords(user, req.query);

      const batchGeneratedAt =
        user.discoverBatchGeneratedAt
          ? user.discoverBatchGeneratedAt.getTime()
          : null;

      const batchIsFresh =
        batchGeneratedAt !== null &&
        now - batchGeneratedAt >= 0 &&
        now - batchGeneratedAt < DISCOVER_BATCH_WINDOW_MS;

      let recommendedIds =
        user.discoverRecommendedIds || [];

      let sameGoalsIds =
        user.discoverSameGoalsIds || [];

      let newIds =
        user.discoverNewIds || [];

      let generatedAt =
        user.discoverBatchGeneratedAt;

      if (!batchIsFresh) {
        if (attempt === 3) break;

        const filter = await buildDiscoverBaseFilter(user);

        const candidates = await User.find(filter)
          .select(DISCOVER_SELECT_FIELDS)
          .limit(DISCOVER_CANDIDATE_POOL_SIZE)
          .lean();

        // Recommended
        const scored = candidates.map((candidate) => {
          const sharedInterests =
            countSharedInterests(
              user.interests,
              candidate.interests
            );

          const relationshipBonus =
            user.relationshipType &&
            candidate.relationshipType ===
              user.relationshipType
              ? 2
              : 0;

          return {
            candidate,
            score:
              sharedInterests +
              relationshipBonus,
          };
        });

        scored.sort((a, b) => b.score - a.score);

        const recommended = scored
          .slice(0, DISCOVER_SECTION_LIMIT)
          .map((s) => s.candidate);

        recommendedIds = recommended.map(
          (c) => c._id
        );

        // Same dating goals
        const recommendedSet = new Set(
          recommendedIds.map((id) =>
            id.toString()
          )
        );

        const sameGoals =
          user.relationshipType
            ? candidates
                .filter(
                  (c) =>
                    c.relationshipType ===
                      user.relationshipType &&
                    !recommendedSet.has(
                      c._id.toString()
                    )
                )
                .slice(
                  0,
                  DISCOVER_SECTION_LIMIT
                )
            : [];

        sameGoalsIds = sameGoals.map(
          (c) => c._id
        );

        // New to Vibra
        const usedIds = [
          ...recommendedIds,
          ...sameGoalsIds,
        ];

        const newMembers = await User.find({
          ...filter,
          _id: {
            $nin: [
              ...filter._id.$nin,
              ...usedIds,
            ],
          },
          createdAt: {
            $gte: new Date(
              now - DISCOVER_NEW_WINDOW_MS
            ),
          },
        })
          .select(DISCOVER_SELECT_FIELDS)
          .limit(DISCOVER_NEW_LIMIT)
          .lean();

        newIds = newMembers.map((c) => c._id);

        generatedAt = new Date(now);

        // Upis je uslovan: druga instanca ili promena filtera
        // ne smeju biti prepisani starijim zahtevom.
        await User.updateOne(
          {
            _id: user._id,
            discoverBatchGeneratedAt:
              user.discoverBatchGeneratedAt ?? null,
            "filters.ageRange": {
              $eq: user.filters?.ageRange ?? null,
            },
            "filters.gender":
              user.filters?.gender ?? null,
          },
          {
            $set: {
              discoverBatchGeneratedAt: generatedAt,
              discoverRecommendedIds: recommendedIds,
              discoverSameGoalsIds: sameGoalsIds,
              discoverNewIds: newIds,
            },
          }
        );

        // Ponovo čitaj bazu čak i kada je upis uspeo.
        // Svi zahtevi koriste sačuvanu selekciju,
        // a ne lokalni rezultat.
        continue;
      }

      const usersWhoBlockedMe = await User.find({
        blockedUsers: user._id,
      })
        .select("_id")
        .lean();

      const excluded = [
        ...(user.matches || []),
        ...(user.blockedUsers || []),
        ...(user.dislikes || []),
        ...usersWhoBlockedMe.map((u) => u._id),
      ];

      const [
        recommendedDocs,
        sameGoalsDocs,
        newDocs,
        likedIds,
      ] = await Promise.all([
        User.find({
          _id: {
            $in: recommendedIds,
            $nin: excluded,
          },
        })
          .select(DISCOVER_SELECT_FIELDS)
          .lean(),

        User.find({
          _id: {
            $in: sameGoalsIds,
            $nin: excluded,
          },
        })
          .select(DISCOVER_SELECT_FIELDS)
          .lean(),

        User.find({
          _id: {
            $in: newIds,
            $nin: excluded,
          },
        })
          .select(DISCOVER_SELECT_FIELDS)
          .lean(),

        getLikedByMeIds(
          user._id,
          [
            ...recommendedIds,
            ...sameGoalsIds,
            ...newIds,
          ]
        ),
      ]);

      const likedSet = new Set(
        likedIds.map((id) => id.toString())
      );

      const orderBy = (docs, ids) => {
        const map = new Map(
          docs.map((d) => [
            d._id.toString(),
            d,
          ])
        );

        return ids
          .map((id) => map.get(id.toString()))
          .filter(Boolean)
          .map((d) =>
            toDiscoverProfile(
              d,
              likedSet.has(d._id.toString()),
              myCoords
            )
          );
      };

      return res.status(200).json({
        generatedAt:
          generatedAt.toISOString(),

        expiresAt: new Date(
          generatedAt.getTime() +
          DISCOVER_BATCH_WINDOW_MS
        ).toISOString(),

        recommended:
          orderBy(
            recommendedDocs,
            recommendedIds
          ),

        sameGoals:
          orderBy(
            sameGoalsDocs,
            sameGoalsIds
          ),

        newMembers:
          orderBy(
            newDocs,
            newIds
          ),
      });
    }

    return res.status(503).json({
      message: "Discover selection changed. Please try again.",
    });
  } catch (error) {
    console.error(
      "[Controller] GET DISCOVER FEED - Error:",
      error
    );

    res.status(500).json({
      message: "Server error",
    });
  }
};

// ================= SWIPE ACTION =================

exports.swipeAction = async (req, res) => {
  let superLikeConsumed = false;

  try {
    const {
      targetUserId,
      action,
    } = req.body;

    if (!isValidId(targetUserId)) {
      return res.status(400).json({
        message: "Nevalidan korisnik",
      });
    }

    if (
      !["like", "superlike", "dislike"].includes(
        action
      )
    ) {
      return res.status(400).json({
        message: "Nepoznata akcija",
      });
    }

    const user =
      await User.findById(req.user.id);

    const targetUser =
      await User.findById(targetUserId);

    if (!user || !targetUser) {
      return res.status(404).json({
        message: "Korisnik nije pronađen",
      });
    }

    if (user._id.equals(targetUser._id)) {
      return res.status(400).json({
        message:
          "Ne možeš swipe-ovati samog sebe.",
      });
    }

    const blockedEitherWay =
      (user.blockedUsers || []).some((id) =>
        id.equals(targetUser._id)
      ) ||
      (targetUser.blockedUsers || []).some((id) =>
        id.equals(user._id)
      );

    if (blockedEitherWay) {
      return res.status(403).json({
        code: "BLOCKED",
      });
    }

    // ================= DISLIKE =================

    if (action === "dislike") {
      await User.updateOne(
        { _id: user._id },
        {
          $addToSet: {
            dislikes: targetUser._id,
          },
          $pull: {
            likes: targetUser._id,
            superLikedBy: targetUser._id,
            unseenSuperLikes: targetUser._id,
            seenSuperLikes: targetUser._id,
          },
          $set: {
            lastSwipe: {
              targetUserId: targetUser._id,
              action: "dislike",

              wasLikedByTarget:
                (user.likes || []).some((id) =>
                  id.equals(targetUser._id)
                ),

              wasSuperLikedByTarget:
                (user.superLikedBy || []).some(
                  (id) =>
                    id.equals(targetUser._id)
                ),

              at: new Date(),
            },
          },
        }
      );

      return res.json({
        success: true,
        message: "Dislike sačuvan",
      });
    }

    // ================= LIKE / SUPERLIKE =================

    const isSuperLike =
      action === "superlike";

    if (
      (user.matches || []).some((id) =>
        id.equals(targetUser._id)
      )
    ) {
      const existing =
        await Conversation.findOne({
          "participants.user": {
            $all: [
              user._id,
              targetUser._id,
            ],
          },
        })
          .select("_id")
          .lean();

      return res.json({
        match: true,
        alreadyMatched: true,

        conversationId: existing
          ? existing._id.toString()
          : null,

        matchedUser: {
          _id: targetUser._id,
          fullName: targetUser.fullName,
          avatar: targetUser.avatar,
        },
      });
    }

    const alreadyLiked =
      (targetUser.likes || []).some((id) =>
        id.equals(user._id)
      );

    if (alreadyLiked && !isSuperLike) {
      return res.json({
        match: false,
        alreadyLiked: true,
        message: "Like sačuvan",
      });
    }

    let superLikeInfo = null;

    if (isSuperLike) {
      const alreadySuper =
        (targetUser.superLikedBy || []).some(
          (id) =>
            id.toString() ===
            user._id.toString()
        );

      if (alreadySuper) {
        return res.status(409).json({
          code: "ALREADY_SUPER_LIKED",
        });
      }

      superLikeInfo =
        await consumeSuperLike(user._id);

      if (!superLikeInfo.ok) {
        return res.status(403).json({
          code: superLikeInfo.reason,
          resetsAt:
            superLikeInfo.resetsAt || null,
        });
      }

      superLikeConsumed = true;
    }

    await User.updateOne(
      { _id: targetUser._id },
      {
        $addToSet: {
          likes: user._id,
          ...(isSuperLike && {
            superLikedBy: user._id,
            unseenSuperLikes: user._id,
          }),
        },
        ...(isSuperLike && {
          $pull: {
            seenSuperLikes: user._id,
          },
        }),
      }
    );

    const isMutualLike =
      !!(await User.exists({
        _id: user._id,
        likes: targetUser._id,
      }));

    // ================= MATCH =================

    if (isMutualLike) {
      if (isSuperLike) {
        await refundSuperLike(user._id);

        superLikeConsumed = false;
      }

     const { won, code } = await finalizeMatch(
  user._id,
  targetUser._id
);

if (code) {
  return res
    .status(code === "BLOCKED" ? 403 : 409)
    .json({
      match: false,
      code,
    });
}

      let conversationId = null;

      try {
        const conversation =
          await getOrCreateConversation(
            user._id,
            targetUser._id
          );

        conversationId =
          conversation._id.toString();
      } catch (e) {
        console.error(
          "❌ conversation error:",
          e
        );
      }

      if (won) {
        await safely("match socket", async () => {
          const targetSockets =
            global.onlineUsers?.get(
              targetUser._id.toString()
            );

          if (targetSockets) {
            targetSockets.forEach((sid) => {
              global.io.to(sid).emit("match", {
                userId: user._id,
                fullName: user.fullName,
                avatar: user.avatar,
                birthDate: user.birthDate,
              });
            });
          }
        });

        if (targetUser.fcmToken) {
          await safely("match push", () =>
            sendMatchNotification(
              targetUser,
              user,
              conversationId
            )
          );
        }
      }

      return res.json({
        match: true,
        conversationId,

        matchedUser: {
          _id: targetUser._id,
          fullName: targetUser.fullName,
          avatar: targetUser.avatar,
        },
      });
    }

    // ================= SAMO LIKE =================

    await User.updateOne(
      { _id: user._id },
      {
        $set: {
          lastSwipe: {
            targetUserId: targetUser._id,

            action: isSuperLike
              ? "superlike"
              : "like",

            wasLikedByTarget: false,
            wasSuperLikedByTarget: false,
            at: new Date(),
          },
        },
      }
    );

    await safely("like socket", async () => {
      const targetSockets =
        global.onlineUsers?.get(
          targetUser._id.toString()
        );

      if (targetSockets) {
        const likePayload = {
          fromUserId: user._id,
          fullName: user.fullName,
          avatar: user.avatar,
          birthDate: user.birthDate,
        };

        targetSockets.forEach((sid) => {
          global.io
            .to(sid)
            .emit(
              "likeReceived",
              likePayload
            );

          if (isSuperLike) {
            global.io
              .to(sid)
              .emit(
                "superLikeReceived",
                likePayload
              );
          }
        });
      }
    });

    if (targetUser.fcmToken) {
      await safely("like push", () =>
        sendLikeNotification(
          targetUser,
          user
        )
      );
    }

    return res.json({
      match: false,

      message: isSuperLike
        ? "Super Like sačuvan"
        : "Like sačuvan",

      ...(isSuperLike && {
        superLike: {
          remaining:
            superLikeInfo.remaining,
          resetsAt:
            superLikeInfo.resetsAt,
        },
      }),
    });
  } catch (error) {
    console.error(
      "[swipeAction] Kritična greška:",
      error.message
    );

    if (superLikeConsumed) {
      try {
        await refundSuperLike(req.user.id);
      } catch (refundError) {
        console.error(
          "[swipeAction] Povraćaj Super Like-a nije uspeo:",
          refundError.message
        );
      }
    }

    return res.status(500).json({
      message: "Server error",
    });
  }
};

// ================= UNDO SWIPE =================

exports.undoSwipe = async (req, res) => {
  try {
    const user =
      await User.findById(req.user.id);

    if (!user) {
      return res.status(404).json({
        message: "Korisnik nije pronađen",
      });
    }

    if (
      REWIND_REQUIRES_PREMIUM &&
      !isPremiumActive(user)
    ) {
      return res.status(403).json({
        code: "NOT_PREMIUM",
      });
    }

    const last = user.lastSwipe;

    if (!last || !last.targetUserId) {
      return res.status(404).json({
        code: "NOTHING_TO_UNDO",
      });
    }

    const targetId = last.targetUserId;

    // Rewind nije dozvoljen ako je profil obrisan ili blokiran.
    const targetUser = await User.findById(targetId)
      .select("blockedUsers")
      .lean();

    const blocked =
      (user.blockedUsers || []).some((id) =>
        id.equals(targetId)
      ) ||
      (targetUser?.blockedUsers || []).some((id) =>
        id.equals(user._id)
      );

    if (!targetUser || blocked) {
      await User.updateOne(
        {
          _id: user._id,
          "lastSwipe.targetUserId": targetId,
        },
        { $unset: { lastSwipe: "" } }
      );

      return res.status(404).json({
        code: "NOTHING_TO_UNDO",
      });
    }

    if (
      (user.matches || []).some((id) =>
        id.equals(targetId)
      )
    ) {
      await User.updateOne(
        { _id: user._id },
        { $unset: { lastSwipe: "" } }
      );

      return res.status(409).json({
        code: "ALREADY_MATCHED",
      });
    }

    if (last.action === "dislike") {
      const update = {
        $pull: {
          dislikes: targetId,
        },
        $unset: {
          lastSwipe: "",
        },
      };

      const toAdd = {};

      if (last.wasLikedByTarget) {
        toAdd.likes = targetId;
      }

      if (last.wasSuperLikedByTarget) {
        toAdd.superLikedBy = targetId;
      }

      if (Object.keys(toAdd).length > 0) {
        update.$addToSet = toAdd;
      }

      await User.updateOne(
        { _id: user._id },
        update
      );
    } else {
      await User.updateOne(
        { _id: targetId },
        {
          $pull: {
            likes: user._id,
            superLikedBy: user._id,
            unseenSuperLikes: user._id,
            seenSuperLikes: user._id,
          },
        }
      );

      if (last.action === "superlike") {
        await refundSuperLike(user._id);
      }

      await safely("retract socket", async () => {
        const targetSockets =
          global.onlineUsers?.get(
            targetId.toString()
          );

        if (targetSockets) {
          targetSockets.forEach((sid) => {
            global.io
              .to(sid)
              .emit("likeRetracted", {
                fromUserId: user._id,
              });
          });
        }
      });

      await User.updateOne(
        { _id: user._id },
        {
          $unset: {
            lastSwipe: "",
          },
        }
      );
    }

    return res.json({
      success: true,
      action: last.action,
    });
  } catch (error) {
    console.error(
      "[undoSwipe] Greška:",
      error.message
    );

    return res.status(500).json({
      message: "Server error",
    });
  }
};

// ================= GET MATCHES & CONVERSATIONS =================

exports.getMatchesAndConversations = async (req, res) => {
  try {
    const currentUser =
      await User.findById(req.user.id).lean();

    if (!currentUser) {
      return res.status(404).json({
        message: "Korisnik nije pronađen",
      });
    }

    const blockedByMe =
      (currentUser.blockedUsers || []).map(
        (id) => id.toString()
      );

    const conversations = await Conversation.find({
      "participants.user": currentUser._id,
    })
      .populate({
        path: "participants.user",
        select:
          "fullName avatar blockedUsers verification.isVerified",
      })
      .lean();

    const conversationsWithLastMessage =
      await Promise.all(
        conversations.map(async (conv) => {
          const lastMessage =
            await Message.findOne({
              conversationId: conv._id,
            })
              .sort({
                createdAt: -1,
              })
              .lean();

          return {
            ...conv,
            _lastMessage:
              lastMessage || null,
          };
        })
      );

    const newMatches = [];
    const existingConversations = [];

    for (
      const conv of conversationsWithLastMessage
    ) {
      const otherParticipant =
        conv.participants.find(
          (p) =>
            p.user &&
            !p.user._id.equals(
              currentUser._id
            )
        );

      if (
        !otherParticipant ||
        !otherParticipant.user
      ) {
        continue;
      }

      const otherUser =
        otherParticipant.user;

      const otherUserIdStr =
        otherUser._id.toString();

      const isBlockedByMe =
        blockedByMe.includes(otherUserIdStr);

      const isMeBlockedByOther =
        (otherUser.blockedUsers || [])
          .map((id) => id.toString())
          .includes(
            currentUser._id.toString()
          );

      if (isBlockedByMe || isMeBlockedByOther) {
        continue;
      }

      const chatUser = {
        _id: otherUser._id,
        fullName: otherUser.fullName,
        avatar: otherUser.avatar,

        isVerified: Boolean(
          otherUser.verification?.isVerified
        ),
      };

      const userStatus =
        conv.participants.find(
          (p) =>
            p.user &&
            p.user._id.equals(
              currentUser._id
            )
        );

      if (!userStatus) continue;

      const lastMsg = conv._lastMessage;
      const hasMessages = !!lastMsg;

      if (hasMessages) {
        existingConversations.push({
          chatId: conv._id.toString(),
          user: chatUser,

          lastMessage: {
            text:
              lastMsg.type === "voice"
                ? "🎤 Voice message"
                : lastMsg.text || "...",

            type:
              lastMsg.type || "text",

            timestamp:
              lastMsg.createdAt,
          },

          has_unread:
            !!userStatus.has_unread_messages,
        });
      } else {
        newMatches.push({
          ...chatUser,
          chatId: conv._id.toString(),

          has_unread:
            !!userStatus.is_new,
        });
      }
    }

    existingConversations.sort((a, b) => {
      const timeA =
        a.lastMessage?.timestamp
          ? new Date(
              a.lastMessage.timestamp
            ).getTime()
          : 0;

      const timeB =
        b.lastMessage?.timestamp
          ? new Date(
              b.lastMessage.timestamp
            ).getTime()
          : 0;

      return timeB - timeA;
    });

    res.status(200).json({
      newMatches,
      conversations:
        existingConversations,
    });
  } catch (error) {
    console.error(
      "[GET MATCHES & CONVERSATIONS] Error:",
      error
    );

    res.status(500).json({
      message: "Greška servera",
    });
  }
};

// ================= GET MESSAGES =================
exports.getMessages = async (req, res) => {
  try {
    const { chatId } = req.params;
    const userId = req.user.id;

    if (!mongoose.Types.ObjectId.isValid(chatId)) {
      return res.status(400).json({
        message: "Nevalidan chatId.",
      });
    }

    const conversationExists =
      await Conversation.exists({
        _id: chatId,
        "participants.user": userId,
      });

    if (!conversationExists) {
      return res.status(200).json([]);
    }

    const { limit, before } = req.query;

    const requestedLimit =
      typeof limit === "string" || typeof limit === "number"
        ? Number(limit)
        : NaN;

    const pageSize =
      Number.isInteger(requestedLimit) && requestedLimit > 0
        ? Math.min(requestedLimit, 100)
        : 40;

    const filter = {
      conversationId: chatId,
    };

    if (before !== undefined) {
      if (
        typeof before !== "string" ||
        !/^[a-fA-F0-9]{24}$/.test(before) ||
        !mongoose.Types.ObjectId.isValid(before)
      ) {
        return res.status(400).json({
          message: "Nevalidan before parametar.",
        });
      }

      filter._id = {
        $lt: new mongoose.Types.ObjectId(before),
      };
    }

    // Frontend koristi najmanji ObjectId kao kursor.
    // Redosled i uslov paginacije koriste isto polje.
    const messages = await Message.find(filter)
      .sort({ _id: -1 })
      .limit(pageSize);

    return res.status(200).json(messages);
  } catch (error) {
    console.error(
      "[Controller] GET MESSAGES - Error:",
      error
    );

    return res.status(500).json({
      message:
        "Greška na serveru prilikom dohvatanja poruka.",
    });
  }
};
// ================= POST MESSAGE =================

exports.postMessage = async (req, res) => {
  try {
    const senderId = req.user.id;
    const { chatId: chatIdParam } = req.params;
    const { recipientId } = req.body;

    const text =
      typeof req.body.text === "string"
        ? req.body.text.trim()
        : "";

    if (!text) {
      return res.status(400).json({
        message: "Poruka ne može biti prazna.",
      });
    }

    if (text.length > 2000) {
      return res.status(400).json({
        message: "Poruka je predugačka.",
      });
    }

    let conversation = null;
    let targetRecipientId = null;

    if (chatIdParam) {
      if (
        !mongoose.Types.ObjectId.isValid(
          chatIdParam
        )
      ) {
        return res.status(400).json({
          message: "Nevalidan chatId.",
        });
      }

      conversation =
        await Conversation.findOne({
          _id: chatIdParam,
          "participants.user": senderId,
        });

      if (!conversation) {
        return res.status(404).json({
          message:
            "Konverzacija nije pronađena.",
        });
      }

      const other =
        conversation.participants.find(
          (p) =>
            p.user &&
            !p.user.equals(senderId)
        );

      if (!other) {
        return res.status(400).json({
          message:
            "Primalac nije pronađen u konverzaciji.",
        });
      }

      targetRecipientId =
        other.user.toString();
    } else if (recipientId) {
      if (!isValidId(recipientId)) {
        return res.status(400).json({
          message: "Nevalidan primalac.",
        });
      }

      targetRecipientId =
        String(recipientId);
    } else {
      return res.status(400).json({
        message:
          "Nedostaju chatId ili recipientId za slanje poruke.",
      });
    }

    const [sender, receiver] =
      await Promise.all([
        User.findById(senderId),
        User.findById(targetRecipientId),
      ]);

   if (!sender || !receiver) {
  return res.status(404).json({
    message: "Korisnik nije pronađen.",
  });
}

// Sprečava slanje poruke samom sebi.
if (sender._id.equals(receiver._id)) {
  return res.status(400).json({
    code: "INVALID_RECEIVER",
    message: "Nevalidan primalac.",
  });
}

    const blocked =
      (sender.blockedUsers || []).some((id) =>
        id.equals(receiver._id)
      ) ||
      (receiver.blockedUsers || []).some((id) =>
        id.equals(sender._id)
      );

    if (blocked) {
      return res.status(403).json({
        code: "BLOCKED",
      });
    }

    if (!conversation) {
      const isMatch =
        (sender.matches || []).some((id) =>
          id.equals(receiver._id)
        );

      if (!isMatch) {
        return res.status(403).json({
          code: "NOT_MATCHED",
        });
      }

      conversation =
        await getOrCreateConversation(
          sender._id,
          receiver._id
        );
    }

    try {
      const { ok, reasons } =
        await moderateText(text);

      if (!ok) {
        console.warn(
          `[MODERATION] Poruka odbijena (user ${senderId}):`,
          reasons
        );

        return res.status(422).json(
          rejectionPayload("text", reasons)
        );
      }
    } catch (err) {
      if (
        err instanceof ModerationUnavailableError
      ) {
        console.error(
          "[MODERATION] Sightengine nedostupan:",
          err.message
        );

        return res.status(503).json(
          unavailablePayload("text")
        );
      }

      throw err;
    }

    const newMessage = await Message.create({
      conversationId: conversation._id,
      sender: sender._id,
      receiver: receiver._id,
      text,
    });

    conversation.messages.push(
      newMessage._id
    );

    conversation.participants =
      conversation.participants.map((p) => {
        const obj = p.toObject
          ? p.toObject()
          : { ...p };

        if (p.user.equals(receiver._id)) {
          obj.has_unread_messages = true;
        } else if (p.user.equals(sender._id)) {
          obj.has_unread_messages = false;
          obj.is_new = false;
          obj.has_sent_message = true;
        }

        return obj;
      });

    conversation.markModified("participants");

    await conversation.save();

    if (receiver.fcmToken) {
      await safely("message push", () =>
        sendMessageNotification(
          receiver,
          sender,
          text,
          conversation._id
        )
      );
    }

    return res.status(201).json({
      ...newMessage.toObject(),

      conversationId:
        conversation._id.toString(),
    });
  } catch (error) {
    console.error(
      "[Controller] POST MESSAGE - Error:",
      error
    );

    return res.status(500).json({
      message:
        "Greška prilikom slanja poruke",
    });
  }
};

// ================= MARK AS READ =================

exports.markAsRead = async (req, res) => {
  try {
    const { chatId } = req.params;
    const userId = req.user.id;

    if (!mongoose.Types.ObjectId.isValid(chatId)) {
      return res.status(400).json({
        message: "Nevalidan chatId.",
      });
    }

    const updatedConversation =
      await Conversation.findOneAndUpdate(
        {
          _id: chatId,
          "participants.user": userId,
        },
        {
          $set: {
            "participants.$.is_new": false,
            "participants.$.has_unread_messages":
              false,
          },
        },
        { new: true }
      );

    if (!updatedConversation) {
      return res.status(404).json({
        message:
          "Konverzacija nije pronađena.",
      });
    }

    res.status(200).json({
      success: true,
      message: "Obeleženo kao pročitano.",
    });
  } catch (error) {
    console.error(
      "[Controller] MARK AS READ - Error:",
      error
    );

    res.status(500).json({
      message: "Greška servera.",
    });
  }
};

// ================= INCOMING LIKES =================

exports.getIncomingLikes = async (req, res) => {
  try {
    const currentUserId = req.user.id;

    const user =
      await User.findById(currentUserId).lean();

    if (!user) {
      return res.status(404).json({
        message: "User not found",
      });
    }

    const incomingLikeIds =
      (user.likes || []).filter((id) => id);

    const matchIds =
      (user.matches || []).filter((id) => id);

    const blockedIds =
      await getBlockedEitherWayIds(user);

    const superLikedSet = new Set(
      (user.superLikedBy || [])
        .filter((id) => id)
        .map((id) => id.toString())
    );

    const {
      minAge,
      maxAge,
      gender,
    } = req.query;

    const min =
      Number(minAge) || 18;

    const max =
      Number(maxAge) || 99;

    const { minBirthDate, maxBirthDate } =
  getBirthDateRange(min, max);
    const query = {
      _id: {
        $in: incomingLikeIds,

        $nin: [
          user._id,
          ...matchIds,
          ...blockedIds,
        ],
      },

      birthDate: {
        $gte: minBirthDate,
        $lte: maxBirthDate,
      },
    };

    if (
      gender === "male" ||
      gender === "female"
    ) {
      query.gender = gender;
    }

    applyGeoFilter(
      query,
      buildGeoFilter(user, req.query)
    );

    let users = await User.find(query)
      .select(PUBLIC_PROFILE_FIELDS)
      .limit(MAX_POTENTIAL_MATCHES)
      .lean();

    users = users.map((u) => {
      u.superLiked =
        superLikedSet.has(
          u._id.toString()
        );

     return toPublicProfile(
  u,
  resolveGeoCoords(user, req.query)
);
    });

    return res.json({
      likes: users,
    });
  } catch (err) {
    console.error(
      "[INCOMING LIKES] Greška:",
      {
        message: err.message,
        stack: err.stack,
        userId: req.user.id,
      }
    );

    return res.status(500).json({
      message: "Server error",
    });
  }
};

// ================= UNSEEN SUPER LIKES =================

exports.getUnseenSuperLikes = async (req, res) => {
  try {
    const user = await User.findById(req.user.id)
      .select("superLikedBy unseenSuperLikes seenSuperLikes likes matches blockedUsers")
      .lean();

    if (!user) {
      return res.status(404).json({
        message: "User not found",
      });
    }

    const superLikedList = (user.superLikedBy || []).filter(Boolean);
    if (superLikedList.length === 0) {
      console.log(`[UNSEEN SUPER LIKES] user=${req.user.id} superLikedBy=0`);
      return res.json({ superLikes: [] });
    }

    const blockedIds = await getBlockedEitherWayIds(user);
    const blockedSet = new Set(blockedIds.map((id) => id.toString()));
    const matchSet = new Set(
      (user.matches || []).filter(Boolean).map((id) => id.toString())
    );
    const likeSet = new Set(
      (user.likes || []).filter(Boolean).map((id) => id.toString())
    );
    const seenSet = new Set(
      (user.seenSuperLikes || []).filter(Boolean).map((id) => id.toString())
    );
    const selfId = user._id.toString();

    const orderedValidIds = [];
    const dedup = new Set();
    for (const id of superLikedList) {
      const s = id.toString();
      if (
        dedup.has(s) ||
        s === selfId ||
        matchSet.has(s) ||
        blockedSet.has(s) ||
        seenSet.has(s) ||
        !likeSet.has(s)
      ) {
        continue;
      }
      dedup.add(s);
      orderedValidIds.push(s);
    }

    console.log(
      `[UNSEEN SUPER LIKES] user=${req.user.id} superLikedBy=${superLikedList.length} seen=${seenSet.size} returning=${orderedValidIds.length}`
    );

    if (orderedValidIds.length === 0) {
      return res.json({ superLikes: [] });
    }

    const senders = await User.find({
      _id: { $in: orderedValidIds },
    })
      .select("_id fullName avatar birthDate")
      .lean();

    const byId = new Map(senders.map((u) => [u._id.toString(), u]));
    const superLikes = orderedValidIds
      .map((id) => byId.get(id))
      .filter(Boolean)
      .map((u) => ({
        fromUserId: u._id,
        fullName: u.fullName,
        avatar: u.avatar,
        birthDate: u.birthDate,
      }));

    return res.json({ superLikes });
  } catch (err) {
    console.error("[UNSEEN SUPER LIKES] Greška:", {
      message: err.message,
      userId: req.user.id,
    });
    return res.status(500).json({
      message: "Server error",
    });
  }
};

exports.markSuperLikeSeen = async (req, res) => {
  try {
    const { fromUserId } = req.body || {};
    if (!isValidId(fromUserId)) {
      return res.status(400).json({
        message: "Nevalidan korisnik",
      });
    }

    await User.updateOne(
      { _id: req.user.id },
      {
        $addToSet: { seenSuperLikes: fromUserId },
        $pull: { unseenSuperLikes: fromUserId },
      }
    );

    console.log(`[MARK SUPER LIKE SEEN] user=${req.user.id} from=${fromUserId}`);
    return res.json({ success: true });
  } catch (err) {
    console.error("[MARK SUPER LIKE SEEN] Greška:", {
      message: err.message,
      userId: req.user.id,
    });
    return res.status(500).json({
      message: "Server error",
    });
  }
};

// ================= SAVE USER FILTERS =================

exports.saveUserFilters = async (req, res) => {
  try {
    const userId = req.user.id;
    const { filters } = req.body;

    if (
      !filters ||
      typeof filters !== "object" ||
      Array.isArray(filters)
    ) {
      return res.status(400).json({
        message: "Missing filters object",
      });
    }

    let updated = null;

    const canCompare =
      Array.isArray(filters.ageRange) &&
      filters.ageRange.length === 2 &&
      filters.ageRange.every(Number.isFinite) &&
      Number.isFinite(filters.distance) &&
      typeof filters.gender === "string";

    if (canCompare) {
      // Ako su starost i pol isti, ne resetuj
      // Discover ni pri promeni distance.
      updated = await User.findOneAndUpdate(
        {
          _id: userId,
          "filters.ageRange": { $eq: filters.ageRange },
          "filters.gender": filters.gender,
        },
        { $set: { filters } },
        { new: true, runValidators: true }
      ).select("filters");
    }

    if (!updated) {
      // Ako su starost ili pol promenjeni
      // (ili filteri nisu kompletni), obnovi Discover.
      updated = await User.findByIdAndUpdate(
        userId,
        {
          $set: {
            filters,
            discoverBatchGeneratedAt: null,
            discoverRecommendedIds: [],
            discoverSameGoalsIds: [],
            discoverNewIds: [],
          },
        },
        { new: true, runValidators: true }
      ).select("filters");
    }

    if (!updated) {
      return res.status(404).json({
        message: "User not found",
      });
    }

    res.json({
      success: true,
      filters: updated.filters,
    });
  } catch (err) {
    console.error(
      "[FILTERS] Greška pri čuvanju filtera:",
      err
    );

    res.status(500).json({
      message: "Server error",
    });
  }
};
// ================= GET USER FILTERS =================

exports.getUserFilters = async (req, res) => {
  try {
    const userId = req.user.id;

    const user =
      await User.findById(userId)
        .select("filters");

    if (!user) {
      return res.status(404).json({
        message: "User not found",
      });
    }

    res.json({
      filters: user.filters,
    });
  } catch (err) {
    console.error(
      "[FILTERS] Greška pri učitavanju filtera:",
      err
    );

    res.status(500).json({
      message: "Server error",
    });
  }
};


// ================= UNMATCH =================

exports.unmatchUser = async (req, res) => {
  const currentUserId = req.user.id;
  const { chatId } = req.params;

  try {
    if (!mongoose.Types.ObjectId.isValid(chatId)) {
      return res.status(400).json({
        message: "Nevalidan razgovor.",
      });
    }

    const session = await mongoose.startSession();

    let conversationFound = false;
    let otherUserId = null;

    try {
      await session.withTransaction(async () => {
        conversationFound = false;
        otherUserId = null;

        const conversation =
          await Conversation.findOne({
            _id: chatId,
            "participants.user": currentUserId,
          }).session(session);

        if (!conversation) return;

        const otherParticipant =
          conversation.participants.find(
            (p) =>
              p.user &&
              !p.user.equals(currentUserId)
          );

        otherUserId =
          otherParticipant?.user || null;

        // Brisanje poruka unutar transakcije.
        await Message.deleteMany(
          {
            conversationId: conversation._id,
          },
          { session }
        );

        // Brisanje konverzacije.
        await Conversation.findByIdAndDelete(
          conversation._id,
          { session }
        );

        // Uklanjanje matcha kod oba korisnika.
        if (otherUserId) {
          await User.updateOne(
            { _id: currentUserId },
            {
              $pull: {
                matches: otherUserId,
              },
            },
            { session }
          );

          await User.updateOne(
            { _id: otherUserId },
            {
              $pull: {
                matches: currentUserId,
              },
            },
            { session }
          );
        }

        conversationFound = true;
      });
    } finally {
      await session.endSession();
    }

    if (!conversationFound) {
      return res.status(404).json({
        message:
          "Spoj ili razgovor nisu pronađeni.",
      });
    }

    // Socket dogadjaj tek nakon uspesne transakcije.
    if (otherUserId) {
      await safely("unmatch socket", async () => {
        const targetSockets =
          global.onlineUsers?.get(
            otherUserId.toString()
          );

        if (targetSockets) {
          targetSockets.forEach((sid) => {
            global.io
              .to(sid)
              .emit("conversationRemoved", {
                conversationId: chatId,
              });
          });
        }
      });
    }

    return res.status(200).json({
      message:
        "Spoj i sve poruke su uspešno obrisani.",
    });
  } catch (error) {
    console.error(
      "[Controller] UNMATCH ACTION - Error:",
      error
    );

    return res.status(500).json({
      message:
        "Greška servera prilikom prekida spoja",
    });
  }
};
// ================= APPLY BLOCK =================

async function applyBlock(
  currentUserId,
  targetUserId
) {
  const session = await mongoose.startSession();

  let blocked = false;
  let conversationId = null;

  try {
    await session.withTransaction(async () => {
      blocked = false;
      conversationId = null;

      const targetExists = await User.exists({
        _id: targetUserId,
      }).session(session);

      if (!targetExists) return;

      const current = await User.updateOne(
        { _id: currentUserId },
        {
          $addToSet: {
            blockedUsers: targetUserId,
          },
          $pull: {
            matches: targetUserId,
            likes: targetUserId,
            superLikedBy: targetUserId,
            unseenSuperLikes: targetUserId,
            seenSuperLikes: targetUserId,
          },
        },
        { session }
      );

      if (current.matchedCount !== 1) {
        throw new Error(
          "Blocking user not found"
        );
      }

      const target = await User.updateOne(
        { _id: targetUserId },
        {
          $pull: {
            matches: currentUserId,
            likes: currentUserId,
            superLikedBy: currentUserId,
            unseenSuperLikes: currentUserId,
            seenSuperLikes: currentUserId,
          },
        },
        { session }
      );

      if (target.matchedCount !== 1) {
        throw new Error(
          "Blocked user not found"
        );
      }

      // Cisti Rewind zapis samo za blokirani par.
      await User.updateMany(
        {
          $or: [
            {
              _id: currentUserId,
              "lastSwipe.targetUserId": targetUserId,
            },
            {
              _id: targetUserId,
              "lastSwipe.targetUserId": currentUserId,
            },
          ],
        },
        {
          $unset: {
            lastSwipe: "",
          },
        },
        { session }
      );

      const conversation =
        await Conversation.findOne({
          "participants.user": {
            $all: [
              currentUserId,
              targetUserId,
            ],
          },
        }).session(session);

      if (conversation) {
        await Message.deleteMany(
          {
            conversationId: conversation._id,
          },
          { session }
        );

        await Conversation.findByIdAndDelete(
          conversation._id,
          { session }
        );

        conversationId =
          conversation._id.toString();
      }

      blocked = true;
    });
  } finally {
    await session.endSession();
  }

  if (!blocked) return false;

  // Socket dogadjaj tek nakon uspesne transakcije.
  await safely("block socket", async () => {
    const targetSockets =
      global.onlineUsers?.get(
        targetUserId.toString()
      );

    if (targetSockets && conversationId) {
      targetSockets.forEach((sid) => {
        global.io
          .to(sid)
          .emit("conversationRemoved", {
            conversationId,
          });
      });
    }
  });

  return true;
}

// ================= BLOCK USER =================

exports.blockUser = async (req, res) => {
  const currentUserId = req.user.id;

  const {
    userId: targetUserId,
  } = req.params;

  try {
    if (
      !mongoose.Types.ObjectId.isValid(
        targetUserId
      )
    ) {
      return res.status(400).json({
        message: "Nevalidan korisnik.",
      });
    }

    if (
      String(currentUserId) ===
      String(targetUserId)
    ) {
      return res.status(400).json({
        message:
          "Ne možete blokirati sami sebe.",
      });
    }

    const ok = await applyBlock(
      currentUserId,
      targetUserId
    );

    if (!ok) {
      return res.status(404).json({
        message:
          "Korisnik nije pronađen.",
      });
    }

    res.status(200).json({
      success: true,
      message:
        "Korisnik je uspešno blokiran.",
    });
  } catch (error) {
    console.error(
      "[BLOCK USER] Error:",
      error
    );

    res.status(500).json({
      message: "Server error",
    });
  }
};

// ================= UNBLOCK USER =================

exports.unblockUser = async (req, res) => {
  try {
    const currentUserId = req.user.id;

    const {
      userId: targetUserId,
    } = req.params;

    if (
      !mongoose.Types.ObjectId.isValid(
        targetUserId
      )
    ) {
      return res.status(400).json({
        message: "Nevalidan korisnik.",
      });
    }

    await User.updateOne(
      { _id: currentUserId },
      {
        $pull: {
          blockedUsers: targetUserId,
        },
      }
    );

    res.status(200).json({
      success: true,
      message:
        "Korisnik je odblokiran.",
    });
  } catch (error) {
    console.error(
      "[Controller] UNBLOCK USER - Error:",
      error
    );

    res.status(500).json({
      message: "Server error",
    });
  }
};

// ================= GET BLOCKED USERS =================

exports.getBlockedUsers = async (req, res) => {
  try {
    const user = await User.findById(
      req.user.id
    )
      .populate(
        "blockedUsers",
        "fullName profilePictures avatar"
      )
      .lean();

    if (!user) {
      return res.status(404).json({
        message:
          "Korisnik nije pronađen.",
      });
    }

    const blocked =
      (user.blockedUsers || []).map((u) => ({
        _id: u._id,
        fullName: u.fullName,
        profilePictures: u.profilePictures,
      }));

    res.status(200).json(blocked);
  } catch (error) {
    console.error(
      "[Controller] GET BLOCKED USERS - Error:",
      error
    );

    res.status(500).json({
      message: "Server error",
    });
  }
};

// ================= REPORT USER =================

exports.reportUser = async (req, res) => {
  try {
    const reporterId = req.user.id;

    const {
      userId: reportedUserId,
    } = req.params;

    const { reason } = req.body;

    if (
      !mongoose.Types.ObjectId.isValid(
        reportedUserId
      )
    ) {
      return res.status(400).json({
        message: "Nevalidan korisnik.",
      });
    }

    if (
      String(reporterId) ===
      String(reportedUserId)
    ) {
      return res.status(400).json({
        message:
          "Ne možeš prijaviti sam sebe.",
      });
    }

    const cleanReason =
      REPORT_REASONS.includes(reason)
        ? reason
        : "Other";

    const [reporter, reported] =
      await Promise.all([
        User.findById(reporterId)
          .select("fullName email"),

        User.findById(reportedUserId)
          .select("fullName email"),
      ]);

    if (!reporter || !reported) {
      return res.status(404).json({
        message:
          "Korisnik nije pronađen.",
      });
    }

    await Report.create({
      reporter: reporterId,
      reportedUser: reportedUserId,
      reason: cleanReason,
    });

    let blocked = true;

    try {
      await applyBlock(
        reporterId,
        reportedUserId
      );
    } catch (err) {
      blocked = false;

      console.error(
        "[REPORT] Auto-block failed:",
        err.message
      );
    }

    try {
      await sendReportEmail({
        reporter,
        reported,
        reason: cleanReason,
      });
    } catch (err) {
      console.error(
        "[REPORT] Email failed:",
        err.message
      );
    }

    res.status(200).json({
      success: true,
      blocked,
      message: "Prijava je poslata.",
    });
  } catch (error) {
    console.error(
      "[Controller] REPORT USER - Error:",
      error
    );

    res.status(500).json({
      message: "Server error",
    });
  }
};

// ================= DELETE ACCOUNT =================

exports.deleteAccount = async (req, res) => {
  try {
    const userId =
      req.user.id ||
      req.user._id ||
      req.user.userId;

    const user = await User.findById(userId)
      .select("profilePictures avatar")
      .lean();

    if (!user) {
      return res.status(404).json({
        message: "User not found",
      });
    }

    // ========== CLOUDINARY CLEANUP ==========

    const photoUrls = [
      ...new Set(
        [
          ...(user.profilePictures || []),
          user.avatar,
        ].filter(
          (url) =>
            typeof url === "string" &&
            url.trim().length > 0
        )
      ),
    ];

    console.log("[DELETE ACCOUNT CLEANUP]", {
      database: User.db.name,
      photosCount: photoUrls.length,
    });

    // Evidentiraj fotografije pre brisanja naloga.
    // Cloudinary fajlovi se jos ne brisu.

    for (const imageUrl of photoUrls) {
      await queueProfilePhotoCleanup(
        imageUrl,
        "account_deleted"
      );
    }

    // ========== CONVERSATIONS ==========

    const conversations =
      await Conversation.find({
        "participants.user": userId,
      })
        .select("_id participants")
        .lean();

    const convIds =
      conversations.map((c) => c._id);

    // Brisanje konverzacija i poruka.

    await Message.deleteMany({
      $or: [
        {
          conversationId: {
            $in: convIds,
          },
        },
        {
          sender: userId,
        },
        {
          receiver: userId,
        },
      ],
    });

    await Conversation.deleteMany({
      _id: {
        $in: convIds,
      },
    });

    conversations.forEach((c) => {
      const other =
        c.participants.find(
          (p) =>
            p.user &&
            p.user.toString() !==
              String(userId)
        );

      const sockets =
        other &&
        global.onlineUsers?.get(
          other.user.toString()
        );

      if (sockets) {
        sockets.forEach((sid) =>
          global.io
            .to(sid)
            .emit("conversationRemoved", {
              conversationId:
                c._id.toString(),
            })
        );
      }
    });

    // ========== USER REFERENCES ==========

    await User.updateMany(
      {
        $or: [
          { matches: userId },
          { likes: userId },
          { dislikes: userId },
          { blockedUsers: userId },
          { superLikedBy: userId },
          { unseenSuperLikes: userId },
          { seenSuperLikes: userId },
          { discoverRecommendedIds: userId },
          { discoverSameGoalsIds: userId },
          { discoverNewIds: userId },
        ],
      },
      {
        $pull: {
          matches: userId,
          likes: userId,
          dislikes: userId,
          blockedUsers: userId,
          superLikedBy: userId,
          unseenSuperLikes: userId,
          seenSuperLikes: userId,
          discoverRecommendedIds: userId,
          discoverSameGoalsIds: userId,
          discoverNewIds: userId,
        },
      }
    );

    await User.updateMany(
      {
        "lastSwipe.targetUserId": userId,
      },
      {
        $unset: {
          lastSwipe: "",
        },
      }
    );

    // ========== LEGACY MATCHES ==========

    await Match.deleteMany({
      $or: [
        { user1: userId },
        { user2: userId },
      ],
    });

    // ========== VERIFICATION ==========

    await VerificationAttempt.deleteMany({
      userId,
    });

    // ========== DELETE USER ==========

    await User.findByIdAndDelete(userId);

    console.log("[DELETE ACCOUNT OK]", {
      photosQueued: photoUrls.length,
    });

    return res.status(200).json({
      message: "Account deleted successfully.",
    });

  } catch (error) {
    console.error(
      "Delete account error:",
      error
    );

    return res.status(500).json({
      message: "Server error",
    });
  }
};
const {
  guardMediaController,
} = require("../services/mediaWriteGate");

exports.deleteProfilePicture =
  guardMediaController(
    exports.deleteProfilePicture
  );

exports.reorderProfilePictures =
  guardMediaController(
    exports.reorderProfilePictures
  );

exports.deleteAccount =
  guardMediaController(
    exports.deleteAccount
  );