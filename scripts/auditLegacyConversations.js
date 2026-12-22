// scripts/auditLegacyConversations.js
// DRY RUN - samo citanje baze.

require("dotenv").config({
  path: require("path").resolve(__dirname, "../.env"),
});
const mongoose = require("mongoose");

function isId(value) {
  return typeof value?.toHexString === "function" &&
    /^[a-f0-9]{24}$/i.test(value.toHexString());
}

function containsId(list, id) {
  return Array.isArray(list) && list.some(
    (v) => isId(v) && String(v) === String(id)
  );
}

async function main() {
  if (!process.env.MONGO_URI) {
    throw new Error("MONGO_URI nedostaje.");
  }

  await mongoose.connect(process.env.MONGO_URI, {
    autoIndex: false,
    autoCreate: false,
  });

  const db = mongoose.connection;
  console.log("Baza:", db.name);

  const conversations = await db
    .collection("conversations")
    .find({}, {
      projection: {
        participants: 1,
        pairKey: 1,
        messages: 1,
      },
    })
    .toArray();

  const pairs = new Map();
  const records = [];

  for (const c of conversations) {
    const p = c.participants;

    const legacy =
      Array.isArray(p) &&
      p.length === 2 &&
      p.every(isId);

    const current =
      Array.isArray(p) &&
      p.length === 2 &&
      p.every((v) => isId(v?.user));

    const ids = legacy
      ? p
      : current
        ? p.map((v) => v.user)
        : [];

    const valid =
      ids.length === 2 &&
      String(ids[0]) !== String(ids[1]);

    if (!valid) {
      console.log(
        "Nepoznata struktura ili isti ucesnik:",
        String(c._id)
      );
      continue;
    }

    const key = ids.map(String).sort().join("_");

    if (!pairs.has(key)) {
      pairs.set(key, []);
    }

    pairs.get(key).push(String(c._id));

    records.push({ c, ids, key, legacy });
  }

  const candidates = records.filter(
    (r) => r.legacy || r.c.pairKey == null
  );

  const rows = [];

  for (const { c, ids, key, legacy } of candidates) {
    const [a, b] = ids;

    const users = await db
      .collection("users")
      .find(
        { _id: { $in: ids } },
        {
          projection: {
            matches: 1,
            blockedUsers: 1,
          },
        }
      )
      .toArray();

    const userA = users.find(
      (u) => String(u._id) === String(a)
    );

    const userB = users.find(
      (u) => String(u._id) === String(b)
    );

    const mutualMatch =
      containsId(userA?.matches, b) &&
      containsId(userB?.matches, a);

    const blocked =
      containsId(userA?.blockedUsers, b) ||
      containsId(userB?.blockedUsers, a);

    const messages = await db
      .collection("messages")
      .find(
        { conversationId: c._id },
        {
          projection: {
            sender: 1,
            receiver: 1,
          },
        }
      )
      .toArray();

    const actualIds = new Set(
      messages.map((m) => String(m._id))
    );

    const refs = Array.isArray(c.messages)
      ? c.messages
      : [];

    const refIds = new Set(refs.map(String));

    const refsMismatch =
      !Array.isArray(c.messages) ||
      refs.some(
        (id) => !isId(id) || !actualIds.has(String(id))
      ) ||
      messages.some(
        (m) => !refIds.has(String(m._id))
      ) ||
      refIds.size !== refs.length;

    const wrongPair = messages.filter(
      (m) =>
        !isId(m.sender) ||
        !isId(m.receiver) ||
        !ids.some(
          (id) => String(id) === String(m.sender)
        ) ||
        !ids.some(
          (id) => String(id) === String(m.receiver)
        ) ||
        String(m.sender) === String(m.receiver)
    ).length;
if (String(c._id) === "6a0501c7f3cea4b70567b98b") {
  console.log("UCESNICI KONVERZACIJE:", ids.map(String));

  console.table(
    messages.map((m) => ({
      messageId: String(m._id),
      sender: String(m.sender),
      receiver: String(m.receiver),
      senderValid: isId(m.sender) && ids.some(
        (id) => String(id) === String(m.sender)
      ),
      receiverValid: isId(m.receiver) && ids.some(
        (id) => String(id) === String(m.receiver)
      ),
      sameUser: String(m.sender) === String(m.receiver),
    }))
  );
}
    rows.push({
      chatId: String(c._id),
      format: legacy ? "stari" : "novi",
      korisnici: users.length,
      match: mutualMatch ? "DA" : "NE",
      blok: blocked ? "DA" : "NE",
      poruke: messages.length,
      refRazlika: refsMismatch ? "DA" : "NE",
      tudjePoruke: wrongPair,
      duplikat: pairs.get(key).length > 1
        ? "DA"
        : "NE",
    });
  }

  console.table(rows);

  for (const ids of pairs.values()) {
    if (ids.length > 1) {
      console.log(
        "Duplirani par - chat ID:",
        ids.join(", ")
      );
    }
  }

  console.log(
    "Ukupno konverzacija:",
    conversations.length
  );

  console.log(
    "Prepoznate strukture:",
    records.length
  );

  console.log(
    "Za dodatnu analizu:",
    candidates.length
  );

  console.log(
    "DRY RUN zavrsen. Baza nije menjana."
  );
}

main()
  .catch((error) => {
    console.error(
      "Provera nije uspela:",
      error.name
    );
    process.exitCode = 1;
  })
  .finally(async () => {
    await mongoose.disconnect();
  });