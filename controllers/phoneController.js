// controllers/phoneController.js
//
// Telefon kao dodatni način prijave. Kod šalje i proverava naš server
// (services/otpService.js), a ne Firebase.
//  - Javne rute (login):     sendLoginCode, loginWithPhone
//  - Rute za prijavljene:    getPhoneStatus, sendAddPhoneCode, addPhone, removePhone

const jwt = require("jsonwebtoken");
const User = require("../models/User");
const {
  OtpError,
  normalizeAndValidatePhone,
  sendCode,
  verifyCode,
} = require("../services/otpService");

const AUTH_TOKEN_EXPIRES_IN = "365d";

// ─── Pomoćne funkcije ─────────────────────────────────────────

// "+381641234567" -> "+381•••••567"
const maskPhone = (phone) =>
  phone ? `${phone.slice(0, 4)}${"•".repeat(Math.max(phone.length - 7, 3))}${phone.slice(-3)}` : null;

// OtpError ide klijentu sa svojim kodom, sve ostalo je 500.
const respondError = (res, err, context) => {
  if (err instanceof OtpError) {
    return res.status(err.status).json({ code: err.code, message: err.message });
  }
  console.error(`❌ [phone:${context}]`, err?.message);
  return res.status(500).json({ message: "Server error" });
};

// ═════════════════════════════════════════════════════════════
// JAVNE RUTE (login brojem)
// ═════════════════════════════════════════════════════════════

// POST /api/auth/phone/send-code   { phone }
// Namerno ne otkriva da li nalog postoji; to se saznaje tek posle ispravnog koda.
exports.sendLoginCode = async (req, res) => {
  try {
    const { channel } = await sendCode(req.body?.phone);
    return res.status(200).json({ channel });
  } catch (err) {
    return respondError(res, err, "send-login");
  }
};

// POST /api/auth/phone-login   { phone, code }
exports.loginWithPhone = async (req, res) => {
  let phone;
  try {
    phone = await verifyCode(req.body?.phone, req.body?.code);
  } catch (err) {
    return respondError(res, err, "login-verify");
  }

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

// POST /api/user/phone/send-code   { phone }
// Proverava zauzetost pre slanja, da se ne troši poruka na broj koji ionako ne može da se doda.
exports.sendAddPhoneCode = async (req, res) => {
  try {
    const phone = normalizeAndValidatePhone(req.body?.phone);

    const takenByOther = await User.exists({ phone, _id: { $ne: req.user.id } });
    if (takenByOther) {
      return res.status(409).json({
        code: "PHONE_IN_USE",
        message: "This number is already linked to another account.",
      });
    }

    const { channel } = await sendCode(phone);
    return res.status(200).json({ channel });
  } catch (err) {
    return respondError(res, err, "send-add");
  }
};

// POST /api/user/phone   { phone, code }
exports.addPhone = async (req, res) => {
  let phone;
  try {
    phone = await verifyCode(req.body?.phone, req.body?.code);
  } catch (err) {
    return respondError(res, err, "add-verify");
  }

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