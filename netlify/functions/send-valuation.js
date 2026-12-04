const Busboy = require("busboy");
const nodemailer = require("nodemailer");

const MAX_FILES = 8;
const MAX_TOTAL_BYTES = Math.floor(5.8 * 1024 * 1024);
const MAX_FILE_BYTES = Math.floor(5.5 * 1024 * 1024);
const MIN_FILL_MS = 800;
const MAX_FILL_MS = 48 * 60 * 60 * 1000;
const CLOCK_SKEW_MS = 2 * 60 * 1000;

const PURPOSES = new Set([
  "Akcyza (import z zagranicy)",
  "Szkoda komunikacyjna (OC / AC)",
  "Wartość rynkowa (zakup / sprzedaż)",
  "Leasing / Księgowość / Urząd",
  "Inna opinia techniczna",
]);

const MODES = new Set([
  "Wycena zdalna (na podstawie zdjęć i dokumentów)",
  "Oględziny pojazdu na miejscu",
]);

const CONDITIONS = new Set([
  "Sprawny / Bez uszkodzeń",
  "Uszkodzony / Powypadkowy",
  "Uszkodzony mechanicznie / Niesprawny",
]);

const FUELS = new Set([
  "Diesel",
  "Benzyna",
  "Benzyna + LPG",
  "Hybryda",
  "Elektryczny",
]);

const GEARBOXES = new Set(["Manualna", "Automatyczna"]);

const ALLOWED_MIME = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
  "image/gif",
  "image/heic",
  "image/heif",
  "application/pdf",
]);

exports.handler = async (event) => {
  if (event.httpMethod === "OPTIONS") {
    return json(204, "");
  }

  if (event.httpMethod !== "POST") {
    return json(405, { ok: false, error: "Niedozwolona metoda." });
  }

  const contentType = header(event, "content-type");
  if (!contentType || !contentType.toLowerCase().includes("multipart/form-data")) {
    return json(400, { ok: false, error: "Nieprawidłowe żądanie." });
  }

  let parsed;
  try {
    parsed = await parseMultipart(event, contentType);
  } catch (error) {
    console.error("multipart parse failed", error && error.message);
    return json(400, { ok: false, error: "Nie udało się odczytać formularza. Spróbuj ponownie." });
  }

  if (parsed.tooBig || parsed.truncated) {
    return json(413, {
      ok: false,
      error: "Załączniki są za duże. Usuń część plików (limit około 6 MB) i wyślij ponownie.",
    });
  }

  const fields = parsed.fields;

  if (hasHoneypot(fields)) {
    return json(200, { ok: true });
  }

  const timing = checkTiming(fields.form_started_at);
  if (!timing.ok) {
    return json(400, { ok: false, error: timing.error });
  }

  const data = sanitizeSubmission(fields);
  if (data.error) {
    return json(400, { ok: false, error: data.error });
  }

  if (parsed.files.length > MAX_FILES) {
    return json(400, { ok: false, error: "Można dołączyć najwyżej 8 plików." });
  }

  const rejected = parsed.files.find((file) => !isAllowedFile(file));
  if (rejected) {
    return json(400, { ok: false, error: "Dozwolone są tylko pliki JPG, PNG, WEBP i PDF." });
  }

  const totalBytes = parsed.files.reduce((sum, file) => sum + file.content.length, 0);
  if (totalBytes > MAX_TOTAL_BYTES) {
    return json(413, {
      ok: false,
      error: "Łączny rozmiar załączników przekracza limit serwera (około 6 MB).",
    });
  }

  try {
    await sendValuationEmail(data.value, parsed.files);
  } catch (error) {
    console.error("mail send failed", error && error.message);
    const missingConfig = error && error.code === "MAIL_NOT_CONFIGURED";
    return json(500, {
      ok: false,
      error: missingConfig
        ? "Wysyłka poczty nie jest jeszcze skonfigurowana. Zadzwoń: 603 109 657."
        : "Nie udało się wysłać zgłoszenia. Spróbuj ponownie albo zadzwoń: 603 109 657.",
    });
  }

  console.log(
    "valuation sent",
    JSON.stringify({
      files: parsed.files.length,
      bytes: totalBytes,
      purpose: data.value.cel,
    })
  );

  return json(200, { ok: true });
};

function header(event, name) {
  const headers = event.headers || {};
  const target = name.toLowerCase();
  const key = Object.keys(headers).find((item) => item.toLowerCase() === target);
  return key ? headers[key] : "";
}

function json(statusCode, payload) {
  return {
    statusCode,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
    body: typeof payload === "string" ? payload : JSON.stringify(payload),
  };
}

function parseMultipart(event, contentType) {
  return new Promise((resolve, reject) => {
    const fields = {};
    const files = [];
    let tooBig = false;
    let truncated = false;
    let settled = false;

    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve(result);
    };

    let busboy;
    try {
      busboy = Busboy({
        headers: { "content-type": contentType },
        limits: {
          fields: 24,
          fieldSize: 20 * 1024,
          files: MAX_FILES,
          fileSize: MAX_FILE_BYTES,
          parts: 40,
        },
      });
    } catch (error) {
      finish(error);
      return;
    }

    busboy.on("field", (name, value) => {
      if (!Object.prototype.hasOwnProperty.call(fields, name)) {
        fields[name] = value;
      }
    });

    busboy.on("file", (name, stream, info, encoding, mime) => {
      const meta = fileMeta(info, encoding, mime);
      const chunks = [];
      let fileTruncated = false;

      stream.on("data", (chunk) => {
        chunks.push(chunk);
      });

      stream.on("limit", () => {
        fileTruncated = true;
        truncated = true;
      });

      stream.on("error", (error) => {
        finish(error);
      });

      stream.on("end", () => {
        if (fileTruncated) return;
        const content = Buffer.concat(chunks);
        if (content.length === 0) return;
        files.push({
          field: name,
          filename: meta.filename || "",
          mimeType: (meta.mimeType || "").toLowerCase(),
          content,
        });
      });
    });

    busboy.on("partsLimit", () => {
      tooBig = true;
    });
    busboy.on("filesLimit", () => {
      tooBig = true;
    });
    busboy.on("error", (error) => finish(error));
    busboy.on("finish", () => finish(null, { fields, files, tooBig, truncated }));

    const body = event.body
      ? Buffer.from(event.body, event.isBase64Encoded ? "base64" : "latin1")
      : Buffer.alloc(0);

    busboy.end(body);
  });
}

function fileMeta(info, encoding, mime) {
  if (info && typeof info === "object") {
    return { filename: info.filename || "", mimeType: info.mimeType || "" };
  }
  return { filename: typeof info === "string" ? info : "", mimeType: mime || encoding || "" };
}

function hasHoneypot(fields) {
  return ["company_website", "bot-field"].some((name) => String(fields[name] || "").trim() !== "");
}

function checkTiming(raw) {
  const started = Number(String(raw || "").trim());
  if (!Number.isFinite(started)) {
    return { ok: false, error: "Odśwież stronę i wyślij formularz ponownie." };
  }

  const elapsed = Date.now() - started;
  if (elapsed < -CLOCK_SKEW_MS || elapsed > MAX_FILL_MS) {
    return { ok: false, error: "Sesja formularza wygasła. Odśwież stronę i wyślij ponownie." };
  }
  if (elapsed >= 0 && elapsed < MIN_FILL_MS) {
    return { ok: false, error: "Formularz wysłano zbyt szybko. Odczekaj chwilę i spróbuj ponownie." };
  }
  return { ok: true };
}

function sanitizeSubmission(fields) {
  const cel = oneLine(fields.cel_wyceny);
  const forma = oneLine(fields.forma_realizacji);
  const marka = oneLine(fields.marka_model).slice(0, 120);
  const rok = oneLine(fields.rok_produkcji);
  const pojemnosc = oneLine(fields.pojemnosc_moc).slice(0, 80);
  const przebieg = oneLine(fields.przebieg).slice(0, 30);
  const paliwo = oneLine(fields.paliwo);
  const skrzynia = oneLine(fields.skrzynia_biegow);
  const vin = oneLine(fields.vin).toUpperCase().replace(/\s+/g, "").slice(0, 17);
  const stan = oneLine(fields.stan_pojazdu);
  const opis = cleanText(fields.opis).slice(0, 4000);
  const klient = oneLine(fields.klient_nazwa).slice(0, 160);
  const telefon = oneLine(fields.telefon).slice(0, 30);
  const miejscowosc = oneLine(fields.miejscowosc).slice(0, 120);
  const email = oneLine(fields.email).slice(0, 160);
  const rodo = oneLine(fields.zgoda_rodo);

  if (!PURPOSES.has(cel)) return { error: "Wybierz cel wyceny." };
  if (!MODES.has(forma)) return { error: "Wybierz formę realizacji." };
  if (marka.length < 2) return { error: "Podaj markę i model pojazdu." };

  const rokNum = Number(rok);
  if (!/^\d{4}$/.test(rok) || rokNum < 1950 || rokNum > 2027) {
    return { error: "Podaj poprawny rok produkcji." };
  }

  if (paliwo && !FUELS.has(paliwo)) return { error: "Wybierz rodzaj paliwa z listy." };
  if (skrzynia && !GEARBOXES.has(skrzynia)) return { error: "Wybierz skrzynię biegów z listy." };
  if (vin && !/^[A-Z0-9]{5,17}$/.test(vin)) {
    return { error: "Numer VIN może mieć od 5 do 17 znaków albo zostaw to pole puste." };
  }
  if (!CONDITIONS.has(stan)) return { error: "Wybierz stan pojazdu." };
  if (klient.length < 2) return { error: "Podaj imię i nazwisko lub nazwę firmy." };

  const digits = telefon.replace(/\D/g, "");
  if (digits.length < 9 || digits.length > 15) {
    return { error: "Podaj poprawny numer telefonu." };
  }
  if (email && !isEmail(email)) return { error: "Adres e-mail wygląda na niepoprawny." };
  if (rodo !== "Tak") return { error: "Zaznacz zgodę na kontakt." };

  return {
    value: {
      cel,
      forma,
      marka,
      rok,
      pojemnosc,
      przebieg,
      paliwo,
      skrzynia,
      vin,
      stan,
      opis,
      klient,
      telefon,
      digits,
      miejscowosc,
      email,
    },
  };
}

function isAllowedFile(file) {
  if (!file.content || file.content.length === 0) return false;
  if (ALLOWED_MIME.has(file.mimeType)) return true;
  const name = String(file.filename || "").toLowerCase();
  if (file.mimeType === "application/octet-stream" || file.mimeType === "") {
    return /\.(jpe?g|png|webp|gif|pdf|heic|heif)$/.test(name);
  }
  return false;
}

async function sendValuationEmail(data, files) {
  const user = String(process.env.GMAIL_USER || "").trim();
  const pass = String(process.env.GMAIL_APP_PASSWORD || "").replace(/\s+/g, "");
  const to = String(process.env.MAIL_TO || "autoexpert.zary@gmail.com").trim();

  if (!user || !pass || !isEmail(to)) {
    const error = new Error("Missing GMAIL_USER or GMAIL_APP_PASSWORD");
    error.code = "MAIL_NOT_CONFIGURED";
    throw error;
  }

  const requestedFrom = String(process.env.MAIL_FROM || "").trim();
  const fromAddress = requestedFrom && isEmail(requestedFrom) ? requestedFrom : user;
  const replyTo = isEmail(data.email) ? data.email : undefined;
  const subject = oneLine(`Nowa wycena: ${data.marka} (${data.rok}) - ${data.cel}`).slice(0, 180);
  const sentAt = new Date().toLocaleString("pl-PL", { timeZone: "Europe/Warsaw" });
  const text = renderText(data, files, sentAt);
  const html = renderHtml(data, files, sentAt);

  const transporter = nodemailer.createTransport({
    host: "smtp.gmail.com",
    port: 465,
    secure: true,
    auth: { user, pass },
  });

  await transporter.sendMail({
    from: `Auto Expert Żary <${fromAddress}>`,
    to,
    replyTo,
    subject,
    text,
    html,
    attachments: files.map((file, index) => ({
      filename: safeFilename(file.filename, index, file.mimeType),
      content: file.content,
      contentType: file.mimeType || undefined,
      contentDisposition: "attachment",
    })),
  });
}

function renderText(data, files, sentAt) {
  const lines = [
    "Nowa wycena pojazdu",
    "Auto Expert Żary · Michał Krupka",
    "",
    `Pojazd: ${data.marka} (${data.rok})`,
    data.pojemnosc ? `Pojemność i moc: ${data.pojemnosc}` : null,
    data.przebieg ? `Przebieg: ${withUnit(data.przebieg, "km")}` : null,
    data.paliwo ? `Paliwo: ${data.paliwo}` : null,
    data.skrzynia ? `Skrzynia biegów: ${data.skrzynia}` : null,
    data.vin ? `VIN: ${data.vin}` : null,
    `Stan: ${data.stan}`,
    "",
    `Cel wyceny: ${data.cel}`,
    `Forma realizacji: ${data.forma}`,
    data.opis ? `Opis:\n${data.opis}` : null,
    "",
    `Zgłaszający: ${data.klient}`,
    `Telefon: ${data.telefon}`,
    data.email ? `E-mail: ${data.email}` : null,
    data.miejscowosc ? `Miejscowość: ${data.miejscowosc}` : null,
    "",
    files.length
      ? `Załączniki (${files.length}): ${files.map((file, index) => safeFilename(file.filename, index, file.mimeType)).join(", ")}`
      : "Załączniki: brak",
    "",
    `Przyjęto: ${sentAt}`,
  ];

  return lines.filter((line) => line !== null).join("\n");
}

function renderHtml(data, files, sentAt) {
  const vehicleRows = [
    row("Marka i model", data.marka),
    row("Rok produkcji", data.rok),
    row("Pojemność i moc", data.pojemnosc),
    row("Przebieg", data.przebieg ? withUnit(data.przebieg, "km") : ""),
    row("Paliwo", data.paliwo),
    row("Skrzynia biegów", data.skrzynia),
    row("VIN", data.vin),
    row("Stan", data.stan),
  ].join("");

  const orderRows = [
    row("Cel wyceny", data.cel),
    row("Forma realizacji", data.forma),
    data.opis
      ? `<tr><td colspan="2" style="padding:12px 0 4px;font-size:13px;color:#64748b;">Opis</td></tr>
         <tr><td colspan="2" style="padding:0 0 12px;font-size:15px;line-height:1.5;color:#0f172a;white-space:pre-wrap;">${esc(data.opis)}</td></tr>`
      : "",
  ].join("");

  const phoneHref = `tel:+${data.digits.length === 9 ? "48" + data.digits : data.digits}`;
  const contactRows = [
    row("Zgłaszający", data.klient),
    `<tr>
      <td style="padding:8px 12px 8px 0;font-size:14px;color:#64748b;vertical-align:top;white-space:nowrap;">Telefon</td>
      <td style="padding:8px 0;font-size:15px;font-weight:700;color:#0f172a;"><a href="${esc(phoneHref)}" style="color:#0369a1;text-decoration:none;">${esc(data.telefon)}</a></td>
    </tr>`,
    row("E-mail", data.email),
    row("Miejscowość", data.miejscowosc),
  ].join("");

  const attachmentBlock = files.length
    ? `<ul style="margin:8px 0 0;padding-left:18px;color:#0f172a;">${files
        .map((file) => `<li style="margin:4px 0;">${esc(file.filename)} <span style="color:#64748b;">(${formatBytes(file.content.length)})</span></li>`)
        .join("")}</ul>`
    : `<p style="margin:8px 0 0;color:#64748b;">Brak załączników</p>`;

  return `<!DOCTYPE html>
<html lang="pl">
<body style="margin:0;padding:0;background:#f8fafc;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f8fafc;padding:24px 12px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border:1px solid #e2e8f0;border-radius:16px;overflow:hidden;">
          <tr>
            <td style="background:#0f172a;padding:22px 24px;">
              <div style="font-family:Arial,sans-serif;font-size:11px;letter-spacing:0.08em;font-weight:bold;color:#7dd3fc;">AUTO EXPERT ŻARY</div>
              <div style="font-family:Arial,sans-serif;font-size:22px;line-height:1.3;font-weight:bold;color:#ffffff;margin-top:6px;">Nowa wycena pojazdu</div>
              <div style="font-family:Arial,sans-serif;font-size:13px;color:#cbd5e1;margin-top:6px;">Michał Krupka · rzeczoznawca samochodowy</div>
            </td>
          </tr>
          <tr>
            <td style="padding:8px 24px 20px;font-family:Arial,sans-serif;">
              ${section("Pojazd", vehicleRows)}
              ${section("Zlecenie", orderRows)}
              ${section("Kontakt", contactRows)}
              <div style="padding-top:8px;">
                <div style="font-size:12px;font-weight:bold;letter-spacing:0.06em;text-transform:uppercase;color:#0284c7;">Załączniki</div>
                ${attachmentBlock}
              </div>
              <p style="margin:20px 0 0;font-size:12px;color:#94a3b8;">Przyjęto ${esc(sentAt)}. Odpowiedź trafi do klienta, jeśli podał adres e-mail.</p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

function section(title, rows) {
  return `<div style="padding-top:16px;">
    <div style="font-size:12px;font-weight:bold;letter-spacing:0.06em;text-transform:uppercase;color:#0284c7;margin-bottom:4px;">${esc(title)}</div>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0">${rows}</table>
  </div>`;
}

function row(label, value) {
  if (!value) return "";
  return `<tr>
    <td style="padding:8px 12px 8px 0;font-size:14px;color:#64748b;vertical-align:top;white-space:nowrap;">${esc(label)}</td>
    <td style="padding:8px 0;font-size:15px;font-weight:700;color:#0f172a;">${esc(value)}</td>
  </tr>`;
}

function withUnit(value, unit) {
  if (value.toLowerCase().includes(unit)) return value;
  return `${value} ${unit}`;
}

function formatBytes(bytes) {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function safeFilename(name, index, mimeType) {
  const raw = String(name || "")
    .split(/[/\\]/)
    .pop()
    .replace(/[^\w.\- ()ąćęłńóśźżĄĆĘŁŃÓŚŹŻ]+/g, "_")
    .replace(/^\.+/, "")
    .slice(0, 80);
  if (raw) return raw;
  const ext = mimeType === "application/pdf" ? "pdf" : "jpg";
  return `zalacznik-${index + 1}.${ext}`;
}

function oneLine(value) {
  return String(value || "").replace(/[\u0000-\u001F\u007F]+/g, " ").replace(/\s+/g, " ").trim();
}

function cleanText(value) {
  return String(value || "").replace(/\u0000/g, "").replace(/\r\n/g, "\n").trim();
}

function isEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || "").trim());
}

function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
