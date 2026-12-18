// controllers/phoneController.js
//
// Telefon kao dodatni način prijave (Firebase Phone Auth).
// SMS kod šalje i proverava Firebase na klijentu, backend proverava samo ID token.
//  - Javne rute (login):     loginWithPhone
//  - Rute za prijavljene:    getPhoneStatus, addPhone, removePhone

const jwt = require("jsonwebtoken");
const User = require("../models/User");
const { verifyFirebasePhoneToken } = require("../services/phoneVerification");

const AUTH_TOKEN_EXPIRES_IN = "365d";

// ─── Pomoćne funkcije ─────────────────────────────────────────

// "+381641234567" -> "+381•••••567"
const maskPhone = (phone) =>
  phone ? `${phone.slice(0, 4)}${"•".repeat(Math.max(phone.length - 7, 3))}${phone.slice(-3)}` : null;

// Proverava Firebase token. Vraća broj ili null (a odgovor 401 je već poslat).
// Broj se uzima ISKLJUČIVO iz tokena, nikad iz tela zahteva.
const getVerifiedPhone = async (req, res, context) => {
  try {
    return await verifyFirebasePhoneToken(req.body?.idToken);
  } catch (err) {
    console.error(`❌ [phone:${context}] token odbijen:`, err?.code || err?.message);
    res.status(401).json({ message: "Phone verification failed. Please verify your number again." });
    return null;
  }
};

// ═════════════════════════════════════════════════════════════
// JAVNA RUTA (login brojem)
// ═════════════════════════════════════════════════════════════

// POST /api/auth/phone-login   { idToken }
exports.loginWithPhone = async (req, res) => {
  const phone = await getVerifiedPhone(req, res, "login");
  if (!phone) return;

  try {
    const user = await User.findOne({ phone, phoneVerified: true });

    if (!user) {
      // Broj je potvrđen, ali nema naloga: vraćamo phoneToken za registraciju
      // (isti mehanizam kao ranije, authController.js ostaje nepromenjen).
      const phoneToken = jwt.sign(
        { phone, purpose: "phone-signup" },
        process.env.JWT_SECRET + ":phone-signup",
        { expiresIn: "15m" }
      );

      return res.status(404).json({
        code: "PHONE_NOT_REGISTERED",
        message: "No account linked to this number",
        phoneToken,
      });
    }

    const token = jwt.sign({ id: user._id }, process.env.JWT_SECRET, {
      expiresIn: AUTH_TOKEN_EXPIRES_IN,
    });

    return res.status(200).json({
      message: "Login successful",
      id: user._id,
      fullName: user.fullName,
      email: user.email,
      token,
    });
  } catch (err) {
    console.error("❌ [phone:login]", err?.message);
    return res.status(500).json({ message: "Server error" });
  }
};

// ═════════════════════════════════════════════════════════════
// RUTE ZA PRIJAVLJENE KORISNIKE
// ═════════════════════════════════════════════════════════════

// GET /api/user/phone
exports.getPhoneStatus = async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select("+phone phoneVerified");
    if (!user) return res.status(404).json({ message: "User not found" });

    const hasPhone = !!user.phone && user.phoneVerified;
    return res.json({
      phone: hasPhone ? maskPhone(user.phone) : null,
      verified: hasPhone,
    });
  } catch (err) {
    console.error("❌ [phone:status]", err?.message);
    return res.status(500).json({ message: "Server error" });
  }
};

// POST /api/user/phone   { idToken }
// Zamenjuje stare send-code + verify rute.
exports.addPhone = async (req, res) => {
  const phone = await getVerifiedPhone(req, res, "add");
  if (!phone) return;

  try {
    const takenByOther = await User.exists({ phone, _id: { $ne: req.user.id } });
    if (takenByOther) {
      return res.status(409).json({
        code: "PHONE_IN_USE",
        message: "This number is already linked to another account.",
      });
    }

    await User.updateOne(
      { _id: req.user.id },
      { $set: { phone, phoneVerified: true } }
    );

    return res.status(200).json({ phone: maskPhone(phone), verified: true });
  } catch (err) {
    if (err?.code === 11000) {
      return res.status(409).json({
        code: "PHONE_IN_USE",
        message: "This number is already linked to another account.",
      });
    }
    console.error("❌ [phone:add]", err?.message);
    return res.status(500).json({ message: "Server error" });
  }
};

// DELETE /api/user/phone
exports.removePhone = async (req, res) => {
  try {
    await User.updateOne(
      { _id: req.user.id },
      { $unset: { phone: "" }, $set: { phoneVerified: false } }
    );
    return res.status(200).json({ phone: null, verified: false });
  } catch (err) {
    console.error("❌ [phone:remove]", err?.message);
    return res.status(500).json({ message: "Server error" });
  }
};