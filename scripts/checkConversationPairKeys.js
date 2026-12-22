// scripts/checkConversationPairKeys.js
// DRY RUN: samo čitanje, nikakve izmene u bazi.

const path = require("path");
require("dotenv").config({
  path: path.resolve(__dirname, "../.env"),
});
const mongoose = require("mongoose");

async function main() {
  if (!process.env.MONGO_URI) {
    throw new Error("MONGO_URI nedostaje u .env fajlu.");
  }

  await mongoose.connect(process.env.MONGO_URI, {
    autoIndex: false,
    autoCreate: false,
  });

  console.log("Baza:", mongoose.connection.name);

  const conversations = await mongoose.connection
    .collection("conversations")
    .find({}, { projection: { participants: 1, pairKey: 1 } })
    .toArray();

  const pairs = new Map();

  let missing = 0;
  let correct = 0;
  let invalidParticipants = 0;
  let incorrectKeys = 0;

  for (const conversation of conversations) {
    const id = String(conversation._id);
    const key = conversation.pairKey;

    if (key == null) missing++;

    const participants = conversation.participants;

    if (
      !Array.isArray(participants) ||
      participants.length !== 2 ||
      !participants.every(
        (p) =>
          p?.user &&
          typeof p.user.toHexString === "function" &&
          /^[a-f0-9]{24}$/i.test(p.user.toHexString())
      )
    ) {
      invalidParticipants++;
      console.log("Neispravni ucesnici:", id);
      continue;
    }

    const ids = participants
      .map((p) => String(p.user))
      .sort();

    if (ids[0] === ids[1]) {
      invalidParticipants++;
      console.log("Isti ucesnik dva puta:", id);
      continue;
    }

    const expectedKey = ids.join("_");

    if (!pairs.has(expectedKey)) {
      pairs.set(expectedKey, []);
    }

    pairs.get(expectedKey).push(id);

    if (key === expectedKey) {
      correct++;
    } else if (key != null) {
      incorrectKeys++;
      console.log("Neispravan pairKey:", id);
    }
  }

  const duplicates = [...pairs.values()].filter(
    (ids) => ids.length > 1
  );

  duplicates.forEach((ids) => {
    console.log("Duplikat konverzacija:", ids.join(", "));
  });

  console.table({
    ukupno: conversations.length,
    bezPairKey: missing,
    ispravanPairKey: correct,
    neispravanPairKey: incorrectKeys,
    neispravniUcesnici: invalidParticipants,
    dupliraniParovi: duplicates.length,
  });

  if (
    invalidParticipants ||
    incorrectKeys ||
    duplicates.length
  ) {
    console.log("STOP: potrebna dodatna provera.");
  } else {
    console.log(
      "OK: analiza nije pronasla prepreke za dopunu kljuceva."
    );
  }

  console.log("DRY RUN zavrsen. Baza nije menjana.");
}

main()
  .catch((error) => {
    console.error("Provera nije uspela:", error.name);
    process.exitCode = 1;
  })
  .finally(async () => {
    await mongoose.disconnect();
  });