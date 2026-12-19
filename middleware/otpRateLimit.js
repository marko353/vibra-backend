// middleware/otpRateLimit.js
//
// Ograničenje po IP adresi, pored ograničenja po broju telefona u otpService.js.
// Potrebno: npm i express-rate-limit
//
// VAŽNO: server je iza Render proxy-ja, pa u app.js/server.js mora da stoji
//   app.set("trust proxy", 1);
// inače svi korisnici dele jednu IP adresu i limit blokira sve odjednom.

const { rateLimit } = require("express-rate-limit");

const makeLimiter = (windowMs, limit) =>
  rateLimit({
    windowMs,
    limit,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      code: "TOO_MANY_REQUESTS",
      message: "Too many requests. Please try again later.",
    },
  });

// Slanje koda: 10 po satu po IP adresi
exports.sendCodeLimiter = makeLimiter(60 * 60 * 1000, 10);

// Provera koda: 30 po 15 minuta po IP adresi
exports.verifyCodeLimiter = makeLimiter(15 * 60 * 1000, 30);