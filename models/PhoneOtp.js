// models/PhoneOtp.js
//
// Jedan dokument po broju telefona: čuva HASH koda (nikad sam kod), rok,
// broj pogrešnih unosa i brojače za ograničenje slanja.
// MongoDB sam briše dokument kada prođe purgeAt (TTL indeks).

const mongoose = require("mongoose");

const phoneOtpSchema = new mongoose.Schema({
  phone: { type: String, required: true, unique: true },
  codeHash: { type: String, default: null },
  expiresAt: { type: Date, required: true }, // do kada kod važi
  attempts: { type: Number, default: 0 }, // pogrešni unosi za trenutni kod
  lastSentAt: { type: Date, required: true }, // za razmak između dva slanja
  windowStart: { type: Date, required: true }, // početak sata za brojanje slanja
  sendCount: { type: Number, default: 1 }, // koliko puta je slato u tom satu
  channel: { type: String, default: null }, // "telegram", kasnije "whatsapp"/"sms"
  requestId: { type: String, default: null }, // id zahteva kod provajdera
  purgeAt: { type: Date, required: true }, // kada se dokument briše
});

phoneOtpSchema.index({ purgeAt: 1 }, { expireAfterSeconds: 0 });

module.exports =
  mongoose.models.PhoneOtp || mongoose.model("PhoneOtp", phoneOtpSchema);