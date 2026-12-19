// services/telegramChannel.js
//
// Slanje koda preko Telegram Gateway-a.
// Kod generiše naš server (parametar "code"), pa isti server može da proveri
// kod bez obzira na kanal. Potrebna je Node verzija 18 ili novija (fetch).
//
// Env:
//   TELEGRAM_GATEWAY_TOKEN     token iz Gateway naloga (obavezno)
//   TELEGRAM_SENDER_USERNAME   opciono, verifikovan kanal kao pošiljalac
//   TELEGRAM_GATEWAY_URL       opciono, samo za testiranje

const TIMEOUT_MS = 8000;

const baseUrl = () =>
  process.env.TELEGRAM_GATEWAY_URL || "https://gatewayapi.telegram.org";
const token = () => process.env.TELEGRAM_GATEWAY_TOKEN;

// err.transient = true znači problem sa mrežom ili njihovim serverom,
// a ne to da korisnik nema Telegram.
async function call(method, params) {
  let res;
  try {
    res = await fetch(`${baseUrl()}/${method}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token()}`,
      },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (cause) {
    const err = new Error(`Telegram Gateway unreachable: ${cause?.message}`);
    err.transient = true;
    throw err;
  }

  let body = null;
  try {
    body = await res.json();
  } catch {
    // nije JSON, ostaje null
  }

  if (body?.ok) return body.result;

  const err = new Error(
    `Telegram Gateway ${method}: ${body?.error || `HTTP ${res.status}`}`
  );
  err.transient = res.status >= 500;
  throw err;
}

module.exports = {
  name: "telegram",

  isConfigured: () => !!token(),

  // Vraća { requestId } ako je kod prihvaćen za isporuku, inače baca grešku.
  // Ako broj nema Telegram, Gateway vraća grešku i ništa se ne naplaćuje.
  async send(phone, code, { ttlSeconds }) {
    const params = {
      phone_number: phone,
      code,
      // Ako poruka nije isporučena u tom roku, naknada se automatski vraća.
      ttl: Math.min(Math.max(ttlSeconds, 30), 3600),
    };
    if (process.env.TELEGRAM_SENDER_USERNAME) {
      params.sender_username = process.env.TELEGRAM_SENDER_USERNAME;
    }
    const result = await call("sendVerificationMessage", params);
    return { requestId: result?.request_id || null };
  },

  // Javlja Telegramu da je korisnik uneo ispravan kod (za njihovu statistiku).
  // Nije bitno za rad, pa greška ne prekida prijavu.
  async confirm(requestId, code) {
    try {
      await call("checkVerificationStatus", { request_id: requestId, code });
    } catch (err) {
      console.warn("[otp:telegram] confirm nije uspeo:", err.message);
    }
  },
};