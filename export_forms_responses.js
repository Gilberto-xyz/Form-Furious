const fs = require("fs");
const path = require("path");
const readline = require("readline/promises");
const { spawn } = require("child_process");
const { stdin, stdout } = require("process");
const http = require("http");
const { chromium } = require("playwright");

const CONFIG_PATH = path.join(__dirname, "forms-export.config.json");
const CONFIG_EXAMPLE_PATH = path.join(__dirname, "forms-export.config.example.json");
const CDP_URL = "http://127.0.0.1:9222";
const VIEWPORT = { width: 1440, height: 1100 };
const WAIT_AFTER_MOVE_MS = 50;
const WAIT_BEFORE_READ_MS = 50;
const WAIT_BEFORE_PDF_MS = 500;
const GOTO_TIMEOUT_MS = 45000;
const GOTO_RETRIES = 3;
const CONNECT_RETRIES = 5;
const CONNECT_RETRY_DELAY_MS = 500;
const RELAUNCH_DELAY_MS = 1200;
const MANIFEST_NAME = "export-manifest.json";
const EDGE_PATH = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const EDGE_PROFILE_DIR = path.join(process.env.LOCALAPPDATA || "", "Microsoft", "Edge", "User Data");
const EDGE_PROFILE_NAME = "Default";
let cachedConfig = null;

function getConfig() {
  if (cachedConfig) {
    return cachedConfig;
  }

  if (!fs.existsSync(CONFIG_PATH)) {
    throw new Error(
      `No encontre ${path.basename(CONFIG_PATH)}. Crea ese archivo a partir de ${path.basename(CONFIG_EXAMPLE_PATH)} y define startUrl.`
    );
  }

  const rawConfig = fs.readFileSync(CONFIG_PATH, "utf8");
  const config = JSON.parse(rawConfig);

  if (!config.startUrl || typeof config.startUrl !== "string") {
    throw new Error(`El archivo ${path.basename(CONFIG_PATH)} debe incluir una propiedad string llamada startUrl.`);
  }

  cachedConfig = config;
  return cachedConfig;
}

function getStartUrl() {
  return getConfig().startUrl.trim();
}

function sanitize(value) {
  return String(value || "")
    .replace(/[<>:"/\\|?*\u0000-\u001F]/g, "-")
    .replace(/\s+/g, " ")
    .trim();
}

function buildOutputDir(respondent) {
  return path.join(__dirname, `Formularios [${sanitize(respondent)}]`);
}

function buildPdfName(response) {
  return sanitize(`${response.caseId} - ${response.category} - ${response.coverageDate}.pdf`);
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractField(text, start, end) {
  const pattern = new RegExp(`${escapeRegex(start)}[\\s\\S]*?\\n([^\\n]+)\\n${escapeRegex(end)}`);
  const match = text.match(pattern);
  return match ? match[1].trim() : "";
}

async function askUser() {
  const rl = readline.createInterface({ input: stdin, output: stdout });
  try {
    console.log("\nExportador de respuestas de Microsoft Forms\n");
    const respondent = (await rl.question("Encuestado a exportar: ")).trim();
    if (!respondent) {
      throw new Error("Debes escribir el nombre del encuestado.");
    }
    const startResponseId = (await rl.question("ID de respuesta de Forms desde el que quieres exportar [todos]: ")).trim();
    const outputDir = buildOutputDir(respondent);

    console.log(`Carpeta de salida: ${outputDir}`);

    fs.mkdirSync(outputDir, { recursive: true });
    return { respondent, startResponseId, outputDir };
  } finally {
    rl.close();
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function navigateTo(page, url) {
  if (page.url() === url) {
    await page.waitForTimeout(200);
    return;
  }

  let lastError;
  for (let attempt = 1; attempt <= GOTO_RETRIES; attempt += 1) {
    try {
      await page.goto(url, { waitUntil: "commit", timeout: GOTO_TIMEOUT_MS });
      await page.waitForLoadState("domcontentloaded", { timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(300);
      return;
    } catch (error) {
      lastError = error;
      await page.waitForTimeout(400);
    }
  }

  throw lastError;
}

async function canReadForms(page) {
  try {
    return await page.evaluate(() => {
      const text = document.body?.innerText || "";
      return text.includes("Encuestado") || text.includes("Tiempo para completar") || text.includes("Ver resultados");
    });
  } catch {
    return false;
  }
}

function launchEdgeWithRemoteDebugging() {
  spawn(
    EDGE_PATH,
    [
      "--remote-debugging-port=9222",
      `--user-data-dir=${EDGE_PROFILE_DIR}`,
      `--profile-directory=${EDGE_PROFILE_NAME}`,
      "--new-window",
      getStartUrl()
    ],
    {
      detached: true,
      stdio: "ignore"
    }
  ).unref();
}

function closeEdgeProcesses() {
  return new Promise((resolve, reject) => {
    const child = spawn("taskkill", ["/IM", "msedge.exe", "/F"], {
      stdio: "ignore",
      shell: true
    });

    child.on("exit", () => resolve());
    child.on("error", reject);
  });
}

function isCdpAlive() {
  return new Promise((resolve) => {
    const request = http.get(`${CDP_URL}/json/version`, (response) => {
      response.resume();
      resolve(response.statusCode === 200);
    });

    request.on("error", () => resolve(false));
    request.setTimeout(1000, () => {
      request.destroy();
      resolve(false);
    });
  });
}

async function connectToBrowser() {
  let lastError;

  for (let attempt = 1; attempt <= CONNECT_RETRIES; attempt += 1) {
    try {
      return await chromium.connectOverCDP(CDP_URL);
    } catch (error) {
      lastError = error;
      if (attempt === 1 && String(error.message || error).includes("ECONNREFUSED")) {
        console.log("\nNo habia un Edge expuesto por CDP. Intentando abrir Edge automaticamente...");
        launchEdgeWithRemoteDebugging();
      }
      await sleep(CONNECT_RETRY_DELAY_MS);
    }
  }

  if (String(lastError?.message || lastError).includes("ECONNREFUSED")) {
    console.log("\nEdge ya estaba abierto sin CDP o no adopto el puerto. Intentando reiniciarlo con tu perfil actual...");
    await closeEdgeProcesses();
    await sleep(RELAUNCH_DELAY_MS);
    launchEdgeWithRemoteDebugging();

    for (let attempt = 1; attempt <= CONNECT_RETRIES; attempt += 1) {
      if (await isCdpAlive()) {
        return chromium.connectOverCDP(CDP_URL);
      }
      await sleep(CONNECT_RETRY_DELAY_MS);
    }

    throw new Error(
      "No pude conectarme a Edge por CDP en http://127.0.0.1:9222 incluso despues de reiniciar Edge con tu perfil. Revisa si Edge abrio correctamente y vuelve a ejecutar el script."
    );
  }

  throw lastError;
}

async function getFormsPage(context) {
  let formsPages = context.pages().filter((candidate) => /forms\.office\.com/i.test(candidate.url()));
  if (formsPages.length === 0) {
    const page = await context.newPage();
    try {
      await navigateTo(page, getStartUrl());
    } catch (error) {
      if (!/Timeout/i.test(String(error.message || error))) {
        throw error;
      }
      if (!(await canReadForms(page))) {
        throw error;
      }
    }
    formsPages = [page];
  }

  let bestPage = formsPages[0];
  let bestResponseId = -1;

  for (const candidate of formsPages) {
    try {
      await candidate.setViewportSize(VIEWPORT).catch(() => {});
      const response = await waitForResponseData(candidate, 3000);
      const numericId = Number(response.responseId || 0);
      if (numericId > bestResponseId) {
        bestResponseId = numericId;
        bestPage = candidate;
      }
    } catch {
      // ignorar pestañas de Forms que no hayan terminado de hidratar respuesta
    }
  }

  await bestPage.bringToFront().catch(() => {});
  await waitForResponseData(bestPage, 5000).catch(() => {});
  return bestPage;
}

async function readResponse(page) {
  await page.waitForTimeout(WAIT_BEFORE_READ_MS);

  const snapshot = await page.evaluate(() => {
    const bodyText = document.body?.innerText || "";
    const responseIdInput = document.querySelector("input[aria-label='Encuestado']");
    const respondentButton = Array.from(document.querySelectorAll("button")).find((button) =>
      (button.getAttribute("aria-label") || "").includes("Tiempo que ha necesitado")
    );

    return {
      url: location.href,
      bodyText,
      respondent: respondentButton ? (respondentButton.textContent || "").trim() : "",
      responseId: responseIdInput ? String(responseIdInput.value || "").trim() : ""
    };
  });

  return {
    respondent: snapshot.respondent || extractField(snapshot.bodyText, "Encuestado", "Tiempo para completar"),
    responseId: snapshot.responseId,
    caseId: extractField(snapshot.bodyText, "Id del caso / Id do caso", "3"),
    category: extractField(snapshot.bodyText, "Categorías Mexico", "5"),
    coverageDate: extractField(snapshot.bodyText, "Cobertura a la fecha / Cobertura até à data", "8"),
    ridx: new URL(snapshot.url).searchParams.get("ridx") || "unknown"
  };
}

async function move(page, label, previousRidx = "") {
  const button = page.getByRole("button", { name: label });
  if ((await button.count()) === 0) {
    return false;
  }

  const candidate = button.first();
  if (await candidate.isDisabled().catch(() => false)) {
    return false;
  }

  await candidate.click();
  if (previousRidx) {
    await page
      .waitForFunction(
        (expectedRidx) => new URL(location.href).searchParams.get("ridx") !== expectedRidx,
        previousRidx,
        { timeout: 2500 }
      )
      .catch(() => {});
  } else {
    await page.waitForLoadState("domcontentloaded").catch(() => {});
  }
  await page.waitForTimeout(WAIT_AFTER_MOVE_MS);
  return true;
}

async function moveToEdge(page, directionLabel) {
  while (true) {
    const current = await waitForResponseData(page, 4000);
    if (!(await move(page, directionLabel, current.ridx))) {
      break;
    }
    // avanzar hasta el extremo
  }
}

function buildResponseUrl(ridx) {
  const url = new URL(getStartUrl());
  url.searchParams.set("ridx", String(ridx));
  return url.toString();
}

async function waitForResponseData(page, timeoutMs = 10000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const response = await readResponse(page);
    if (response.responseId) {
      return response;
    }
    await page.waitForTimeout(250);
  }
  throw new Error("La pagina de Forms no termino de cargar una respuesta valida a tiempo.");
}

async function exportCurrentResponse(page, response, outputDir) {
  await page.waitForTimeout(WAIT_BEFORE_PDF_MS);
  const pdfPath = path.join(outputDir, buildPdfName(response));
  await page.pdf({
    path: pdfPath,
    printBackground: true,
    format: "A4",
    margin: { top: "10mm", right: "10mm", bottom: "10mm", left: "10mm" }
  });

  return { ...response, pdf: pdfPath };
}

async function collectAndExportResponsesFromId(page, respondent, startResponseId, outputDir) {
  const startNumeric = Number(startResponseId.trim());
  if (Number.isNaN(startNumeric)) {
    throw new Error(`El ID de respuesta debe ser numerico. Valor recibido: "${startResponseId}"`);
  }

  console.log(`Buscando respuestas de ${respondent} con ID mayor o igual a ${startNumeric}...`);
  const guessedRidx = Math.max(0, startNumeric - 11);
  await navigateTo(page, buildResponseUrl(guessedRidx));

  let current = await waitForResponseData(page, 15000);
  let currentNumericId = Number(current.responseId || 0);

  // Si el salto quedo por debajo del umbral, avanzar hacia respuestas mas nuevas.
  while (currentNumericId > 0 && currentNumericId < startNumeric) {
    if (!(await move(page, "Siguiente respuesta", current.ridx))) {
      break;
    }
    current = await waitForResponseData(page, 15000);
    currentNumericId = Number(current.responseId || 0);
  }

  const manifest = [];
  const seen = new Set();

  while (true) {
    const response = await waitForResponseData(page);
    if (!seen.has(response.ridx)) {
      seen.add(response.ridx);
      const numericId = Number(response.responseId || 0);

      // Desde el punto de arranque solo recorremos hacia respuestas mas nuevas.
      if (numericId > 0 && numericId < startNumeric) {
        if (!(await move(page, "Siguiente respuesta", response.ridx))) {
          break;
        }
        continue;
      }

      if (numericId >= startNumeric && response.respondent === respondent && response.caseId) {
        console.log(`Exportando respuesta ${response.responseId} de ${response.respondent}...`);
        manifest.push(await exportCurrentResponse(page, response, outputDir));
      }
    }

    if (!(await move(page, "Siguiente respuesta", response.ridx))) {
      break;
    }
  }

  if (manifest.length === 0) {
    throw new Error(
      `No encontre respuestas de "${respondent}" con ID de respuesta mayor o igual a "${startResponseId}".`
    );
  }

  return manifest.reverse();
}

async function collectAndExportAllResponses(page, respondent, outputDir) {
  const manifest = [];
  const seen = new Set();

  await moveToEdge(page, "Siguiente respuesta");

  while (true) {
    const response = await waitForResponseData(page);
    if (!seen.has(response.ridx)) {
      seen.add(response.ridx);
      if (response.respondent === respondent && response.caseId) {
        console.log(`Exportando respuesta ${response.responseId || "sin ID"} de ${response.respondent}...`);
        manifest.push(await exportCurrentResponse(page, response, outputDir));
      }
    }

    if (!(await move(page, "Respuesta anterior", response.ridx))) {
      break;
    }
  }

  if (manifest.length === 0) {
    throw new Error(`No encontre respuestas para "${respondent}".`);
  }

  return manifest;
}

async function main() {
  const { respondent, startResponseId, outputDir } = await askUser();
  const browser = await connectToBrowser();

  try {
    const context = browser.contexts()[0];
    if (!context) {
      throw new Error("No se encontro un navegador con depuracion remota en http://127.0.0.1:9222.");
    }

    const page = await getFormsPage(context);
    const manifest = startResponseId
      ? await collectAndExportResponsesFromId(page, respondent, startResponseId, outputDir)
      : await collectAndExportAllResponses(page, respondent, outputDir);

    const responses = manifest.map(({ pdf, ...response }) => response);

    console.log(`\nRespuestas detectadas para ${respondent}: ${responses.length}`);
    for (const response of responses) {
      console.log(`- ${response.responseId || "sin ID"} | ${response.caseId} | ${response.category} | ${response.coverageDate}`);
    }

    if (responses.length === 0) {
      throw new Error("No quedaron respuestas para exportar.");
    }

    const manifestPath = path.join(outputDir, MANIFEST_NAME);
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf8");

    console.log("\nExportacion terminada.");
    console.log(`Carpeta: ${outputDir}`);
    console.log(`Manifiesto: ${manifestPath}`);
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error(`\nError: ${error.message || error}`);
  process.exit(1);
});
