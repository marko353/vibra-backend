// services/phoneVerification.js
//
// Provera telefona preko Firebase Phone Auth.
// SMS kod šalje i proverava Firebase na klijentu. Backend samo proverava
// Firebase ID token koji aplikacija pošalje posle uspešne potvrde koda.
//
// Potrebno:
//   npm i firebase-admin
//   Na Vercelu: env promenljiva FIREBASE_SERVICE_ACCOUNT sa celim JSON-om
//   service account ključa (fajl iz config/ se ne deploy-uje jer je u .gitignore).
//   Lokalno može i dalje fajl config/firebase-service-account.json.

const admin = require("firebase-admin");

// Koliko dugo posle potvrde koda token važi za prijavu/registraciju (sekunde)
const MAX_TOKEN_AGE_SECONDS = 5 * 60;

const getApp = () => {
  if (admin.apps.length) return admin.app();

  let serviceAccount;
  if (process.env.FIREBASE_SERVICE_ACCOUNT) {
    serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
  } else {
    serviceAccount = require("../config/firebase-service-account.json");
  }

  return admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
  });
};

/**
 * Proverava Firebase ID token dobijen posle potvrde SMS koda.
 * Vraća broj telefona u E.164 formatu (npr. +381641234567).
 * Baca grešku ako token nije validan, nije phone token ili je prestar.
 */
exports.verifyFirebasePhoneToken = async (idToken) => {
  if (!idToken || typeof idToken !== "string") {
    throw new Error("Missing token");
  }

  getApp();
  const decoded = await admin.auth().verifyIdToken(idToken);

  if (decoded.firebase?.sign_in_provider !== "phone") {
    throw new Error("Token is not a phone sign-in token");
  }
  if (!decoded.phone_number) {
    throw new Error("Token has no phone number");
  }

  const age = Math.floor(Date.now() / 1000) - decoded.auth_time;
  if (age > MAX_TOKEN_AGE_SECONDS) {
    throw new Error("Token too old, verify the phone number again");
  }

  return decoded.phone_number;
};