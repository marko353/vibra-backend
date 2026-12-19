// services/otpChannels.js
//
// Spisak kanala kojima se šalje kod, po redosledu pokušaja.
// Svaki kanal ima: name, isConfigured(), send(phone, code, { ttlSeconds }),
// i opciono confirm(requestId, code).
//
// Redosled se podešava preko env promenljive, bez menjanja koda:
//   OTP_CHANNELS=telegram                 (sada)
//   OTP_CHANNELS=telegram,whatsapp        (kad dodaš WhatsApp)
//   OTP_CHANNELS=telegram,sms             (ako umesto toga ide Plivo SMS)
//
// Novi kanal: napravi fajl istog oblika kao telegramChannel.js i upiši ga ovde.

const telegram = require("./telegramChannel");

const registry = {
  telegram,
  // whatsapp: require("./whatsappChannel"),
  // sms: require("./smsChannel"),
};

exports.getChannels = () =>
  (process.env.OTP_CHANNELS || "telegram")
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean)
    .map((name) => registry[name])
    .filter((channel) => channel && channel.isConfigured());

exports.getChannel = (name) => registry[name] || null;