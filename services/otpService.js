// services/otpService.js
//
// Server sam generiše, šalje i proverava kod. Zamenjuje Firebase Phone Auth.
//
// Zaštita:
//  - kod se čuva samo kao HMAC hash, važi 5 minuta i može da se iskoristi jednom
//  - razmak od 60 s između dva slanja na isti broj, najviše 5 slanja na sat
//  - najviše 5 pogrešnih unosa po kodu, posle toga treba novi kod
//  - rezervacija slanja i brojanje pokušaja su atomski (jedan upit u bazi),
//    pa paralelni zahtevi ne mogu da zaobiđu ograničenja
//
// Env:
//   OTP_SECRET             tajni ključ za hash (ako ga nema, koristi se JWT_SECRET)
//   OTP_ALLOWED_PREFIXES   opciono, npr. "+381,+387,+385" (prazno = sve države)
//   OTP_CHANNELS           vidi otpChannels.js

const crypto = require("crypto");
const PhoneOtp = require("../models/PhoneOtp");
const { getChannels, getChannel } = require("./otpChannels");

const CODE_TTL_SECONDS = 5 * 60;
const RESEND_COOLDOWN_SECONDS = 60;
const SEND_WINDOW_MS = 60 * 60 * 1000;
const MAX_SENDS_PER_WINDOW = 5;
const MAX_VERIFY_ATTEMPTS = 5;

const E164 = /^\+[1-9]\d{7,14}$/;

class OtpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const secret = () => process.env.OTP_SECRET || process.env.JWT_SECRET;

const hashCode = (phone, code) =>
  crypto.createHmac("sha256", secret()).update(`${phone}:${code}`).digest("hex");

const generateCode = () =>
  String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");

const safeEqualHex = (a, b) => {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
};

// Broj mora da bude u E.164 formatu (+381641234567), isto kao do sada sa klijenta.
const normalizeAndValidatePhone = (value) => {
  const phone = typeof value === "string" ? value.trim() : "";
  if (!E164.test(phone)) {
    throw new OtpError(400, "INVALID_PHONE", "Invalid phone number");
  }

  const prefixes = (process.env.OTP_ALLOWED_PREFIXES || "")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  if (prefixes.length && !prefixes.some((p) => phone.startsWith(p))) {
    throw new OtpError(
      400,
      "PHONE_REGION_NOT_SUPPORTED",
      "Phone numbers from this country are not supported yet"
    );
  }
  return phone;
};

// Šalje kod na broj. Vraća { channel } (kojim kanalom je otišao).
const sendCode = async (rawPhone) => {
  const phone = normalizeAndValidatePhone(rawPhone);

  const channels = getChannels();
  if (!channels.length) {
    console.error("[otp] nijedan kanal nije podešen (proveri OTP_CHANNELS i tokene)");
    throw new OtpError(503, "SEND_FAILED", "Could not send the code. Try again later.");
  }

  const now = new Date();
  const code = generateCode();
  const codeHash = hashCode(phone, code);
  const expiresAt = new Date(now.getTime() + CODE_TTL_SECONDS * 1000);
  const windowCutoff = new Date(now.getTime() - SEND_WINDOW_MS);
  const cooldownCutoff = new Date(now.getTime() - RESEND_COOLDOWN_SECONDS * 1000);
  // Dokument živi bar do kraja sata za koji brojimo slanja
  const purgeAt = new Date(now.getTime() + SEND_WINDOW_MS);

  // 1) Atomska rezervacija: prolazi samo ako je prošao razmak i nije prekoračen limit.
  const windowExpired = { $lte: ["$windowStart", windowCutoff] };
  let claimed = await PhoneOtp.findOneAndUpdate(
    {
      phone,
      lastSentAt: { $lte: cooldownCutoff },
      $or: [
        { windowStart: { $lte: windowCutoff } },
        { sendCount: { $lt: MAX_SENDS_PER_WINDOW } },
      ],
    },
    [
      {
        $set: {
          codeHash,
          expiresAt,
          attempts: 0,
          lastSentAt: now,
          channel: null,
          requestId: null,
          purgeAt,
          sendCount: { $cond: [windowExpired, 1, { $add: ["$sendCount", 1] }] },
          windowStart: { $cond: [windowExpired, now, "$windowStart"] },
        },
      },
    ],
    { new: true }
  );

  // 2) Ako nije prošlo, ili dokumenta nema (prvo slanje) ili je ograničenje aktivno.
  if (!claimed) {
    try {
      claimed = await PhoneOtp.create({
        phone,
        codeHash,
        expiresAt,
        attempts: 0,
        lastSentAt: now,
        windowStart: now,
        sendCount: 1,
        purgeAt,
      });
    } catch (err) {
      if (err?.code === 11000) {
        throw new OtpError(
          429,
          "TOO_MANY_REQUESTS",
          "Please wait a moment before requesting another code."
        );
      }
      throw err;
    }
  }

  // 3) Slanje kanalima redom, prvi koji uspe pobeđuje.
  let transientFailure = false;
  for (const channel of channels) {
    try {
      const result = await channel.send(phone, code, {
        ttlSeconds: CODE_TTL_SECONDS,
      });
      await PhoneOtp.updateOne(
        { _id: claimed._id },
        { $set: { channel: channel.name, requestId: result?.requestId || null } }
      );
      return { channel: channel.name };
    } catch (err) {
      console.warn(`[otp] kanal ${channel.name} nije poslao kod:`, err.message);
      if (err.transient) transientFailure = true;
    }
  }

  // Nijedan kanal nije isporučio: poništi kod i razmak, da korisnik ne čeka uzalud
  // (brojač slanja po satu ostaje, pa se ovo ne može zloupotrebiti).
  await PhoneOtp.updateOne(
    { _id: claimed._id },
    { $set: { codeHash: null, expiresAt: new Date(0), lastSentAt: new Date(0) } }
  );

  if (transientFailure) {
    throw new OtpError(503, "SEND_FAILED", "Could not send the code. Try again later.");
  }
  throw new OtpError(
    422,
    "NO_CHANNEL",
    "We couldn't deliver a code to this number."
  );
};

// Proverava kod. Vraća broj telefona ako je ispravan, inače baca OtpError.
const verifyCode = async (rawPhone, rawCode) => {
  const phone = normalizeAndValidatePhone(rawPhone);
  const code = typeof rawCode === "string" ? rawCode.trim() : "";
  if (!/^\d{6}$/.test(code)) {
    throw new OtpError(400, "CODE_INVALID", "Invalid verification code");
  }

  const now = new Date();
  const live = { phone, codeHash: { $ne: null }, expiresAt: { $gt: now } };

  // Pokušaj se broji PRE poređenja, pa paralelnim pogađanjem nema dodatnih šansi.
  const record = await PhoneOtp.findOneAndUpdate(
    { ...live, attempts: { $lt: MAX_VERIFY_ATTEMPTS } },
    { $inc: { attempts: 1 } },
    { new: true }
  );

  if (!record) {
    if (await PhoneOtp.exists(live)) {
      throw new OtpError(
        429,
        "TOO_MANY_ATTEMPTS",
        "Too many wrong attempts. Request a new code."
      );
    }
    throw new OtpError(400, "CODE_EXPIRED", "Code expired. Request a new code.");
  }

  if (!safeEqualHex(record.codeHash, hashCode(phone, code))) {
    throw new OtpError(400, "CODE_INVALID", "Invalid verification code");
  }

  // Jednokratna upotreba: samo jedan zahtev može da obriše dokument.
  const consumed = await PhoneOtp.deleteOne({
    _id: record._id,
    codeHash: record.codeHash,
  });
  if (consumed.deletedCount !== 1) {
    throw new OtpError(400, "CODE_EXPIRED", "Code expired. Request a new code.");
  }

  const channel = record.channel && getChannel(record.channel);
  if (channel?.confirm && record.requestId) {
    channel.confirm(record.requestId, code); // namerno bez await
  }

  return phone;
};

module.exports = {
  OtpError,
  normalizeAndValidatePhone,
  sendCode,
  verifyCode,
};