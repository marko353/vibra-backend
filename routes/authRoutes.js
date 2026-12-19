// routes/authRoutes.js
const express = require("express");
const {
  register,
  login,
  logout,
  googleLogin,
  forgotPassword,
  resetPassword,
  resetPasswordRedirect,
} = require("../controllers/authController");

const phoneController = require("../controllers/phoneController");
const { sendCodeLimiter, verifyCodeLimiter } = require("../middleware/otpRateLimit");
const router = express.Router();

router.post("/register", register);
router.post("/login", login);
router.post("/logout", logout);
router.post("/google", googleLogin);
router.post("/forgot-password", forgotPassword);
router.post("/reset-password", resetPassword);
router.get("/reset-password-redirect", resetPasswordRedirect);

/* ===================== PHONE LOGIN ===================== */
router.post("/phone/send-code", sendCodeLimiter, phoneController.sendLoginCode);
router.post("/phone-login", verifyCodeLimiter, phoneController.loginWithPhone);

module.exports = router;