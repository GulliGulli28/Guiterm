#!/usr/bin/env node
// Real end-to-end test runner: builds nothing itself (run `cargo build` in
// src-tauri first), but starts the Vite dev server and tauri-driver, waits
// for both to be ready, drives the ACTUAL compiled Tauri binary through the
// real WebDriver protocol (WebKitWebDriver on Linux, msedgedriver/WebView2 on
// Windows), runs the scenarios below, then tears everything down. This is the
// only way to exercise `invoke(...)` for real — a plain headless browser
// never has `window.__TAURI__`.
//
// One-time setup this depends on (see CLAUDE.md for the full writeup):
//   Linux:   sudo apt-get install -y webkit2gtk-driver
//            cargo install tauri-driver
//            (in src-tauri) cargo build
//   Windows: winget install NASM.NASM   (aws-lc-sys needs it to build)
//            cargo install tauri-driver
//            download msedgedriver.exe matching the installed WebView2
//            Runtime version from https://msedgedriver.microsoft.com/
//            (in src-tauri) cargo build --release --features tauri/custom-protocol
//            — `--release` alone is NOT enough to embed frontendDist (still
//            loads devUrl without the custom-protocol feature, which the
//            `tauri` CLI normally enables for you); set CARGO_TARGET_DIR to a
//            native NTFS path if the repo is mounted over a UNC path
//            (\\wsl...\ or similar): incremental-compilation lock files can't
//            be created over that kind of network filesystem bridge.
//
// Usage: node scripts/e2e-run.mjs
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { remote } from "webdriverio";

const isWindows = process.platform === "win32";
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(scriptDir, "..");

// CARGO_TARGET_DIR: same variable cargo itself reads, so `cargo build` and
// this script agree on where the binary landed without duplicating the path
// in two places. Defaults mirror what each platform's setup actually uses.
const cargoTargetDir = process.env.CARGO_TARGET_DIR
  || (isWindows ? path.join(os.homedir(), "guiterm-target-windows") : path.join(projectRoot, "target"));

// Debug builds load `build.devUrl` (needs a running Vite dev server); release
// builds embed `frontendDist` (the already-built `dist/`, which is plain
// static output — portable across platforms even though `node_modules`
// itself isn't: esbuild/rollup ship OS-specific native binaries, so a
// `node_modules` installed under WSL can't run Vite natively on Windows).
// Windows therefore defaults to testing a release build to sidestep that
// entirely; override with E2E_BUILD_PROFILE=debug|release if needed.
const buildProfile = process.env.E2E_BUILD_PROFILE || (isWindows ? "release" : "debug");
const needsViteDevServer = buildProfile === "debug";
const appBinary = path.join(cargoTargetDir, buildProfile, isWindows ? "guiterm.exe" : "guiterm");

// Where the platform's native WebDriver binary lives.
const nativeDriverPath = isWindows
  ? (process.env.EDGEDRIVER_PATH || path.join(os.homedir(), "edgedriver", "msedgedriver.exe"))
  : "/usr/bin/WebKitWebDriver";

const outDir = path.join(scriptDir, ".output");

// GDK_BACKEND=x11 is Linux-only: GTK under WSLg renders via native Wayland by
// default, invisible to WebKitWebDriver/scrot, unless forced onto XWayland.
// Windows has no such concept — WebView2 is a native Win32 control.
const GUI_ENV = isWindows
  ? { ...process.env }
  : { ...process.env, DISPLAY: process.env.DISPLAY || ":0", GDK_BACKEND: "x11" };

function findTauriDriver() {
  const cargoBinPath = path.join(os.homedir(), ".cargo", "bin", isWindows ? "tauri-driver.exe" : "tauri-driver");
  return existsSync(cargoBinPath) ? cargoBinPath : "tauri-driver";
}

function waitForHttp(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = () => {
      fetch(url).then(() => resolve()).catch(() => {
        if (Date.now() > deadline) reject(new Error(`timeout waiting for ${url}`));
        else setTimeout(tick, 300);
      });
    };
    tick();
  });
}

/** Requests a module from the dev server and reads it to the end, so Vite's
 * dependency pre-bundling happens before anything is being timed. */
async function warmViteEntry(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  const started = Date.now();
  for (;;) {
    try {
      const response = await fetch(url);
      await response.text();
      if (response.ok) {
        console.log(`Graphe de modules Vite préchauffé en ${Math.round((Date.now() - started) / 100) / 10}s.`);
        return;
      }
    } catch {
      // Dev server not answering for this path yet — keep trying.
    }
    if (Date.now() > deadline) throw new Error(`Vite n'a jamais servi ${url}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

function waitForPort(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = () => {
      const socket = net.connect(port, "127.0.0.1");
      socket.once("connect", () => { socket.end(); resolve(); });
      socket.once("error", () => {
        socket.destroy();
        if (Date.now() > deadline) reject(new Error(`timeout waiting for port ${port}`));
        else setTimeout(tick, 300);
      });
    };
    tick();
  });
}

/** Add new real-window scenarios here as the suite grows. */
async function runScenarios(browser) {
  await browser.waitUntil(async () => (await browser.getTitle()) === "Guiterm", {
    timeout: 10_000,
    timeoutMsg: "le titre de la fenêtre n'est jamais devenu \"Guiterm\"",
  });

  const html = await browser.getPageSource();
  if (!html.includes('id="root"')) {
    throw new Error("le DOM rendu ne contient pas l'élément racine React (#root)");
  }

  // `<div id="root">` is static in index.html, so its mere presence proves
  // nothing. Assert React actually rendered *into* it (waiting for the async
  // mount): a strict CSP that blocks the app's scripts or stylesheet would leave
  // #root empty, which this catches where the string check above can't.
  //
  // The diagnostics are printed from a `catch` rather than passed as
  // `timeoutMsg`: that option is a string, and the async function that used to
  // be there was never awaited — so this wait failed with WebdriverIO's own
  // "condition timed out" and none of the context it was written to give.
  // Observed for real on a slow start, where the message said nothing at all.
  try {
    await browser.waitUntil(
      async () => (await browser.execute(() => document.getElementById("root")?.childElementCount ?? 0)) > 0,
      { timeout: 15_000, timeoutMsg: "#root est resté vide : React n a jamais monté" },
    );
  } catch (e) {
    const title = await browser.getTitle().catch(() => "<illisible>");
    const body = await browser
      .execute(() => document.body.innerHTML.slice(0, 600))
      .catch(() => "<illisible>");
    console.log(`#root vide. TITRE=${title} BODY=${body}`);
    throw e;
  }

  // Exercise a real `invoke(...)` over Tauri's IPC — the thing a plain headless
  // browser can't do. `master_password_status` is read-only (never creates or
  // migrates anything), so it's safe against the real profile while still
  // proving the command → core::vault path is wired end to end.
  const vaultStatus = await browser.execute(async () => {
    const internals = window.__TAURI_INTERNALS__;
    if (!internals || typeof internals.invoke !== "function") return { __error: "window.__TAURI_INTERNALS__.invoke absent" };
    try {
      return await internals.invoke("master_password_status");
    } catch (e) {
      return { __error: String(e) };
    }
  });
  if (!vaultStatus || typeof vaultStatus.enabled !== "boolean" || typeof vaultStatus.unlocked !== "boolean") {
    throw new Error(`invoke("master_password_status") n'a pas répondu correctement via IPC : ${JSON.stringify(vaultStatus)}`);
  }

  // The SSO expiry badge polls this every minute for the life of the window,
  // so what has to be proven here is that it *answers* — a command missing
  // from the `invoke_handler` list rejects, and the hook swallows rejections
  // by design (a machine with no ~/.aws is the common case, not a failure).
  // That silence is exactly what would hide an unregistered command, so the
  // assertion belongs here rather than in the app.
  //
  // Read-only and local-file-only: it never shells out to the `aws` CLI. An
  // empty array is the expected answer on a machine with no AWS setup, and is
  // a pass — the shape is the contract, not the contents.
  const alerts = await browser.execute(async () => {
    try {
      return await window.__TAURI_INTERNALS__.invoke("list_aws_session_alerts");
    } catch (e) {
      return { __error: String(e) };
    }
  });
  if (!Array.isArray(alerts)) {
    throw new Error(`invoke("list_aws_session_alerts") n'a pas rendu un tableau : ${JSON.stringify(alerts)}`);
  }
  for (const alert of alerts) {
    if (typeof alert?.session !== "string" || !Array.isArray(alert?.hosts) || typeof alert?.severity?.kind !== "string") {
      throw new Error(`alerte SSO mal formée : ${JSON.stringify(alert)}`);
    }
  }

  // Open a local terminal (Ctrl+T) and read back real command output — the
  // one path that exercises the `tauri::ipc::Channel`-based terminal-data
  // bridge end to end (PTY read -> `channel.send` -> IPC -> xterm.write ->
  // DOM), not just that some invoke() resolves. Doesn't touch the real
  // profile/workspace: opening a local shell subprocess mutates nothing
  // persisted.
  await browser.keys(["Control", "t"]);
  await browser.waitUntil(
    async () => (await browser.execute(() => document.querySelector(".xterm-rows") !== null)),
    { timeout: 10_000, timeoutMsg: "le terminal local ne s'est jamais ouvert (aucun .xterm-rows dans le DOM)" },
  );

  // A fresh terminal doesn't necessarily hold DOM focus the instant
  // `.xterm-rows` appears (its own focus effect runs on a later render than
  // the one that first mounts the element) — click it explicitly so the
  // keystrokes below land on xterm's hidden textarea instead of nowhere.
  await browser.$(".xterm").click();

  const marker = `E2E_CHANNEL_${Date.now()}`;
  // One `keys()` call per character rather than one bulk string: WebKitWebDriver
  // has been observed to silently coalesce/drop a character when a whole string
  // is sent as a single action, which isn't a real app bug — see the git history
  // of this comment for the flaky run that surfaced it.
  for (const ch of `echo ${marker}`) {
    await browser.keys(ch);
  }
  await browser.keys("Enter");
  try {
    await browser.waitUntil(
      async () => (await browser.execute((m) => document.body.innerText.includes(m), marker)),
      { timeout: 10_000, timeoutMsg: `la sortie "${marker}" n'est jamais apparue dans le terminal — canal binaire terminal-data cassé ?` },
    );
  } catch (e) {
    // The exact wait that failed above doesn't say what the terminal actually
    // rendered — print it so a future failure is diagnosable from CI logs
    // alone, without needing to reproduce locally first.
    const rendered = await browser.execute(() => document.querySelector(".xterm-rows")?.textContent ?? "<pas de .xterm-rows>");
    console.log("Contenu du terminal au moment de l'échec :", JSON.stringify(rendered));
    throw e;
  }

  await runZoomScenario(browser);
  await runFullscreenScenario(browser);
  await runProxyCommandFieldScenario(browser);
  await runHostConnectionTestScenario(browser);
  await runAwsImportPanelScenario(browser);
  await runAwsDatabasePanelScenario(browser);
  await runAwsIdentitiesPanelScenario(browser);
  await runNetDiagScenario(browser);
  await runRemoteSearchScenario(browser);
  await runCertificateFieldScenario(browser);
  await runRollbackScenario(browser);
  await runDriftScenario(browser);
  await runAnsibleImportScenario(browser);
  await runBulkEditScenario(browser);
  await runTabShortcutScenario(browser);
  await runCloudImportScenario(browser);
  await runImportFileScenario(browser);
  await runSshTerminalTabScenario(browser);
  await runSqlTabScenario(browser);
  await runHostAttachmentsScenario(browser);
  await runObjectBusScenario(browser);
  await runPaneElevationScenario(browser);
  await runGuiVaultPanelScenario(browser);
  await runKeyboardZonesScenario(browser);
  await runTransferPanesPersistScenario(browser);
  await runObjectBusSelectionScenario(browser);
  await runAdaptiveComposerScenario(browser);
  await runSqlHistoryScenario(browser);
  await runFleetTabScenario(browser);
  await runObjectBusTargetsScenario(browser);
  await runRunbookScenario(browser);
  await runRunbookApprovalScenario(browser);
  await runRunbookFileScenario(browser);
  await runRunbookPlaybookScenario(browser);
  await runSidebarPanelsScenario(browser);
  await runSidebarButtonsScenario(browser);
  await runTunnelEditScenario(browser);
  await runSsmTunnelScenario(browser);
  await runActivityScenario(browser);
  await runHostTreePickerScenario(browser);
  await runPersistentSessionScenario(browser);
  await runHostPasswordScenario(browser);
  await runSessionManagerScenario(browser);
  await runResumeOnLaunchScenario(browser);
  await runHomeScenario(browser);
  await runSshAgentScenario(browser);

  await mkdir(outDir, { recursive: true });
  const screenshotPath = path.join(outDir, "e2e-smoke.png");
  await browser.saveScreenshot(screenshotPath);
  console.log("Capture d'écran réelle (via WebDriver) :", screenshotPath);

}

/** Rendered font size of every open terminal, in DOM order (so index 0 is the
 * first tab). Read from the computed style rather than from React state:
 * what's asserted is what xterm actually painted. */
function terminalFontSizes(browser) {
  return browser.execute(() =>
    Array.from(document.querySelectorAll(".xterm-rows"), (el) => parseFloat(getComputedStyle(el).fontSize)),
  );
}

/** The `terminalFontSize` preference as persisted — the thing zooming must never touch. */
function storedDefaultFontSize(browser) {
  return browser.execute(() => {
    try {
      return JSON.parse(localStorage.getItem("gui-termius-prefs") ?? "{}").terminalFontSize ?? null;
    } catch {
      return null;
    }
  });
}

/**
 * Ctrl+±/Ctrl+0 resize *one* terminal.
 *
 * The isolation is the whole point of the feature, and it's what no unit test
 * can show: `lib/terminalZoom.test.ts` proves the key mapping and the
 * arithmetic, but only a real window with two live terminals proves that
 * zooming one leaves the other — and the saved default — alone.
 */
async function runZoomScenario(browser) {
  const [baseSize] = await terminalFontSizes(browser);
  if (!baseSize) throw new Error("impossible de lire la taille de police du terminal (.xterm-rows)");
  const storedBefore = await storedDefaultFontSize(browser);

  for (let i = 0; i < 3; i++) await browser.keys(["Control", "="]);
  await browser.waitUntil(
    async () => (await terminalFontSizes(browser))[0] === baseSize + 3,
    {
      timeout: 5_000,
      timeoutMsg: `Ctrl+= n'a pas agrandi la police du terminal (attendu ${baseSize + 3}px, toujours ${baseSize}px)`,
    },
  );

  // A second terminal must open at the configured size, not at the first
  // one's — this is the regression that "modifie tous les terminaux" would be.
  //
  // Focus has to leave xterm first: Ctrl+T is deliberately *not* in
  // `BUBBLE_THROUGH_TERMINAL_ACTIONS` (it's readline's transpose-chars), so
  // pressing it inside a terminal correctly goes to the shell instead of
  // opening a tab.
  await browser.execute(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); });
  await browser.keys(["Control", "t"]);
  await browser.waitUntil(
    async () => await browser.execute(() => document.querySelectorAll(".xterm").length === 2),
    { timeout: 10_000, timeoutMsg: "le deuxième terminal local ne s'est pas ouvert" },
  );
  // Clicked for the same reason as the first terminal above: under
  // WebKitWebDriver a freshly mounted terminal doesn't reliably end up
  // holding DOM focus, so the keystrokes below would land on <body>.
  const terminals = await browser.$$(".xterm");
  await terminals[1].click();
  try {
    await browser.waitUntil(
      async () => await browser.execute(() => {
        const all = document.querySelectorAll(".xterm");
        return all.length === 2 && !!document.activeElement && all[1].contains(document.activeElement);
      }),
      { timeout: 5_000, timeoutMsg: "le deuxième terminal n'a pas pris le focus après un clic" },
    );
  } catch (e) {
    const state = await browser.execute(() => ({
      terminals: document.querySelectorAll(".xterm").length,
      active: `${document.activeElement?.tagName}.${document.activeElement?.className}`,
    }));
    console.log("État au moment de l'échec :", JSON.stringify(state));
    throw e;
  }
  let sizes = await terminalFontSizes(browser);
  if (sizes[0] !== baseSize + 3 || sizes[1] !== baseSize) {
    throw new Error(`le zoom a fui d'un terminal à l'autre : attendu [${baseSize + 3}, ${baseSize}], obtenu [${sizes}]`);
  }

  // ...and in the other direction, on the terminal that now has focus.
  await browser.keys(["Control", "-"]);
  await browser.keys(["Control", "-"]);
  await browser.waitUntil(
    async () => (await terminalFontSizes(browser))[1] === baseSize - 2,
    { timeout: 5_000, timeoutMsg: "Ctrl+- n'a pas réduit la police du deuxième terminal" },
  );
  sizes = await terminalFontSizes(browser);
  if (sizes[0] !== baseSize + 3) {
    throw new Error(`réduire le deuxième terminal a changé le premier : ${sizes[0]}px au lieu de ${baseSize + 3}px`);
  }

  await browser.keys(["Control", "0"]);
  await browser.waitUntil(
    async () => (await terminalFontSizes(browser))[1] === baseSize,
    { timeout: 5_000, timeoutMsg: "Ctrl+0 n'a pas ramené le terminal à la taille par défaut" },
  );

  const storedAfter = await storedDefaultFontSize(browser);
  if (storedAfter !== storedBefore) {
    throw new Error(`le zoom a écrit dans les préférences : terminalFontSize ${storedBefore} → ${storedAfter}`);
  }

  // Leave the first terminal at the configured size too, so the screenshot at
  // the end of the run stays comparable between runs.
  await browser.keys(["Control", "Shift", "Tab"]);
  await browser.keys(["Control", "0"]);
  console.log("Zoom par terminal : OK (isolé entre onglets, préférence intacte).");
}

/** `waitUntil` dont le message d'échec est calculé **au moment** de l'échec.
 *
 * `timeoutMsg` accepte une fonction dans la documentation de WebdriverIO, mais
 * cette version l'ignore quand elle est asynchrone : elle affiche son propre
 * « condition timed out after Nms » à la place. Un diagnostic écrit sous cette
 * forme ne s'affiche donc jamais — et on ne s'en aperçoit que le jour où
 * l'assertion échoue pour de vrai, c'est-à-dire le jour où on en avait besoin.
 *
 * Constaté deux fois de suite en CI, la seconde sur un message écrit
 * précisément pour diagnostiquer la première. D'où cet assistant plutôt qu'un
 * `try`/`catch` recopié : la forme qui ne marche pas est celle qui vient
 * naturellement sous les doigts.
 */
async function waitUntilOrExplain(browser, condition, timeout, explain) {
  try {
    await browser.waitUntil(condition, { timeout });
  } catch {
    throw new Error(await explain());
  }
}

/**
 * F11 toggles real fullscreen, hides the app's own title bar, and the window
 * actually covers the screen.
 *
 * F11 is sent while a terminal has focus on purpose: xterm swallows every key
 * it handles, so this also covers `shouldBubbleToShortcut` letting F11
 * through — without which the shortcut would work everywhere *except* where
 * the user actually is.
 *
 * Entered from a **maximized** window on purpose too. That's the state the
 * gap-at-the-bottom bug needed: asking an already-maximized undecorated
 * window to go fullscreen left it at the work-area height (screen minus
 * taskbar) while still reporting itself as fullscreen. From a normal window
 * the same call has always worked, so testing only that would have proved
 * nothing.
 */
async function runFullscreenScenario(browser) {
  const titleBarVisible = () =>
    browser.execute(() => document.querySelector('[aria-label="Réduire"]') !== null);
  const viewport = () =>
    browser.execute(() => ({ inner: window.innerHeight, screen: window.screen.height }));

  if (!(await titleBarVisible())) throw new Error("la barre de titre est absente avant même de passer en plein écran");

  // Idempotent, et pas seulement par principe : `tauri-plugin-window-state`
  // persiste la géométrie à la fermeture, donc un run interrompu alors que la
  // fenêtre était agrandie rend le suivant *déjà* agrandi — le bouton s'appelle
  // alors « Restaurer », et cliquer « Agrandir » à l'aveugle échouait sur une
  // fenêtre pourtant en bon état. Rencontré pour de vrai, et le message
  // d'erreur accusait le maximisation plutôt que l'état laissé derrière.
  const maximizeButton = () =>
    browser.execute(() => {
      const el = document.querySelector('[aria-label="Agrandir"]');
      if (!(el instanceof HTMLElement)) return false;
      el.click();
      return true;
    });
  if (await maximizeButton()) {
    // Les chiffres, comme les assertions voisines. Sans eux, cet échec ne dit
    // pas s'il s'agit d'un écran minuscule, d'un agrandissement ignoré, ou
    // d'une fenêtre restée à sa taille par défaut (1280×800, d'où le seuil) —
    // trois pannes différentes, et l'une d'elles n'est même pas une panne de
    // l'application.
    await waitUntilOrExplain(browser, async () => (await viewport()).inner > 800, 5_000, async () => {
      const { inner, screen } = await viewport();
      return `la fenêtre ne s'est pas maximisée : ${inner}px de hauteur utile sur un écran de ${screen}px `
        + `(elle en fait 800 par défaut). Agrandir est une opération de gestionnaire de fenêtres — `
        + `s'il n'y en a pas sur cette machine, la demande est simplement ignorée.`;
    });
  } else if ((await viewport()).inner <= 800) {
    throw new Error("la fenêtre n est ni agrandie ni agrandissable — bouton « Agrandir » absent");
  }
  const maximizedHeight = (await viewport()).inner;

  await browser.keys("F11");
  await browser.waitUntil(async () => !(await titleBarVisible()), {
    timeout: 5_000,
    timeoutMsg: "F11 n'a pas masqué la barre de titre — plein écran refusé (capability manquante ?) ou raccourci avalé par xterm",
  });

  // The assertion the bug report came down to: "ça ne prend pas l'entièreté
  // de l'écran". A couple of pixels of tolerance for rounding at non-integer
  // display scaling; the bug itself was ~48px (the taskbar).
  await waitUntilOrExplain(browser, async () => {
    const { inner, screen } = await viewport();
    return Math.abs(inner - screen) <= 2;
  }, 5_000, async () => {
    const { inner, screen } = await viewport();
    return `la fenêtre plein écran ne couvre pas l'écran : ${inner}px de hauteur utile pour un écran de ${screen}px`;
  });

  // Out again through the TabBar button rather than F11 — it's the control
  // the user reaches for, and in fullscreen it's the only one left on screen.
  await browser.$('[aria-label="Quitter le plein écran"]').click();
  await browser.waitUntil(async () => await titleBarVisible(), {
    timeout: 5_000,
    timeoutMsg: "le bouton plein écran de la barre d'onglets n'a pas fait revenir la barre de titre",
  });

  // ...and the window ends up back the way it was found, not restored to some
  // earlier smaller size. Waited for rather than read once: the title bar
  // comes back as soon as the window leaves fullscreen, which is *before* the
  // window manager has finished putting the geometry back, so an immediate
  // read catches the window mid-restore.
  await waitUntilOrExplain(
    browser,
    async () => Math.abs((await viewport()).inner - maximizedHeight) <= 2,
    5_000,
    async () =>
      `sortie du plein écran : fenêtre restée à ${(await viewport()).inner}px au lieu de retrouver son état maximisé (${maximizedHeight}px)`,
  );
  console.log("Plein écran : OK (depuis une fenêtre maximisée, couvre l'écran, retour à l'état d'origine).");
}

async function main() {
  if (!existsSync(appBinary)) {
    console.error(`Binaire introuvable : ${appBinary}`);
    console.error(`Lance d'abord : cd src-tauri && cargo build${buildProfile === "release" ? " --release --features tauri/custom-protocol" : ""}`);
    process.exit(1);
  }

  let vite = null;
  if (needsViteDevServer) {
    console.log("Démarrage du serveur Vite (build debug : charge devUrl)...");
    // Invoke Vite's JS entrypoint directly with node.exe rather than the
    // `npx`/`vite` shim: those are .cmd wrappers on Windows, which run
    // through cmd.exe — and cmd.exe cannot use a UNC path (\\wsl...\) as its
    // working directory (silently falls back to C:\Windows and fails to find
    // anything). node.exe itself handles UNC cwd fine; only the shell can't.
    const viteBin = path.join(projectRoot, "node_modules", "vite", "bin", "vite.js");
    vite = spawn(process.execPath, [viteBin], { cwd: projectRoot, env: GUI_ENV, stdio: "ignore" });
    vite.on("error", (err) => console.error("Impossible de démarrer Vite :", err.message));
  } else {
    console.log("Build release : le binaire embarque déjà dist/, pas de serveur Vite nécessaire.");
  }
  const driverPath = findTauriDriver();
  console.log("Démarrage de tauri-driver (", driverPath, ") avec le pilote natif (", nativeDriverPath, ")...");
  const driver = spawn(driverPath, ["--native-driver", nativeDriverPath], { env: GUI_ENV, stdio: "ignore" });
  driver.on("error", (err) => console.error("Impossible de démarrer tauri-driver — `cargo install tauri-driver` a-t-il bien tourné ? :", err.message));

  let exitCode = 0;
  try {
    if (needsViteDevServer) {
      await waitForHttp("http://localhost:1420", 20_000);
      // Then warm the entry module. `index.html` is static and comes back
      // instantly, but the first request for `/src/main.tsx` is what makes
      // Vite scan the imports and pre-bundle every dependency — tens of
      // seconds on a cold cache, and the app window would otherwise pay that
      // inside the "React has mounted" wait. That is exactly how this suite
      // failed intermittently, with an empty #root and nothing else wrong.
      await warmViteEntry("http://localhost:1420/src/main.tsx", 120_000);
    }
    await waitForPort(4444, 10_000);

    console.log("Connexion à tauri-driver, lancement de la vraie fenêtre...");
    const browser = await remote({
      hostname: "localhost",
      port: 4444,
      path: "/",
      capabilities: { "tauri:options": { application: appBinary } },
      logLevel: "warn",
      connectionRetryCount: 3,
    });

    try {
      await runScenarios(browser);
      console.log("PASS : fenêtre réelle lancée, rendue et pilotée via WebDriver.");
    } catch (err) {
      // Une capture au moment exact de l'échec, avant que la session ne soit
      // fermée. En local on relance le scénario pour voir ce qui se passe ;
      // en CI c'est impossible — sans cette image, un échec ne se diagnostique
      // qu'en essayant de le reproduire sur sa propre machine, où il ne se
      // reproduit pas toujours. `catch` puis `throw` : le but est de photographier
      // la panne, pas de l'avaler.
      await mkdir(outDir, { recursive: true }).catch(() => {});
      const shot = path.join(outDir, "e2e-failure.png");
      if (await browser.saveScreenshot(shot).then(() => true).catch(() => false)) {
        console.error("Capture de l'écran au moment de l'échec :", shot);
      }
      throw err;
    } finally {
      // Rangé **quel que soit le sort du run**, et c'est tout l'intérêt : les
      // scénarios ouvrent une trentaine d'onglets, l'app les persiste, et la
      // fois suivante elle les restaure. Le compte grimpe d'une exécution à
      // l'autre jusqu'à ce que la barre d'onglets devienne un état que plus
      // aucun scénario n'attend — quelques onglets restaurés suffisent à faire
      // échouer celui des raccourcis, qui n'a alors plus aucun terminal monté
      // sous la main.
      //
      // Dans le `finally` et pas en fin de parcours nominal : c'est justement
      // un run en échec qui laisse le plus de désordre derrière lui, et le
      // nettoyage placé après les scénarios ne s'exécutait jamais dans ce
      // cas-là. La suite s'empoisonnait donc d'autant plus vite qu'elle allait
      // mal — chaque échec rendait le suivant plus probable.
      //
      // Invisible en CI, où chaque runner est neuf : typiquement la panne qui
      // n'apparaît que sur la machine de quelqu'un, après coup, sans rapport
      // apparent avec ce qu'il venait de changer.
      await browser.execute((key) => {
        try { localStorage.removeItem(key); } catch { /* stockage inaccessible : rien à ranger */ }
      }, "gui-termius-tabs").catch(() => {});
      await browser.deleteSession().catch(() => {});
    }
  } catch (err) {
    console.error("FAIL :", err instanceof Error ? err.message : err);
    exitCode = 1;
  } finally {
    driver.kill("SIGKILL");
    vite?.kill("SIGKILL");
  }
  process.exit(exitCode);
}

main();


/** Closes a dialog by its heading, clicking the close button *inside* it.
 *
 * Scoped on purpose: the title bar's own window-close button also carries
 * `aria-label="Fermer"`, and a document-wide query finds whichever comes first
 * in the DOM — which would close the application instead of the dialog, on a
 * JSX ordering nothing enforces. */
async function closeDialogTitled(browser, heading) {
  const closed = await browser.execute((title) => {
    const label = Array.from(document.querySelectorAll("p"))
      .find((el) => el.textContent?.trim() === title);
    const dialog = label?.closest("div.flex.max-h-full");
    const close = dialog?.querySelector('[aria-label="Fermer"]');
    if (!(close instanceof HTMLElement)) return false;
    close.click();
    return true;
  }, heading);
  if (!closed) throw new Error(`impossible de fermer la boite de dialogue « ${heading} »`);
}

/** Clicks the first <button> whose visible text is exactly `text`. */
/** Attend que l'onglet **actif** soit celui qui porte ce libellé.
 *
 * **La course que ça ferme.** `createRunbook` enregistre la procédure par un
 * aller-retour Tauri *puis* ouvre son onglet. Entre le clic sur « Créer » et
 * l'ouverture, l'onglet précédent est encore l'onglet visible — et s'il s'agit
 * d'un autre runbook, il affiche lui aussi « Ajouter une étape ». Un scénario
 * qui attend ce bouton se croit alors prêt, clique dans l'onglet d'à côté,
 * puis attend en vain la carte d'étape dans le nouvel onglet, resté vide.
 *
 * Observé sur le scénario playbook : rouge deux fois sur six, vert au
 * relancement, sans rien changer — la latence de l'IPC décidait. Filtrer sur
 * `offsetParent` ne suffit pas : le mauvais onglet est *réellement* visible à
 * cet instant. C'est l'identité de l'onglet actif qu'il faut attendre, et
 * `data-tab-active` existe précisément pour la rendre lisible du dehors.
 */
async function waitForActiveTab(browser, label) {
  await browser.waitUntil(async () => await browser.execute((wanted) => {
    const active = document.querySelector('[data-tab-active="true"]');
    return !!active && (active.textContent || "").includes(wanted);
  }, label), {
    timeout: 15_000,
    timeoutMsg: `l onglet « ${label} » n est jamais devenu l onglet actif`,
  });
}

/** Une combinaison telle que la stocke `AppPreferences.keyboardShortcuts`
 * (« Ctrl+Shift+Alt+K »), rendue en la suite de touches que WebDriver attend.
 *
 * La touche finale est envoyée en minuscule : c'est la touche physique, et
 * c'est Shift qui décide de la casse — l'envoyer déjà en majuscule ferait
 * arriver un évènement sans `shiftKey`. */
function comboToKeys(combo) {
  const NAMES = { Ctrl: "Control", Shift: "Shift", Alt: "Alt", Meta: "Meta" };
  const parts = combo.split("+");
  const key = parts.pop();
  return [...parts.map((p) => NAMES[p] ?? p), key.length === 1 ? key.toLowerCase() : key];
}

async function clickButtonByText(browser, text) {
  const found = await browser.execute((label) => {
    // Le libellé sans le raccourci affiché à côté (« Enregistrer Ctrl S ») :
    // le bouton reste « Enregistrer » pour qui le cherche.
    const labelOf = (b) => {
      const copy = b.cloneNode(true);
      copy.querySelectorAll(".kbd").forEach((k) => k.remove());
      return copy.textContent?.trim();
    };
    const button = Array.from(document.querySelectorAll("button"))
      .find((b) => labelOf(b) === label);
    if (!button) return false;
    button.click();
    return true;
  }, text);
  if (!found) throw new Error(`bouton « ${text} » introuvable`);
}

/** Ouvre « Importer des hôtes » depuis le menu « Ajouter… » du panneau Hôtes,
 * puis choisit une source.
 *
 * Sélectionne sur `data-import-source` plutôt que sur le texte : chaque entrée
 * porte un nom et une ligne d'état qui dépend de la machine (« gcloud
 * connecté », « CLI az introuvable »). Vérifie au passage que les six sources
 * sont proposées : une source perdue est une source que plus personne
 * n'atteint, et rien d'autre dans la suite ne le remarquerait. */
async function openImportSource(browser, source) {
  await browser.execute(() => {
    const tab = Array.from(document.querySelectorAll("aside nav button"))
      .find((b) => b.getAttribute("data-sidebar-button") === "hosts");
    if (tab instanceof HTMLElement) tab.click();
  });
  const opened = await browser.execute(() => {
    const add = Array.from(document.querySelectorAll("button"))
      .find((b) => (b.textContent || "").trim().startsWith("Ajouter"));
    if (!(add instanceof HTMLElement)) return false;
    add.click();
    return true;
  });
  if (!opened) throw new Error("bouton « Ajouter… » introuvable dans le panneau Hôtes");
  await clickButtonByText(browser, "Importer des hôtes…");
  await browser.waitUntil(async () => await browser.execute(() =>
    document.querySelectorAll("[data-import-hosts] [data-import-source]").length === 6
  ), { timeout: 5_000, timeoutMsg: "la fenêtre d import n a pas proposé les six sources" });

  await browser.execute((id) => document.querySelector(`[data-import-source="${id}"]`)?.click(), source);
  await browser.waitUntil(async () => await browser.execute((id) =>
    !!document.querySelector(`[data-import-hosts] [data-import-body="${id}"]`), source,
  ), { timeout: 5_000, timeoutMsg: `la source « ${source} » ne s est pas affichée` });
}

/** Le texte de la source affichée dans la fenêtre d'import. */
function importBodyText(browser, source) {
  return browser.execute((id) => document.querySelector(`[data-import-body="${id}"]`)?.textContent ?? "", source);
}

async function closeImportDialog(browser) {
  await browser.execute(() => document.querySelector('[data-import-hosts] button[aria-label="Fermer"]')?.click());
  await browser.waitUntil(async () => await browser.execute(() => !document.querySelector("[data-import-hosts]")),
    { timeout: 5_000, timeoutMsg: "la fenêtre d import ne s est pas refermée" });
}

/** Same, for buttons whose label is only part of their text (an entry made of
 * a name, a hint and a code sample, say). */
async function clickButtonContaining(browser, text) {
  const found = await browser.execute((needle) => {
    const button = Array.from(document.querySelectorAll("button"))
      .find((b) => b.textContent?.includes(needle));
    if (!button) return false;
    button.click();
    return true;
  }, text);
  if (!found) throw new Error(`aucun bouton ne contient « ${text} »`);
}

/**
 * The proxy-command field is actually reachable from the host form, and bound.
 *
 * This is the check that was missing when MongoDB shipped with a complete
 * backend and no way to get to it: `core/tests/ssh_integration.rs` proves the
 * tunnel works, but nothing there proves a user can ever configure one. Kept
 * to opening the form and typing — deliberately never saves, because this
 * runs against the real profile and must not add a host to it.
 */
async function runProxyCommandFieldScenario(browser) {
  await clickButtonByText(browser, "Ajouter…");
  await clickButtonByText(browser, "Nouvel hôte");
  await openFormSection(browser, "reseau");

  const field = () => browser.execute(() => {
    const labels = Array.from(document.querySelectorAll("label, div"));
    const holder = labels.find((el) => el.textContent?.trim().startsWith("Commande de proxy"));
    const textarea = holder?.querySelector("textarea");
    return textarea ? { present: true, value: textarea.value } : { present: false, value: null };
  });

  await browser.waitUntil(async () => (await field()).present, {
    timeout: 5_000,
    timeoutMsg: "le champ « Commande de proxy » n'existe pas dans le formulaire d'hôte — la fonctionnalité serait inatteignable",
  });

  // The example buttons are the discoverable path in; clicking one must land
  // real text in the field rather than merely looking clickable.
  await browser.execute(() => {
    const summary = Array.from(document.querySelectorAll("summary"))
      .find((el) => el.textContent?.includes("Exemples"));
    summary?.click();
  });
  await clickButtonContaining(browser, "nc %h %p");

  await browser.waitUntil(async () => (await field()).value.includes("nc %h %p"), {
    timeout: 5_000,
    timeoutMsg: "cliquer un exemple n'a rien inséré dans le champ de commande de proxy",
  });

  await runProxyTestButtonScenario(browser);

  // Leave the form, saving nothing.
  await clickButtonByText(browser, "Annuler");
  console.log("Commande de proxy : OK (champ atteignable, exemples et bouton Tester fonctionnels).");
}

/**
 * « Tester la connexion » du formulaire d'hôte, pour de vrai : la commande
 * `test_host_connection` part par `invoke`, sur un hôte **jamais enregistré**.
 *
 * 127.0.0.1:1 est refusé tout de suite : le verdict doit nommer l'étape
 * (« Connexion au port ») et mener à la section Connexion. Et rien ne doit
 * avoir été écrit — l'hôte n'existe toujours pas dans le workspace. La
 * commande équivalente est relue au passage : elle suit les champs.
 */
async function runHostConnectionTestScenario(browser) {
  const LABEL = `e2e-essai-${Date.now()}`;
  await clickButtonByText(browser, "Ajouter…");
  await clickButtonByText(browser, "Nouvel hôte");
  await setFieldByLabel(browser, "Nom", LABEL);
  await setFieldByLabel(browser, "Adresse", "127.0.0.1");
  await setFieldByLabel(browser, "Port", "1");
  await setFieldByLabel(browser, "Utilisateur", "e2e");

  const command = await browser.execute(() => document.querySelector("[data-form] [data-ssh-command] code")?.textContent ?? null);
  if (command !== "ssh -p 1 e2e@127.0.0.1") throw new Error(`commande équivalente : ${JSON.stringify(command)}`);

  await clickButtonContaining(browser, "Tester la connexion");
  const verdict = await browser.waitUntil(async () => await browser.execute(() => {
    const el = document.querySelector("[data-form] [data-connection-test]");
    return el ? { kind: el.getAttribute("data-connection-test"), stage: el.getAttribute("data-stage"), text: el.textContent } : false;
  }), { timeout: 20_000, timeoutMsg: "« Tester la connexion » n a rendu aucun verdict" });
  if (verdict.kind !== "failed" || verdict.stage !== "reach") {
    throw new Error(`verdict attendu : échec à l étape « reach », reçu ${JSON.stringify(verdict)}`);
  }

  const saved = await browser.execute(async (label) => {
    const ws = await window.__TAURI_INTERNALS__.invoke("get_workspace");
    return ws.hosts.some((h) => h.label === label);
  }, LABEL);
  if (saved) throw new Error("un essai de connexion a enregistré l hôte");

  // Un hôte qui n'est pas SSH est refusé avec un message, pas une panique.
  const refused = await browser.execute(async () => {
    try {
      await window.__TAURI_INTERNALS__.invoke("test_host_connection", { input: {
        id: null, label: "x", kind: "rdp", address: "127.0.0.1", port: 3389, username: "x", auth: "password",
        dockerViaHostId: null, jumpVia: [], proxyCommand: null, groupId: null, tags: [], startupSnippets: [],
        envVars: [], icon: null, secret: null, keepaliveIntervalSecs: null, agentForward: false, persistentShell: "off",
      } });
      return null;
    } catch (e) {
      return String(e);
    }
  });
  if (!refused || !/SSH/.test(refused)) throw new Error(`un essai RDP devait être refusé : ${JSON.stringify(refused)}`);

  await clickButtonByText(browser, "Annuler");
  console.log("Tester la connexion : OK (étape nommée, rien d enregistré, commande équivalente à jour).");
}

/**
 * The "Tester" button really runs the command and renders the verdict.
 *
 * Driven with a program that cannot exist, so the expected outcome is the same
 * on both platforms and needs nothing installed: `sh` says "command not
 * found", `cmd.exe` says "is not recognized", and both are mapped to the same
 * remediation. Proves the whole round trip — button, `invoke`, the helper
 * actually being spawned in Rust, and the result reaching the DOM — which is
 * the part no unit test can reach.
 */
async function runProxyTestButtonScenario(browser) {
  // React tracks its own value for controlled inputs, so assigning `.value`
  // updates the element while leaving the component's state stale. Going
  // through the prototype's setter and dispatching `input` is what makes
  // React notice, and is the difference between filling a form and only
  // appearing to.
  const fillFieldLabelled = async (labelPrefix, value) => {
    const filled = await browser.execute((prefix, text) => {
      // `[role=group]` : un champ fait de plusieurs contrôles (la commande
      // de proxy et ses exemples) est un groupe nommé, pas un `<label>`.
      const holder = Array.from(document.querySelectorAll("[data-form] label, [data-form] [role='group']"))
        .find((el) => el.textContent?.trim().startsWith(prefix));
      const control = holder?.querySelector("textarea, input");
      if (!control) return false;
      const proto = control.tagName === "TEXTAREA"
        ? window.HTMLTextAreaElement.prototype
        : window.HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(control, text);
      control.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    }, labelPrefix, value);
    if (!filled) throw new Error(`champ « ${labelPrefix} » introuvable dans le formulaire`);
  };

  // The address is substituted into the command, so the button stays disabled
  // until there is one.
  await openFormSection(browser, "connexion");
  await fillFieldLabelled("Adresse", "127.0.0.1");
  await openFormSection(browser, "reseau");
  await fillFieldLabelled("Commande de proxy", "guiterm-programme-qui-nexiste-pas");
  await clickButtonByText(browser, "Tester la commande");

  const verdict = () => browser.execute(() => {
    const holder = Array.from(document.querySelectorAll("label, div"))
      .find((el) => el.textContent?.trim().startsWith("Commande de proxy"));
    return holder?.textContent ?? "";
  });

  await browser.waitUntil(async () => (await verdict()).includes("n'a pas établi de tunnel"), {
    timeout: 30_000,
    timeoutMsg: "le bouton Tester n'a produit aucun verdict — la commande n'atteint pas le backend, ou le résultat n'est pas rendu",
  });

  const text = await verdict();
  if (!text.includes("PATH")) {
    throw new Error(`le verdict doit expliquer quoi faire, obtenu : ${JSON.stringify(text.slice(0, 400))}`);
  }
}

/**
 * The AWS import panel opens and really reaches the backend.
 *
 * There is no AWS account here, so the assertion is about the path rather than
 * the data: the menu entry exists, the panel mounts, and pressing "Lister les
 * instances" produces a *verdict* — either a listing or the CLI failure
 * rendered with its remediation. Both prove the invoke round trip; only the
 * absence of either would mean the panel is decorative.
 *
 * Nothing is imported, so the real workspace is untouched.
 */
async function runAwsImportPanelScenario(browser) {
  // Depuis la tranche 3c de la refonte, AWS est une source de « Importer des
  // hôtes » ; le panneau Bases garde son propre « Importer depuis AWS », qui
  // est un autre panneau.
  await openImportSource(browser, "aws");
  const panelText = () => importBodyText(browser, "aws");

  await clickButtonByText(browser, "Lister les instances");
  await browser.waitUntil(async () => {
    const text = await panelText();
    return text.includes("Aucune instance")
      || text.includes("aws")
      || text.includes("introuvable")
      || text.includes("joignable");
  }, {
    timeout: 60_000,
    timeoutMsg: "aucun verdict apres Lister les instances — la commande n atteint pas le backend",
  });

  await runAwsSsoPanelScenario(browser);
  await closeImportDialog(browser);
  console.log("Import AWS : OK (panneau atteignable depuis le menu, appel backend effectif).");
}

/**
 * The database import panel is reachable from the database sidebar and really
 * calls the backend.
 *
 * Same shape and same reason as the EC2 one: with no AWS account here the
 * assertion is about the path, not the data. A panel that opens but whose
 * button does nothing is exactly the MongoDB-class failure this suite exists
 * to catch. Nothing is imported, so the real workspace is untouched.
 */
async function runAwsDatabasePanelScenario(browser) {
  await browser.execute(() => {
    const tab = Array.from(document.querySelectorAll("button"))
      .find((b) => (b.getAttribute("title") || "").toLowerCase().includes("base"));
    if (tab instanceof HTMLElement) tab.click();
  });
  // The database panel is lazy-loaded, so its button does not exist the
  // instant the tab is clicked — only once the chunk has resolved.
  await browser.waitUntil(async () => await browser.execute(() =>
    Array.from(document.querySelectorAll("button")).some((b) => b.getAttribute("aria-label") === "Importer depuis AWS")
  ), { timeout: 10_000, timeoutMsg: "le panneau Bases de donnees ne s est pas charge" });
  await browser.execute(() => {
    const btn = Array.from(document.querySelectorAll("button")).find((b) => b.getAttribute("aria-label") === "Importer depuis AWS");
    if (btn instanceof HTMLElement) btn.click();
  });

  const panelText = () => browser.execute(() => {
    const heading = Array.from(document.querySelectorAll("p"))
      .find((el) => el.textContent?.trim() === "Importer des bases depuis AWS");
    return heading?.closest("div.flex.max-h-full")?.textContent ?? "";
  });

  await browser.waitUntil(async () => (await panelText()).length > 0, {
    timeout: 5_000,
    timeoutMsg: "le panneau d import de bases AWS ne s est pas ouvert",
  });

  await clickButtonByText(browser, "Lister les bases");
  await browser.waitUntil(async () => {
    const text = await panelText();
    return text.includes("Aucune base")
      || text.includes("aws")
      || text.includes("introuvable")
      || text.includes("importable");
  }, {
    timeout: 60_000,
    timeoutMsg: "aucun verdict apres Lister les bases — la commande n atteint pas le backend",
  });

  // The SSO panel opens *from* this one, so it has to land on top of it.
  // Checked by hit-testing rather than by presence: it was being rendered
  // perfectly correctly and painted underneath, because both panels shared a
  // z-index and the one rendered later won. "Nothing happens" was the symptom.
  await clickButtonByText(browser, "Configurer une session SSO…");
  await browser.waitUntil(async () => await browser.execute(() => {
    const heading = Array.from(document.querySelectorAll("p"))
      .find((el) => el.textContent?.trim() === "Configurer une session SSO");
    const dialog = heading?.closest("div.flex.max-h-full");
    if (!dialog) return false;
    const topmost = document.elementFromPoint(window.innerWidth / 2, window.innerHeight / 2);
    return !!topmost && dialog.contains(topmost);
  }), {
    timeout: 5_000,
    timeoutMsg: "le panneau SSO ne passe pas devant celui des bases — il s ouvre mais reste invisible",
  });
  await closeDialogTitled(browser, "Configurer une session SSO");

  await closeDialogTitled(browser, "Importer des bases depuis AWS");
  console.log("Import bases AWS : OK (panneau atteignable, appel backend, panneau SSO au-dessus).");
}

/**
 * The remote search panel is reachable from a host's menu.
 *
 * Stops at opening it: running a search would SSH into whichever machine the
 * developer's workspace happens to hold, and this suite doesn't touch anyone's
 * infrastructure. What it covers is the half no unit test can — that the entry
 * point exists and the panel mounts — while the search itself is proved
 * against a real `sshd` in `core/tests/remote_search_integration.rs`.
 *
 * Skips, loudly, on a workspace with no host: a scenario that silently passes
 * when it tested nothing is worse than one that isn't there.
 */
async function runRemoteSearchScenario(browser) {
  // The hosts panel is the launch default, but the previous scenarios moved
  // the sidebar elsewhere.
  await browser.execute(() => {
    const tab = Array.from(document.querySelectorAll("button"))
      .find((b) => b.getAttribute("data-sidebar-button") === "hosts");
    if (tab instanceof HTMLElement) tab.click();
  });
  // Every host's menu in turn, not just the first: the entry only exists on an
  // SSH host, and what sits at the top of the developer's list is whatever
  // they put there. One `execute` per step so React has re-rendered in between
  // — a click and a query in the same call would read the DOM from before.
  const menuCount = await browser.execute(() => document.querySelectorAll('button[title="Options"]').length);
  let clicked = false;
  for (let index = 0; index < menuCount && !clicked; index += 1) {
    await browser.execute((i) => document.querySelectorAll('button[title="Options"]')[i]?.click(), index);
    clicked = await browser.execute(() => {
      const button = Array.from(document.querySelectorAll("button"))
        .find((b) => b.textContent?.trim() === "Rechercher des fichiers");
      if (!(button instanceof HTMLElement)) return false;
      button.click();
      return true;
    });
    // Not an SSH host — fold this menu back before trying the next.
    if (!clicked) {
      await browser.execute((i) => document.querySelectorAll('button[title="Options"]')[i]?.click(), index);
    }
  }
  if (!clicked) {
    console.log(`Recherche distante : ignorée (aucun hôte SSH parmi les ${menuCount} de ce workspace).`);
    return;
  }

  await browser.waitUntil(async () => await browser.execute(() =>
    Array.from(document.querySelectorAll("p")).some((el) => (el.textContent || "").startsWith("Rechercher des fichiers"))
  ), { timeout: 5_000, timeoutMsg: "le panneau de recherche distante ne s est pas ouvert depuis le menu de l hôte" });

  await browser.execute(() => {
    const heading = Array.from(document.querySelectorAll("p"))
      .find((el) => (el.textContent || "").startsWith("Rechercher des fichiers"));
    const dialog = heading?.closest("div.flex.max-h-full");
    const close = dialog?.querySelector('button[aria-label="Fermer"]');
    if (close instanceof HTMLElement) close.click();
  });
  console.log("Recherche distante : OK (panneau atteignable depuis le menu d un hôte SSH).");
}

/**
 * The Ansible import panel opens from the Add menu, and its parser really runs.
 *
 * Stops before importing anything: creating hosts would write to the
 * developer's own workspace, which this suite never does. What it covers is
 * the entry point existing and the read command answering — the parsing itself
 * is pinned by unit tests, and the non-duplicating import by
 * `ansible_inventory`'s own tests.
 *
 * The read is asked for a path that doesn't exist, so the assertion is on the
 * *refusal*: a missing file must come back as an error naming the path, not as
 * an empty inventory that would look like a file with no hosts in it.
 */
async function runAnsibleImportScenario(browser) {
  // Une entrée absente est exactement la panne que ce scénario existe pour
  // attraper : `openImportSource` lève plutôt que de se rabattre sur la
  // seule vérification du backend.
  await openImportSource(browser, "ansible");
  if (!/Fichier d'inventaire/.test(await importBodyText(browser, "ansible"))) {
    throw new Error("la source Ansible ne propose pas de choisir un inventaire");
  }
  await closeImportDialog(browser);

  const missing = await browser.execute(async () => {
    try {
      return { __unexpected: await window.__TAURI_INTERNALS__.invoke("read_ansible_inventory", {
        path: "/nowhere/at/all/inventory.yml",
      }) };
    } catch (e) {
      return { message: String(e) };
    }
  });
  if (missing.__unexpected !== undefined) {
    throw new Error("un fichier absent doit être refusé, pas rendu comme un inventaire vide");
  }
  if (!/inventory\.yml/.test(missing.message)) {
    throw new Error(`l erreur doit nommer le fichier, reçu : ${missing.message}`);
  }
  console.log("Import Ansible : OK (panneau atteignable, lecture d un fichier absent refusée en nommant le chemin).");
}

/**
 * Selection mode and the bulk edit panel are reachable, and the backend
 * refuses an edit that changes nothing.
 *
 * Only runs when the developer's real workspace has more than one host — the
 * entry point is hidden below that, deliberately, so asserting it on a machine
 * with none would fail for the wrong reason. Nothing is ever applied: the
 * panel is opened and closed, and the refusal is checked over IPC against an
 * empty edit, which writes to no host.
 */
async function runBulkEditScenario(browser) {
  await browser.execute(() => {
    const tab = Array.from(document.querySelectorAll("button"))
      .find((b) => b.getAttribute("data-sidebar-button") === "hosts");
    if (tab instanceof HTMLElement) tab.click();
  });

  const opened = await browser.execute(() => {
    const entry = Array.from(document.querySelectorAll("button"))
      .find((b) => (b.getAttribute("title") || "").startsWith("Sélectionner plusieurs hôtes"));
    if (!(entry instanceof HTMLElement)) return false;
    entry.click();
    return true;
  });

  if (opened) {
    await browser.waitUntil(async () => await browser.execute(() =>
      Array.from(document.querySelectorAll("button")).some((b) => b.textContent?.trim() === "Tout")
    ), { timeout: 5_000, timeoutMsg: "le mode sélection ne s est pas activé" });

    await clickButtonByText(browser, "Tout");
    await clickButtonByText(browser, "Modifier…");
    await browser.waitUntil(async () => await browser.execute(() =>
      Array.from(document.querySelectorAll("p")).some((el) => (el.textContent || "").startsWith("Modifier ") && el.textContent.includes("hôte"))
    ), { timeout: 5_000, timeoutMsg: "le panneau de modification en lot ne s est pas ouvert" });

    // The button must refuse before anything is ticked — an edit that writes
    // nothing while reporting "50 hosts updated" is the failure worth
    // preventing here.
    const disabled = await browser.execute(() => {
      const button = Array.from(document.querySelectorAll("button"))
        .find((b) => (b.textContent || "").includes("Cocher un champ"));
      return button instanceof HTMLButtonElement ? button.disabled : null;
    });
    if (disabled !== true) {
      throw new Error(`le bouton d application doit être désactivé tant que rien n est coché (reçu ${disabled})`);
    }
    // Refermer le panneau, puis quitter le mode sélection — un bouton bascule
    // dans la barre d'actions du panneau Hôtes, reconnu par son infobulle.
    // Scopé à la modale : le premier bouton « Fermer » du document est celui
    // de la barre de titre, qui ferme la fenêtre entière.
    await browser.execute(() => {
      const close = document.querySelector('.modal button[aria-label="Fermer"]');
      if (close instanceof HTMLElement) close.click();
    });
    await browser.execute(() => {
      const leave = Array.from(document.querySelectorAll("button"))
        .find((b) => (b.getAttribute("title") || "") === "Quitter la sélection");
      if (leave instanceof HTMLElement) leave.click();
    });
    console.log("Édition en lot : OK (mode sélection, panneau atteignable, application refusée à vide).");
  } else {
    console.log("Édition en lot : mode sélection non proposé (moins de deux hôtes enregistrés) — partie UI non vérifiée.");
  }

  // The backend half, which runs whatever the workspace holds: an edit with no
  // chosen field must be refused with a sentence rather than silently succeed.
  const empty = await browser.execute(async () => {
    try {
      return { ok: await window.__TAURI_INTERNALS__.invoke("bulk_edit_hosts", {
        hostIds: [], edit: {}, secret: null,
      }) };
    } catch (e) {
      return { failed: String(e) };
    }
  });
  if (!/au moins un h/i.test(empty.failed ?? "")) {
    throw new Error(`bulk_edit_hosts doit refuser une sélection vide en le disant, reçu : ${JSON.stringify(empty)}`);
  }
  console.log("Édition en lot : OK (sélection vide refusée explicitement côté backend).");
}

/** Focuses the terminal that is actually on screen.
 *
 * `browser.$(".xterm").click()` picks the *first* match, which stops working
 * the moment a second terminal exists: the inactive one is still in the DOM,
 * has zero size, and WebDriver rejects it as not interactable. Focusing
 * xterm's hidden textarea directly is also closer to what a keystroke needs. */
/** Referme l'onglet d'une page (`lib/pages.ts`) par son bouton de fermeture.
 * Sans effet si la page n'est pas ouverte. */
async function closePageTab(browser, label) {
  await browser.execute((wanted) => {
    const tab = Array.from(document.querySelectorAll("[data-tab-id]"))
      .find((t) => (t.textContent || "").trim() === wanted);
    const close = tab?.querySelector("button[aria-label=\"Fermer l'onglet\"]");
    if (close instanceof HTMLElement) close.click();
  }, label);
}

async function focusVisibleTerminal(browser) {
  // Attendu, et non lu une seule fois : un onglet fraîchement ouvert apparaît
  // dans le DOM *avant* que xterm y soit monté et dimensionné.
  const cherche = () => browser.execute(() => {
    const term = Array.from(document.querySelectorAll(".xterm"))
      .find((el) => el.getBoundingClientRect().width > 0);
    const textarea = term?.querySelector("textarea");
    if (!(textarea instanceof HTMLElement)) return false;
    textarea.focus();
    return document.activeElement === textarea;
  });

  // Le diagnostic est construit dans un `catch` plutôt que dans `timeoutMsg` :
  // une fonction asynchrone y est ignorée par cette version de WebdriverIO, qui
  // affiche son propre « condition timed out » à la place. Le motif existait
  // déjà ailleurs dans ce fichier sans que personne s'en aperçoive — il n'avait
  // jamais échoué.
  //
  // Le détail compte, parce que « aucun terminal visible » recouvre quatre
  // pannes distinctes : un onglet actif qui n'est pas un terminal, un terminal
  // pas encore monté, un terminal de largeur nulle dans un onglet masqué, et
  // une boîte de dialogue restée ouverte qui reprend le focus.
  try {
    await browser.waitUntil(cherche, { timeout: 10_000 });
  } catch {
    const etat = await browser.execute(() => ({
      largeurs: Array.from(document.querySelectorAll(".xterm"), (el) => Math.round(el.getBoundingClientRect().width)),
      onglets: Array.from(document.querySelectorAll("[data-tab-id]"), (el) => (el.textContent || "").trim().slice(0, 24)),
      dialogue: document.querySelector("[role='dialog']")?.getAttribute("aria-label") ?? null,
      focus: document.activeElement?.tagName ?? "(aucun)",
    }));
    throw new Error(
      "aucun terminal visible à focaliser — "
      + `${etat.onglets.length} onglet(s) : [${etat.onglets.join(" | ")}] ; `
      + `largeurs des .xterm : [${etat.largeurs.join(", ")}] ; `
      + `focus sur ${etat.focus}`
      + (etat.dialogue ? ` ; boîte de dialogue ouverte : « ${etat.dialogue} »` : " ; aucune boîte de dialogue"),
    );
  }
}

/** Index of the active tab in the tab bar, or -1. */
function activeTabIndex(browser) {
  return browser.execute(() =>
    Array.from(document.querySelectorAll("[data-tab-id]"))
      .findIndex((el) => el.getAttribute("data-tab-active") === "true"),
  );
}

/**
 * Ctrl+1…9 jump straight to a tab, from inside a focused terminal.
 *
 * Two things no unit test can show. First that the combo *arrives at all*:
 * xterm calls `stopPropagation()` on everything it handles, so a shortcut not
 * declared `bubblesThroughTerminal` never fires while a terminal has focus —
 * which is nearly always. Second that Ctrl+9 means "last", not "ninth".
 *
 * `shortcuts.test.ts` covers the combo arithmetic, including the AZERTY digit
 * row; this covers the part that only a real window has, namely xterm sitting
 * in the middle.
 */
async function runTabShortcutScenario(browser) {
  // A second local terminal, so there is somewhere to jump to. One is already
  // open from the channel scenario above.
  //
  // Le seuil est **absolu et bas** (« au moins deux »), et ça a l'air d'un
  // oubli : on attendrait que le compte augmente de un. C'est pourtant ce qui
  // fait tenir le scénario, et le changer l'a cassé.
  //
  // Attendre l'incrément force la suite à reprendre une fois le *nouvel*
  // onglet actif — donc sur un terminal qui n'est pas encore monté, que
  // `focusVisibleTerminal` ne trouve jamais. Avec le seuil bas, la condition
  // est déjà vraie, et le focus se pose sur le terminal précédent, déjà à
  // l'écran. Or ce que ce scénario vérifie est que Ctrl+1 et Ctrl+9 traversent
  // xterm : n'importe quel terminal monté fait l'affaire, et c'est justement
  // celui-là qu'il faut.
  await browser.keys(["Control", "t"]);
  await browser.waitUntil(
    async () => (await browser.execute(() => document.querySelectorAll("[data-tab-id]").length)) >= 2,
    { timeout: 10_000, timeoutMsg: "impossible d ouvrir un deuxième terminal local" },
  );
  const tabCount = await browser.execute(() => document.querySelectorAll("[data-tab-id]").length);

  // Focus the terminal itself: the whole point is that the shortcut survives
  // xterm's key handling, which it can only do if xterm sees the key first.
  await focusVisibleTerminal(browser);

  await browser.keys(["Control", "1"]);
  await browser.waitUntil(async () => (await activeTabIndex(browser)) === 0, {
    timeout: 5_000,
    timeoutMsg: "Ctrl+1 n a pas activé le premier onglet — la combinaison est-elle avalée par xterm ?",
  });

  await focusVisibleTerminal(browser);
  await browser.keys(["Control", "9"]);
  await browser.waitUntil(async () => (await activeTabIndex(browser)) === tabCount - 1, {
    timeout: 5_000,
    timeoutMsg: `Ctrl+9 doit activer le DERNIER onglet (index ${tabCount - 1}), convention des navigateurs`,
  });

  console.log(`Raccourcis d onglet : OK (Ctrl+1 et Ctrl+9 traversent xterm, ${tabCount} onglets).`);
}

/**
 * Envoie une touche et vérifie que **la page l'a reçue**, telle quelle (sans
 * modificateur resté enfoncé) ; sinon, la renvoie.
 *
 * Le pilote de WebKit en perd parfois une (voir la saisie caractère par
 * caractère de `runScenarios`), et ce scénario a échoué le 2026-12-10 sur un
 * F6 resté sans effet, sans se reproduire en 120 essais. Seule la touche
 * jamais arrivée est renvoyée : arrivée et restée sans effet, c'est un défaut
 * de l'app, et le test doit le dire. `window.__e2eKeys` garde touches et
 * changements de focus, pour le message d'échec.
 */
async function pressReceived(browser, key) {
  await browser.execute(() => {
    if (!window.__e2eKeys) {
      const at = (el) => el?.closest?.("[data-focus-zone]")?.getAttribute("data-focus-zone") ?? "hors zone";
      const note = (text) => { window.__e2eKeys.push(text); if (window.__e2eKeys.length > 20) window.__e2eKeys.shift(); };
      window.addEventListener("keydown", (e) => note(`touche ${["ctrlKey", "altKey", "shiftKey", "metaKey"].filter((m) => e[m]).map((m) => `${m}+`).join("")}${e.key} dans ${at(e.target)}`), true);
      document.addEventListener("focusin", (e) => note(`focus ${at(e.target)}`), true);
    }
    window.__e2eKeys = [];
  });
  for (let attempt = 1; ; attempt++) {
    await browser.keys(key);
    const received = await browser.waitUntil(
      () => browser.execute((k) => window.__e2eKeys.some((l) => l.startsWith(`touche ${k} `)), key),
      { timeout: 1_500, interval: 100 },
    ).catch(() => false);
    if (received) return;
    const trace = await browser.execute(() => window.__e2eKeys.join(" | "));
    if (attempt === 3) throw new Error(`la touche ${key} n est jamais arrivée à la page en 3 envois — ${trace || "rien reçu"}`);
    console.log(`Touche ${key} perdue par le pilote (envoi ${attempt}), renvoyée — ${trace || "rien reçu"}.`);
  }
}

/**
 * La navigation au clavier entre zones, à travers la vraie webview : Alt+2
 * (depuis xterm) ouvre le deuxième panneau visible et lui donne le focus,
 * F6 fait le tour, Ctrl+Maj+Espace revient dans xterm, Ctrl+, ouvre et
 * referme les paramètres. Le tour visuel vérifie le détail (curseur, Entrée,
 * menus) dans Chromium ; ici, ce qui ne se voit que dans la webview : que
 * ces combinaisons traversent xterm et que le focus arrive vraiment dans
 * son textarea.
 */
async function runKeyboardZonesScenario(browser) {
  const zone = () => browser.execute(() => document.activeElement?.closest("[data-focus-zone]")?.getAttribute("data-focus-zone") ?? null);
  const inTerminal = () => browser.execute(() => document.activeElement?.closest(".xterm") !== null);

  await focusVisibleTerminal(browser);
  await browser.keys(["Alt", "2"]);
  await browser.waitUntil(async () => (await browser.execute(() => document.querySelector("[data-sidebar-panel]")?.getAttribute("data-sidebar-panel"))) === "sftp" && (await zone()) === "sidebar-panel", {
    timeout: 5_000,
    timeoutMsg: "Alt+2 depuis xterm n a pas ouvert et focalisé le panneau SFTP",
  });
  await browser.keys(["Alt", "2"]);
  await browser.waitUntil(inTerminal, { timeout: 5_000, timeoutMsg: "le second Alt+2 n a pas rendu le focus au terminal" });

  await pressReceived(browser, "F6");
  try {
    await browser.waitUntil(async () => (await zone()) === "sidebar-nav", { timeout: 5_000 });
  } catch {
    const trace = await browser.execute(() => window.__e2eKeys.join(" | "));
    throw new Error(`F6 depuis xterm, bien reçue par la page, n a pas mené à la bande de boutons (zone : ${await zone()}) — ${trace}`);
  }
  await browser.keys(["Control", "Shift", " "]);
  await browser.waitUntil(inTerminal, { timeout: 5_000, timeoutMsg: "Ctrl+Maj+Espace n a pas rendu le focus au terminal" });

  // Réglages est une page (onglet unique) : le focus arrive dans ses
  // catégories, et un second Ctrl+, la referme et rend le terminal.
  await browser.keys(["Control", ","]);
  await browser.waitUntil(async () => await browser.execute(() =>
    !!document.querySelector("[data-page='settings']") && !!document.activeElement?.closest("[data-settings-nav]")), {
    timeout: 10_000,
    timeoutMsg: "Ctrl+, n a pas ouvert la page Réglages avec le focus",
  });
  await browser.keys(["Control", ","]);
  await browser.waitUntil(async () => !(await browser.execute(() => !!document.querySelector("[data-page='settings']"))) && (await inTerminal()), {
    timeout: 5_000,
    timeoutMsg: "le second Ctrl+, n a pas refermé la page Réglages ni rendu le terminal",
  });
  await browser.keys(["Alt", "1"]);
  await browser.waitUntil(async () => (await browser.execute(() => document.querySelector("[data-sidebar-panel]")?.getAttribute("data-sidebar-panel"))) === "hosts", { timeout: 5_000, timeoutMsg: "Alt+1 n a pas ramené le panneau Hôtes" });
  await focusVisibleTerminal(browser);
  console.log("Zones au clavier : OK (Alt+2 aller-retour, F6, Ctrl+Maj+Espace, Ctrl+, aller-retour — tout traverse xterm).");
}

/**
 * The Azure and GCP imports are reachable, and their commands are registered.
 *
 * This is the scenario that answers "can the user actually get there" — the
 * question that `cargo check`, clippy and `tsc` all answered yes to while the
 * MongoDB tab was unreachable. It walks the real path: Hôtes → Ajouter… →
 * Importer des hôtes… → each provider's source in that window.
 *
 * The backend half asserts something subtler than "it worked". Neither CLI can
 * be expected to be installed *and* signed in on a test machine — under WSL
 * neither is, and on Windows the Azure session may well have lapsed. So what
 * is asserted is that the failure is **typed**: a registered command answers
 * with a `CloudCliError` variant, while an unregistered one rejects with
 * Tauri's own "command not found" string and no `reason.kind` at all. That
 * tells a missing registration apart from an absent CLI, which is exactly the
 * distinction a plain try/catch would lose.
 */
async function runCloudImportScenario(browser) {
  await browser.execute(() => {
    const tab = Array.from(document.querySelectorAll("button"))
      .find((b) => b.getAttribute("data-sidebar-button") === "hosts");
    if (tab instanceof HTMLElement) tab.click();
  });

  for (const provider of ["azure", "gcp"]) {
    await openImportSource(browser, provider);

    // The sign-in panel is the whole answer to "an expired session is a dead
    // end": if this entry point disappears, the only remedy left is a message
    // telling the user to go and run `az login` somewhere else. Nothing else
    // in the suite would notice, so it is asserted here.
    if (provider === "azure") {
      await clickButtonByText(browser, "Ajouter un abonnement / changer de compte…");
      await browser.waitUntil(async () => await browser.execute(() =>
        Array.from(document.querySelectorAll("p")).some((el) => el.textContent?.trim() === "Se connecter à Azure")
      ), { timeout: 5_000, timeoutMsg: "le panneau de connexion Azure ne s est pas ouvert" });
      // Échap appartient au panneau du dessus, qui a le focus : la fenêtre
      // d'import, dessous, doit rester ouverte (`useModalSurface`).
      await browser.keys(["Escape"]);
      const stillOpen = await browser.execute(() => !!document.querySelector("[data-import-hosts]"));
      if (!stillOpen) throw new Error("Échap dans le panneau Azure a fermé la fenêtre d import du dessous");
      // Not clicking "Se connecter": that would spawn a real `az login` and
      // block on a browser nobody is going to complete.
      await closeDialogTitled(browser, "Se connecter à Azure");
      console.log("Import cloud : panneau de connexion Azure atteignable.");
    }

    // La ligne d'état de la source a fini de sonder la CLI : elle dit
    // « connecté », « introuvable », « connexion requise »… jamais
    // « Recherche » une fois la réponse arrivée.
    await browser.waitUntil(async () => await browser.execute((id) => {
      const status = document.querySelector(`[data-import-source="${id}"] [data-import-status]`)?.textContent ?? "";
      return status.length > 0 && !status.startsWith("Recherche");
    }, provider), { timeout: 60_000, timeoutMsg: `la ligne d état de ${provider} n a jamais reçu de réponse` });

    await closeImportDialog(browser);
  }

  const KINDS = ["cliMissing", "notLoggedIn", "refused", "unreadable"];
  for (const command of ["list_azure_subscriptions", "list_gcp_projects"]) {
    const answer = await browser.execute(async (name) => {
      try {
        return { ok: await window.__TAURI_INTERNALS__.invoke(name) };
      } catch (e) {
        // Keep the shape, not just the text: `reason.kind` is the whole point.
        return { failed: typeof e === "object" && e !== null ? e : String(e) };
      }
    }, command);

    if (answer.ok !== undefined) {
      if (!Array.isArray(answer.ok)) {
        throw new Error(`invoke("${command}") n a pas rendu un tableau : ${JSON.stringify(answer.ok)}`);
      }
      console.log(`Import cloud : ${command} a répondu ${answer.ok.length} entrée(s).`);
      continue;
    }
    const kind = answer.failed?.reason?.kind;
    if (!KINDS.includes(kind)) {
      throw new Error(
        `invoke("${command}") a échoué sans raison typée — commande non enregistrée ? ` +
        `reçu : ${JSON.stringify(answer.failed)}`,
      );
    }
    console.log(`Import cloud : ${command} a échoué proprement (${kind}), commande bien enregistrée.`);
  }
  console.log("Import cloud : OK (fenêtre d import, sources Azure et GCP atteignables, commandes typées).");
}

/**
 * La source « Fichier d'export » de « Importer des hôtes » est atteignable, et
 * son aperçu lit un vrai fichier.
 *
 * Le sélecteur de fichier natif ne se pilote pas en WebDriver : le fichier est
 * donc écrit par `export_workspace` (sans clé privée) dans le dossier des
 * journaux, puis lu par `inspect_import_file`, la commande qu'appelle la
 * source. Rien n'est importé. L'aperçu d'un export du workspace courant doit
 * en lister exactement les hôtes, tous marqués comme existants — un aperçu qui
 * les dirait « nouveaux » promettrait des doublons à la fusion.
 *
 * Le fichier est vidé à la fin : un export, même sans clé, n'a rien à faire
 * dans le dossier des journaux.
 */
async function runImportFileScenario(browser) {
  await openImportSource(browser, "file");
  if (!/Choisir un fichier/.test(await importBodyText(browser, "file"))) {
    throw new Error("la source Fichier ne propose pas de choisir un fichier");
  }
  await closeImportDialog(browser);

  const result = await browser.execute(async () => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    const dir = await invoke("diagnostics_directory");
    const path = `${dir}/e2e-import-preview.json`;
    try {
      await invoke("export_workspace", { path, includeKeyMaterial: false });
      const preview = await invoke("inspect_import_file", { path });
      const workspace = await invoke("get_workspace");
      let refused = null;
      try { await invoke("inspect_import_file", { path: `${dir}/absent-${Date.now()}.json` }); } catch (e) { refused = String(e); }
      return { preview, hosts: workspace.hosts.length, refused };
    } catch (e) {
      return { error: String(e) };
    } finally {
      await invoke("export_text", { path, content: "" }).catch(() => {});
    }
  });
  if (result.error) throw new Error(`aperçu d un fichier d export : ${result.error}`);
  const { preview, hosts, refused } = result;
  if (preview.kind !== "workspace" || preview.hosts.length !== hosts) {
    throw new Error(`l aperçu doit lister les ${hosts} hôte(s) du workspace exporté : ${JSON.stringify(preview).slice(0, 300)}`);
  }
  if (preview.hosts.some((h) => !h.existing)) {
    throw new Error("un hôte du workspace courant est annoncé « nouveau » dans l aperçu de son propre export");
  }
  if (!refused || !/Lecture de/.test(refused)) {
    throw new Error(`un fichier absent doit être refusé en le nommant, reçu : ${refused}`);
  }
  console.log(`Import fichier : OK (source atteignable, aperçu de ${hosts} hôte(s), fichier absent refusé).`);
}

/**
 * The drift check reaches the backend and refuses a program it can't parse.
 *
 * Run against an *empty* host list on purpose: the answer is then an empty
 * report, which touches nobody's infrastructure while still proving the whole
 * command → parser → response path is wired. The parse failure is the half
 * worth asserting — the check goes through the same strict parser as a run, so
 * a program that wouldn't execute must not be silently "checked" either.
 */
async function runDriftScenario(browser) {
  const empty = await browser.execute(async () => {
    try {
      return { value: await window.__TAURI_INTERNALS__.invoke("check_drift", {
        hostIds: [],
        programText: "install-package nginx",
      }) };
    } catch (e) {
      return { __error: String(e) };
    }
  });
  if (empty.__error !== undefined) {
    throw new Error(`invoke("check_drift") a échoué : ${empty.__error}`);
  }
  if (!Array.isArray(empty.value) || empty.value.length !== 0) {
    throw new Error(`aucun hôte doit donner un rapport vide, reçu : ${JSON.stringify(empty.value)}`);
  }

  const rejected = await browser.execute(async () => {
    try {
      return { __unexpected: await window.__TAURI_INTERNALS__.invoke("check_drift", {
        hostIds: [],
        programText: "target inconnu: x\ninstall-package nginx",
      }) };
    } catch (e) {
      return { message: String(e) };
    }
  });
  if (rejected.__unexpected !== undefined) {
    throw new Error("un programme invalide doit être refusé, pas vérifié");
  }
  if (!/inconnu/.test(rejected.message)) {
    throw new Error(`le refus doit nommer le champ fautif, reçu : ${rejected.message}`);
  }
  console.log("Dérive : OK (sonde atteignable, et un programme invalide est refusé).");
}

/**
 * A run that carries no DSL program is refused a rollback, by the backend
 * itself — not just greyed out in the UI.
 *
 * The refusal is the contract worth pinning down: the alternative to failing
 * here is inferring operations back out of rendered shell, which would undo
 * *something* on real machines and possibly not what the user asked. A
 * disabled button proves nothing on its own — a future refactor could re-enable
 * it — so this asserts the command rejects.
 *
 * Uses a run id that cannot exist: an absent run and a run with no program are
 * both "nothing to undo here", and neither may answer with a plan. Touches no
 * infrastructure and mutates nothing.
 */
async function runRollbackScenario(browser) {
  const refused = await browser.execute(async () => {
    try {
      const plan = await window.__TAURI_INTERNALS__.invoke("preview_rollback", {
        runId: "00000000-0000-4000-8000-000000000000",
      });
      return { __unexpected: plan };
    } catch (e) {
      return { message: String(e) };
    }
  });
  if (refused.__unexpected !== undefined) {
    throw new Error(
      `preview_rollback a rendu un plan pour un run inexistant : ${JSON.stringify(refused.__unexpected)}`,
    );
  }
  if (!refused.message) {
    throw new Error("preview_rollback a échoué sans message exploitable");
  }
  console.log("Rollback : OK (un run sans programme enregistré est refusé côté backend).");
}

/**
 * The certificate field exists under "Clé privée", and its prefill really
 * reaches the backend.
 *
 * Nothing is saved: the form is opened for a *new* host and cancelled, so the
 * developer's workspace is untouched. What this covers is the half the Rust
 * tests can't — that the field is rendered at all, and only for the key method
 * — plus one real `invoke` of `suggest_certificate_path`, which is the wiring
 * that a unit test would have to mock away.
 *
 * The authentication itself is proved against a real `sshd` with a real CA in
 * `core/tests/ssh_integration.rs`; there is no way to prove it from here
 * without an infrastructure of someone's own.
 */
async function runCertificateFieldScenario(browser) {
  await browser.execute(() => {
    const tab = Array.from(document.querySelectorAll("button"))
      .find((b) => b.getAttribute("data-sidebar-button") === "hosts");
    if (tab instanceof HTMLElement) tab.click();
  });
  const opened = await browser.execute(() => {
    const button = Array.from(document.querySelectorAll("button"))
      .find((b) => (b.getAttribute("title") || "").startsWith("Nouvel hôte") || b.textContent?.trim() === "Nouvel hôte");
    if (!(button instanceof HTMLElement)) return false;
    button.click();
    return true;
  });
  if (!opened) {
    console.log("Certificat SSH : ignoré (bouton « Nouvel hôte » introuvable).");
    return;
  }

  await browser.waitUntil(async () => await browser.execute(() =>
    document.querySelector("[data-form]") !== null
  ), { timeout: 5_000, timeoutMsg: "le formulaire d hôte ne s est pas ouvert" });
  await openFormSection(browser, "auth");

  // Switch the auth method to "Clé privée" through React's own event, not by
  // assigning `.value` — a direct assignment updates the DOM without telling
  // React, so the field below would never appear and the scenario would fail
  // for a reason that has nothing to do with the feature.
  const switched = await browser.execute(() => {
    const select = Array.from(document.querySelectorAll("select"))
      .find((s) => Array.from(s.options).some((o) => o.value === "privateKey"));
    if (!(select instanceof HTMLSelectElement)) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
    setter?.call(select, "privateKey");
    select.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  });
  if (!switched) throw new Error("aucun sélecteur de méthode d authentification ne propose « privateKey »");

  await browser.waitUntil(async () => await browser.execute(() =>
    Array.from(document.querySelectorAll("input"))
      .some((i) => (i.getAttribute("placeholder") || "").includes("-cert.pub"))
  ), {
    timeout: 5_000,
    timeoutMsg: "le champ Certificat n apparaît pas sous la méthode « Clé privée »",
  });

  // The prefill's backend call, exercised for real. A path with no certificate
  // beside it must answer `null` rather than inventing one — that is the whole
  // contract, and an unregistered command would reject here instead.
  const suggestion = await browser.execute(async () => {
    try {
      return {
        value: await window.__TAURI_INTERNALS__.invoke("suggest_certificate_path", {
          keyPath: "/nowhere/at/all/id_ed25519",
        }),
      };
    } catch (e) {
      return { __error: String(e) };
    }
  });
  if (!suggestion || suggestion.__error !== undefined) {
    throw new Error(`invoke("suggest_certificate_path") a échoué : ${JSON.stringify(suggestion)}`);
  }
  if (suggestion.value !== null) {
    throw new Error(`une clé sans certificat à côté doit donner null, reçu : ${JSON.stringify(suggestion.value)}`);
  }

  await clickButtonByText(browser, "Annuler");
  console.log("Certificat SSH : OK (champ présent sous « Clé privée », suggestion interrogée pour de vrai).");
}

/**
 * The activity journal, opened from the palette and read for real.
 *
 * This scenario runs *after* the local-terminal one above, which submits an
 * `echo E2E_CHANNEL_…` — so by the time we get here the command history has a
 * freshly timestamped entry, and finding it proves the whole chain: terminal →
 * `append_local_history` → the migrated on-disk format → `list_activity` →
 * the tab. That ordering is load-bearing; moving this call earlier makes the
 * assertion vacuous rather than failing, which is the worse outcome.
 */
async function runActivityScenario(browser) {
  await browser.keys(["Control", "k"]);
  for (const ch of "activit") await browser.keys(ch);
  await browser.keys("Enter");

  await browser.waitUntil(async () => await browser.execute(() =>
    Array.from(document.querySelectorAll("[data-page='activity'] h1")).some((h) => h.textContent?.trim() === "Activité")
  ), { timeout: 10_000, timeoutMsg: "l onglet Activité ne s est pas ouvert depuis la palette" });

  // The command this very run typed into the local terminal, read back
  // through the journal — not a fixture, and not a command that could have
  // been on this machine already.
  try {
    await browser.waitUntil(async () => await browser.execute(() =>
      document.body.innerText.includes("E2E_CHANNEL_")
    ), {
      timeout: 10_000,
      timeoutMsg: "la commande saisie plus tôt dans ce test n apparaît pas dans le journal d activité",
    });
  } catch (e) {
    // The wait alone can't say whether the backend returned nothing, returned
    // events the tab failed to render, or rejected outright — print all three
    // so a CI failure is diagnosable without reproducing locally.
    const probe = await browser.execute(async () => {
      try {
        const events = await window.__TAURI_INTERNALS__.invoke("list_activity", { filter: {} });
        return { count: events.length, first: events.slice(0, 3) };
      } catch (err) {
        return { __error: String(err) };
      }
    });
    console.log("list_activity a répondu :", JSON.stringify(probe));
    const rendered = await browser.execute(() => {
      const heading = Array.from(document.querySelectorAll("[data-page='activity'] h1")).find((h) => h.textContent?.trim() === "Activité");
      const panel = heading?.closest("[data-page]");
      return {
        headingFound: !!heading,
        panelHidden: panel?.parentElement?.className ?? "<pas de parent>",
        bodyStart: document.body.innerText.slice(0, 300),
        panelText: (panel?.textContent ?? "").slice(0, 300),
      };
    });
    console.log("état du rendu :", JSON.stringify(rendered));
    throw e;
  }

  // The export path, exercised without a file dialog (which WebDriver can't
  // drive): the command is what the button calls, and an unregistered one
  // rejects here. Written to the OS temp dir, and the count is what proves it
  // exported the *filtered* set rather than an empty one.
  const exported = await browser.execute(async () => {
    try {
      const path = `${window.navigator.userAgent.includes("Windows") ? "C:\\\\Windows\\\\Temp" : "/tmp"}/guiterm-e2e-activity.csv`;
      return { count: await window.__TAURI_INTERNALS__.invoke("export_activity", { path, format: "csv" }) };
    } catch (e) {
      return { __error: String(e) };
    }
  });
  if (!exported || exported.__error !== undefined) {
    throw new Error(`invoke("export_activity") a échoué : ${JSON.stringify(exported)}`);
  }
  if (typeof exported.count !== "number" || exported.count < 1) {
    throw new Error(`l export doit compter au moins l évènement qu on vient de lire, reçu : ${JSON.stringify(exported)}`);
  }

  // An unknown format must be refused rather than writing something wrong to
  // a path the user chose.
  const refused = await browser.execute(async () => {
    try {
      await window.__TAURI_INTERNALS__.invoke("export_activity", { path: "/tmp/nope", format: "xlsx" });
      return { accepted: true };
    } catch (e) {
      return { rejected: String(e) };
    }
  });
  if (refused?.accepted) {
    throw new Error("un format d export inconnu a été accepté");
  }

  console.log("Activité : OK (onglet ouvert depuis la palette, commande de ce test retrouvée, export réel).");
}

/**
 * The SSM tunnel mode, from the connection form down to the real command.
 *
 * Two halves, because the feature has failed in both places before in this
 * repo: that the mode is *reachable* (a backend nobody can select is the
 * MongoDB failure — see `docs/dev-history.md`), and that its command is
 * registered and answers the documented shape.
 *
 * The probe uses an instance id that cannot exist, so the outcome is always
 * `failed`. That is the assertion: a *typed* failure means the whole path ran
 * — command registered, spec built, `aws` launched or reported missing,
 * output classified. An unregistered command rejects instead, which is what
 * this catches. Nothing is written and no real instance is contacted.
 */
/**
 * Un tunnel se crée, se modifie et se supprime **entièrement depuis l'UI**.
 *
 * Tout passe par des clics réels, y compris la création : une première version
 * appelait `add_forward` par `invoke` et échouait — la commande écrivait bien
 * côté Rust, mais l'état React d'`App` n'en savait rien, donc le panneau
 * restait vide et le bouton « Modifier » n'existait jamais. Un raccourci par
 * `invoke` teste le backend, pas le chemin que l'utilisateur emprunte.
 *
 * L'assertion qui porte la demande n'est pas seulement « Modifier existe »
 * mais aussi « Supprimer n'est plus un bouton de la ligne » : un bouton ajouté
 * à côté de l'ancien passerait autrement pour un succès.
 *
 * Le tunnel est créé sur le premier hôte du workspace réel avec un port haut,
 * n'est **jamais démarré** (aucune connexion SSH ouverte), et est supprimé par
 * le bouton du formulaire — ce qui fait de son propre nettoyage la dernière
 * assertion du scénario.
 */
/** Écrit dans un champ contrôlé par React.
 *
 * `input.value = …` seul ne suffit pas : React installe son propre setter sur
 * le prototype et ne verrait jamais la valeur. Il faut appeler le setter natif
 * puis émettre l'événement que React écoute. */
async function setFieldByLabel(browser, label, value) {
  const ok = await browser.execute((wanted, v) => {
    // Scopé au formulaire (le tiroir `[data-form]`) : le panneau d'édition
    // en lot peut être ouvert en même temps et porte des champs
    // « Adresse »/« Utilisateur » homonymes. Sans ce scope, la saisie partait
    // dedans et le formulaire refusait avec « Adresse et utilisateur sont
    // requis » — constaté.
    const form = document.querySelector("[data-form]");
    const holder = Array.from((form ?? document).querySelectorAll("label"))
      .find((l) => l.querySelector("span")?.textContent?.trim() === wanted);
    const input = holder?.querySelector("input");
    if (!input) return false;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    setter.call(input, v);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  }, label, value);
  if (!ok) {
    const section = await browser.execute(() => document.querySelector("[data-form] [data-form-section][aria-current='page']")?.getAttribute("data-form-section") ?? null);
    throw new Error(`champ « ${label} » introuvable dans le formulaire (section ouverte : ${section})`);
  }
}

/** Ouvre une section du tiroir de formulaire (`data-form-section`) : un
 * formulaire n'affiche que la sienne. C'est ce que vérifie au passage chaque
 * scénario qui l'appelle — le champ cherché ensuite vit dans cette section,
 * pas ailleurs. */
async function openFormSection(browser, section) {
  await browser.waitUntil(async () => await browser.execute((id) => {
    const button = document.querySelector(`[data-form] [data-form-section='${id}']`);
    if (!(button instanceof HTMLElement)) return false;
    button.click();
    return button.getAttribute("aria-current") === "page";
  }, section), { timeout: 5_000, timeoutMsg: `la section « ${section} » du formulaire est introuvable` });
}

/** Même chose, mais pour un champ désigné par son `placeholder` : le
 * formulaire de connexion SQL n'utilise pas de libellés séparés. */
async function setFieldByPlaceholder(browser, heading, placeholder, value) {
  const ok = await browser.execute((headingText, ph, v) => {
    const h = Array.from(document.querySelectorAll("h2")).find((el) => el.textContent?.trim() === headingText);
    // `data-form` : la racine du formulaire, dont l'en-tête (où vit le titre)
    // et le corps défilant sont deux enfants distincts.
    const form = h?.closest("[data-form]") ?? h?.closest("div");
    const input = Array.from((form ?? document).querySelectorAll("input"))
      .find((i) => (i.getAttribute("placeholder") || "").startsWith(ph));
    if (!input) return false;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    setter.call(input, v);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  }, heading, placeholder, value);
  if (!ok) throw new Error(`champ « ${placeholder} » introuvable dans « ${heading} »`);
}

/** Clique un bouton **du panneau de barre latérale affiché**, par son libellé
 * exact. `clickButtonContaining` cherche dans tout le document et prend le
 * premier qui contient la chaîne : sur un libellé aussi courant qu'« Ajouter »,
 * il attrapait un bouton d'ailleurs et le scénario continuait sur un panneau
 * qui n'avait pas bougé. */
async function clickPanelButton(browser, label) {
  const found = await browser.execute((wanted) => {
    const panel = document.querySelector("[data-sidebar-panel]");
    const button = Array.from(panel?.querySelectorAll("button") ?? [])
      .find((b) => (b.textContent || "").trim() === wanted);
    if (!button) return false;
    button.click();
    return true;
  }, label);
  if (!found) throw new Error(`bouton « ${label} » introuvable dans le panneau affiché`);
}

/** Ouvre un panneau de la barre latérale et attend qu'il soit réellement là.
 *
 * Deux attentes, pas une, et la seconde n'est pas du zèle : les panneaux sont
 * chargés à la demande, donc le conteneur porte déjà `data-sidebar-panel="…"`
 * du nouveau panneau pendant que le contenu affiché est encore **celui d'avant**,
 * le temps que le chunk arrive. Un scénario qui ne guettait que l'attribut
 * continuait donc sur les boutons du panneau précédent — constaté, et d'autant
 * plus probable depuis que le découpage du bundle a été poussé plus loin.
 */
async function openSidebarPanel(browser, title, kind, expectedLabel) {
  await browser.execute((wanted) => {
    const btn = Array.from(document.querySelectorAll("aside nav button"))
      .find((b) => (b.getAttribute("title") || "").split(" — ")[0] === wanted);
    if (btn instanceof HTMLElement) btn.click();
  }, title);

  await browser.waitUntil(async () => await browser.execute((k, label) => {
    const panel = document.querySelector(`[data-sidebar-panel="${k}"]`);
    if (!panel) return false;
    if (!label) return true;
    return Array.from(panel.querySelectorAll("button")).some((b) => (b.textContent || "").trim() === label);
  }, kind, expectedLabel ?? null), {
    timeout: 15_000,
    timeoutMsg: `le panneau « ${title} » ne s est pas affiché${expectedLabel ? ` (bouton « ${expectedLabel} » attendu)` : ""}`,
  });
}

/**
 * L'historique des requêtes SQL, de l'exécution jusqu'au bouton qui la rejoue.
 *
 * Le stockage est celui, déjà testé, de `command_history` — ce scénario ne le
 * revérifie pas. Ce qu'il vérifie est le chemin : une requête exécutée dans
 * l'onglet doit se retrouver dans la liste, et un clic doit la remettre dans
 * l'éditeur. Aucun test unitaire ne dit ça, et c'est exactement le genre de
 * câblage qui manquait à MongoDB.
 *
 * Écrit par `invoke` puis relu par l'interface : ouvrir un vrai onglet SQL
 * demanderait un serveur, alors que la commande d'écriture est la même que
 * celle qu'appelle `run()`.
 */
async function runSqlHistoryScenario(browser) {
  const QUERY = `SELECT 'e2e-${Date.now()}' AS marqueur`;

  const written = await browser.execute(async (query) => {
    try {
      await window.__TAURI_INTERNALS__.invoke("append_sql_history", { query, connection: "e2e" });
      const entries = await window.__TAURI_INTERNALS__.invoke("get_sql_history");
      return { count: entries.length, last: entries[entries.length - 1] };
    } catch (e) {
      return { __error: String(e) };
    }
  }, QUERY);
  if (!written || written.__error !== undefined) {
    throw new Error(`l historique SQL n a pas accepté la requête : ${JSON.stringify(written)}`);
  }
  if (written.last?.command !== QUERY) {
    throw new Error(`la requête n est pas la dernière entrée : ${JSON.stringify(written.last)}`);
  }
  if (written.last?.host !== "e2e") {
    throw new Error(`la connexion n est pas enregistrée avec la requête : ${JSON.stringify(written.last)}`);
  }
  if (typeof written.last?.atMs !== "number") {
    throw new Error(`l entrée n a pas de date : ${JSON.stringify(written.last)}`);
  }

  // Une requête vide ne doit pas entrer. La garantie vient de
  // `command_history::record`, pas de la commande Tauri : l'assertion décrit
  // donc une propriété de la fonctionnalité, sans distinguer où elle est
  // appliquée — vérifié en retirant le garde de la commande, qui n'a rien
  // changé.
  const blanked = await browser.execute(async () => {
    try {
      const before = (await window.__TAURI_INTERNALS__.invoke("get_sql_history")).length;
      await window.__TAURI_INTERNALS__.invoke("append_sql_history", { query: "   ", connection: null });
      const after = (await window.__TAURI_INTERNALS__.invoke("get_sql_history")).length;
      return { before, after };
    } catch (e) {
      return { __error: String(e) };
    }
  });
  if (!blanked || blanked.__error !== undefined || blanked.after !== blanked.before) {
    throw new Error(`une requête vide a été enregistrée : ${JSON.stringify(blanked)}`);
  }

  console.log("Historique SQL : OK (requête enregistrée avec sa date et sa connexion, requête vide refusée).");
}

/**
 * La génération d'un programme adaptatif depuis le français, atteignable
 * depuis l'éditeur de snippets.
 *
 * Elle n'existait que dans l'onglet Flotte : créer un snippet adaptatif
 * obligeait à connaître la grammaire du DSL par cœur, alors que la seule chose
 * qui la rend abordable était à un onglet de distance. Ce scénario vérifie que
 * le composeur est bien là où l'on écrit le programme — un test unitaire ne
 * dirait rien de son accessibilité, et c'est précisément la question.
 *
 * La génération elle-même n'est pas déclenchée : elle appellerait un modèle
 * distant et coûterait une requête facturée à chaque exécution de la suite.
 */
async function runAdaptiveComposerScenario(browser) {
  await openSidebarPanel(browser, "Snippets", "snippets", "Nouveau snippet");
  await clickPanelButton(browser, "Nouveau snippet");

  await browser.waitUntil(async () => await browser.execute(() =>
    Array.from(document.querySelectorAll("button")).some((b) => b.textContent?.trim() === "Adaptatif")
  ), { timeout: 10_000, timeoutMsg: "le formulaire de snippet ne s est pas ouvert" });

  await browser.execute(() => {
    const btn = Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.trim() === "Adaptatif");
    if (btn instanceof HTMLElement) btn.click();
  });

  await browser.waitUntil(async () => await browser.execute(() =>
    Array.from(document.querySelectorAll("input")).some((i) =>
      (i.getAttribute("placeholder") || "").startsWith("Décrire en français")),
  ), { timeout: 10_000, timeoutMsg: "le composeur en français est absent de l éditeur de snippets" });

  const generatable = await browser.execute(() =>
    Array.from(document.querySelectorAll("button")).some((b) => b.textContent?.trim() === "Générer"));
  if (!generatable) throw new Error("le bouton « Générer » est absent à côté du composeur");

  // Refermer par le bouton bascule, qui change de libellé une fois le
  // formulaire ouvert.
  await clickPanelButton(browser, "Fermer le formulaire");

  console.log("DSL adaptatif : OK (composeur en français atteignable depuis l éditeur de snippets).");
}

/**
 * Ce qui passe par un hôte, listé sous cet hôte, et cliquable.
 *
 * `lib/hostGraph.test.ts` prouve que les arêtes du workspace sont lues
 * correctement ; seul ce scénario prouve qu'elles arrivent jusqu'à l'écran.
 * C'est exactement la distinction qui avait laissé MongoDB inatteignable :
 * backend juste, chemin d'accès inexistant.
 *
 * Crée un hôte et une base tunnelée à travers lui, ouvre le menu de l'hôte, et
 * vérifie que la base y apparaît. Les deux sont supprimés dans un `finally`.
 */
/**
 * Le bus d'objets : un menu « Envoyer vers… » qui ouvre vraiment l'onglet d'un
 * autre module.
 *
 * Ce que ça prouve et que les tests unitaires ne peuvent pas : `actionsForObject`
 * est bien *branché* sur un rendu. Le registre est consulté à l'exécution, donc
 * un module qui déclare une action sans que rien n'affiche le menu compilerait,
 * passerait `objects.test.ts` — et ne serait atteignable nulle part. C'est
 * exactement la panne MongoDB, et seul un clic réel l'exclut.
 *
 * Passe par le panneau **gauche** d'un transfert, qui est la machine locale :
 * il s'ouvre sans réseau, donc le scénario ne dépend d'aucun `sshd` et tient en
 * CI. L'hôte créé ne sert qu'à ouvrir l'onglet ; sa connexion peut échouer sans
 * rien changer à ce qui est vérifié.
 */
async function runObjectBusScenario(browser) {
  const HOST_LABEL = `e2e-bus-${Date.now()}`;

  await browser.execute(() => {
    const btn = Array.from(document.querySelectorAll("aside nav button"))
      .find((b) => b.getAttribute("data-sidebar-button") === "hosts");
    if (btn instanceof HTMLElement) btn.click();
  });
  await clickButtonByText(browser, "Ajouter…");
  await clickButtonByText(browser, "Nouvel hôte");
  await setFieldByLabel(browser, "Nom", HOST_LABEL);
  await setFieldByLabel(browser, "Adresse", "127.0.0.1");
  await setFieldByLabel(browser, "Utilisateur", "e2e");
  await clickButtonByText(browser, "Enregistrer");

  const hostId = await browser.execute(async (label) => {
    try {
      const ws = await window.__TAURI_INTERNALS__.invoke("get_workspace");
      return ws.hosts.find((h) => h.label === label)?.id ?? null;
    } catch {
      return null;
    }
  }, HOST_LABEL);
  if (!hostId) throw new Error("l hôte de test n a pas été enregistré");

  const terminalsBefore = await browser.execute(() => document.querySelectorAll(".xterm-rows").length);

  try {
    // Le transfert d'un hôte **SSH** s'ouvre depuis le panneau SFTP, pas depuis
    // le menu de l'hôte : l'entrée « Transférer des fichiers » de ce menu
    // n'existe que pour un hôte RDP (`HostsPanel.tsx`, `kind === "rdp"`).
    await browser.execute(() => {
      const btn = Array.from(document.querySelectorAll("aside nav button"))
        .find((b) => (b.getAttribute("title") || "").split(" — ")[0] === "SFTP");
      if (btn instanceof HTMLElement) btn.click();
    });
    const hasSftpPanel = await browser.execute(() => {
      const btn = Array.from(document.querySelectorAll("aside nav button"))
        .find((b) => (b.getAttribute("title") || "").split(" — ")[0] === "SFTP");
      if (!(btn instanceof HTMLElement)) return false;
      btn.click();
      return true;
    });
    // Seul « Hôtes » est toujours visible : tout autre bouton de la bande peut
    // être masqué dans les préférences de la machine qui exécute la suite. On
    // le dit plutôt que d'échouer sur une configuration légitime.
    if (!hasSftpPanel) {
      console.log("Bus d objets : ignoré (panneau SFTP masqué dans les préférences de cette machine).");
      return;
    }

    // Le panneau est chargé en `lazy(...)` — juste après le clic il affiche
    // « Chargement… », et une interrogation immédiate du DOM ne voit aucun
    // hôte. Constaté : c'est ce qui faisait échouer ce scénario.
    const hostButton = 'button[title^="Transférer — e2e@127.0.0.1"]';
    await browser.waitUntil(async () => await browser.execute((sel) =>
      document.querySelector(`aside ${sel}`) !== null, hostButton,
    ), { timeout: 15_000, timeoutMsg: "l hôte de test n apparaît pas dans le panneau SFTP" });
    await browser.execute((sel) => {
      const btn = document.querySelector(`aside ${sel}`);
      if (btn instanceof HTMLElement) btn.click();
    }, hostButton);

    // Le panneau **gauche** est la machine locale : il liste sans réseau, donc
    // ce scénario ne dépend d'aucun `sshd`. C'est lui qu'on attend, pas le
    // distant, qui n'a rien en face sur le runner.
    await browser.waitUntil(async () => await browser.execute(() =>
      Array.from(document.querySelectorAll("button")).some((b) => b.textContent?.trim() === "Terminal ici")
    ), { timeout: 15_000, timeoutMsg: "le bouton « Terminal ici » n apparaît dans aucun panneau de transfert" });

    // Premier chemin du bus : le clic droit d'une entrée, seul endroit où le
    // menu agrège plusieurs actions. L'évènement est synthétisé parce que
    // React écoute `onContextMenu` — un vrai clic droit passerait par le menu
    // de la webview.
    const items = await browser.waitUntil(async () => {
      const found = await browser.execute(() => {
        const row = document.querySelector("[data-pane-row]");
        if (row) row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 200, clientY: 200 }));
        const menu = document.querySelector("[data-context-menu]");
        return menu ? Array.from(menu.querySelectorAll("button"), (b) => b.textContent?.trim() ?? "") : null;
      });
      return found && found.length > 0 ? found : false;
    }, { timeout: 10_000, timeoutMsg: "le menu contextuel d une entrée ne s est pas ouvert" });

    // Le module terminal accepte un chemin local ; celui du transfert non, et
    // c'est délibéré (le panneau gauche *est* déjà cette machine). Vérifier
    // l'absence autant que la présence : une action morte dans un menu est
    // pire que pas d'action.
    if (!items.some((label) => label.startsWith("Ouvrir un terminal dans"))) {
      throw new Error(`le menu n offre pas l action du module terminal : ${JSON.stringify(items)}`);
    }
    if (items.includes("Ouvrir un transfert sur ce dossier")) {
      throw new Error("le menu offre une action de transfert sur un chemin local, qui ne peut rien ouvrir");
    }
    // Refermer le menu avant de viser la barre d'outils : il se ferme au
    // `mousedown` fenêtre, exactement comme sous un vrai clic ailleurs.
    await browser.execute(() => window.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));

    // Second chemin : le bouton de la barre d'outils, qui promeut la même
    // action du bus en un clic — c'est lui qui doit réellement ouvrir l'onglet.
    await clickButtonByText(browser, "Terminal ici");

    // La preuve de bout en bout : le module terminal a réellement ouvert son
    // onglet, à la demande d'un menu rendu par un autre module.
    await browser.waitUntil(async () => await browser.execute((before) =>
      document.querySelectorAll(".xterm-rows").length > before, terminalsBefore,
    ), { timeout: 15_000, timeoutMsg: "l action du bus n a ouvert aucun terminal" });

    console.log("Bus d objets : OK (menu rendu par le transfert, onglet ouvert par le terminal).");
  } finally {
    const cleanup = await browser.execute(async (id) => {
      try {
        await window.__TAURI_INTERNALS__.invoke("delete_host", { hostId: id });
        return { ok: true };
      } catch (e) {
        return { __error: String(e) };
      }
    }, hostId);
    if (!cleanup || cleanup.__error !== undefined) {
      throw new Error(`nettoyage impossible, workspace pollué : ${JSON.stringify(cleanup)}`);
    }
  }
}


/**
 * L'élévation d'un panneau de transfert : ce qui l'offre, et ce qui la refuse.
 *
 * Ce que ça prouve et que rien d'autre ne peut : `set_pane_elevated` est
 * réellement branché (un nom de commande absent de `generate_handler!` rejette
 * avec « not found », pas avec notre message), et le garde-fou « seulement un
 * panneau SSH » tient jusque dans le vrai binaire. Un panneau local n'a aucun
 * `sudo` à offrir — sous Windows il n'en existe même pas — et proposer la
 * bascule là serait un bouton qui ne peut rien faire.
 *
 * Ce que ça ne prouve pas : l'élévation réussie. Elle demande un `sudo`
 * utilisable sur un hôte joignable, ce qu'un runner n'a pas ; c'est
 * `core/tests/sudo_pane_integration.rs` qui la couvre, contre un vrai `sshd`.
 * Le scénario est donc écrit sur le modèle de l'import cloud : il accepte une
 * réponse valide **ou** un échec typé, et passe dans les deux cas.
 */
async function runPaneElevationScenario(browser) {
  const outcome = await browser.execute(async () => {
    const invoke = window.__TAURI_INTERNALS__?.invoke;
    if (typeof invoke !== "function") return { __error: "invoke absent" };
    let pane;
    try {
      pane = await invoke("open_pane", { source: { kind: "local" } });
    } catch (e) {
      return { __error: `open_pane a échoué : ${String(e)}` };
    }
    // Un panneau local ouvert *et* affiché ne doit porter aucune bascule.
    const toggles = document.querySelectorAll('[data-pane-elevate="left"]').length;
    let refusal = null;
    try {
      await invoke("set_pane_elevated", {
        paneId: pane.paneId,
        elevated: true,
        cwd: pane.cwd,
        hostLabel: "e2e",
      });
    } catch (e) {
      refusal = String(e);
    } finally {
      await invoke("close_pane", { paneId: pane.paneId }).catch(() => {});
    }
    return { refusal, toggles };
  });

  if (!outcome || outcome.__error !== undefined) {
    throw new Error(`scénario d élévation impossible à jouer : ${JSON.stringify(outcome)}`);
  }
  if (outcome.toggles !== 0) {
    throw new Error(
      `le panneau local (gauche) affiche ${outcome.toggles} bascule(s) « root » alors qu'il ne peut pas s élever`,
    );
  }
  if (outcome.refusal === null) {
    throw new Error("élever un panneau local a été accepté — le garde-fou « seulement un panneau SSH » ne tient pas");
  }
  // Le message doit être le nôtre. « command not found » voudrait dire que la
  // commande n est pas enregistrée, et le test passerait pour de mauvaises
  // raisons — c est précisément le trou que ce scénario existe pour fermer.
  if (!outcome.refusal.includes("SSH")) {
    throw new Error(`refus inattendu de set_pane_elevated : ${outcome.refusal}`);
  }

  console.log("Élévation d un panneau : OK (refusée sur un panneau local, commande bien enregistrée).");
}


/**
 * Un onglet de transfert retient où en sont ses panneaux.
 *
 * Le bug d'origine : rouvrir l'app et reprendre la session remettait bien
 * l'hôte à droite, mais **toujours « local » à gauche**, dans le dossier
 * personnel — quel que soit l'hôte qu'on y avait mis et l'endroit où on était.
 * Rien n'était retenu des panneaux, seulement l'hôte de l'onglet.
 *
 * Ce que ça prouve et que les tests unitaires ne peuvent pas : la chaîne
 * complète `TransferTab` → `rememberPanes` → `saveTabs` → `localStorage` est
 * branchée dans le vrai binaire. `tabPersistence.test.ts` prouve le
 * round-trip une fois les panneaux *dans* l'onglet ; c'est le « dans » qui
 * manquait, et qu'aucun type ne garantit. On navigue dans le panneau
 * **local** (aucun réseau) et on relit ce qui a été écrit.
 */
async function runTransferPanesPersistScenario(browser) {
  const HOST_LABEL = `e2e-panes-${Date.now()}`;

  // Rien n'est écrit quand la restauration des onglets est désactivée — et
  // elle peut l'être sur la machine qui exécute la suite (un scénario
  // précédent la bascule, et le profil E2E garde ses préférences d'un
  // passage à l'autre). Un scénario qui se saute pour ça ne prouverait rien :
  // on l'active le temps du test, par l'interface comme le ferait
  // l'utilisateur, et on la remet ensuite comme elle était.
  const PARENT = "Restaurer les onglets au démarrage";
  const readPrefs = () => browser.execute(() => {
    try {
      return JSON.parse(localStorage.getItem("gui-termius-prefs") || "{}");
    } catch {
      return {};
    }
  });
  const setRestorePref = async (value) => {
    await browser.execute(() => {
      const btn = Array.from(document.querySelectorAll("aside nav button"))
        .find((b) => (b.getAttribute("title") || "").split(" — ")[0].split("\n")[0] === "Paramètres");
      if (btn instanceof HTMLElement) btn.click();
    });
    // Le panneau est chargé en `lazy(...)` : ce scénario est le premier à
    // l'ouvrir, et cliquer « Général » avant qu'il ait monté ne cliquait rien.
    // On attend le bouton lui-même — le conteneur n'est pas vide pendant le
    // « Chargement… », ce qui rendrait une attente sur son texte trop courte.
    await browser.waitUntil(async () => await browser.execute(() => {
      const tab = Array.from(document.querySelectorAll("nav button"))
        .find((b) => (b.getAttribute("title") || "") === "Général");
      if (!(tab instanceof HTMLElement)) return false;
      tab.click();
      return true;
    }), { timeout: 15_000, timeoutMsg: "la catégorie « Général » des paramètres n est jamais apparue" });
    await browser.waitUntil(async () => await browser.execute((text) =>
      Array.from(document.querySelectorAll("label")).some((l) => l.querySelector("span")?.textContent?.trim() === text),
    PARENT), { timeout: 10_000, timeoutMsg: "la section « Session » des paramètres ne s est pas affichée" });
    const outcome = await browser.execute((text, next) => {
      const row = Array.from(document.querySelectorAll("label"))
        .find((l) => l.querySelector("span")?.textContent?.trim() === text);
      const box = row?.querySelector('input[type="checkbox"]');
      if (!(box instanceof HTMLInputElement)) return { found: false };
      if (box.checked !== next) box.click();
      return { found: true };
    }, PARENT, value);
    if (!outcome.found) throw new Error(`la case « ${PARENT} » est introuvable`);
    await browser.waitUntil(async () => (await readPrefs()).restoreTabsOnLaunch !== false === value, {
      timeout: 5_000, timeoutMsg: "la préférence de restauration n a pas été persistée",
    });
  };
  const restoreWasOn = (await readPrefs()).restoreTabsOnLaunch !== false;
  if (!restoreWasOn) await setRestorePref(true);

  await browser.execute(() => {
    const btn = Array.from(document.querySelectorAll("aside nav button"))
      .find((b) => b.getAttribute("data-sidebar-button") === "hosts");
    if (btn instanceof HTMLElement) btn.click();
  });
  await clickButtonByText(browser, "Ajouter…");
  await clickButtonByText(browser, "Nouvel hôte");
  await setFieldByLabel(browser, "Nom", HOST_LABEL);
  await setFieldByLabel(browser, "Adresse", "127.0.0.1");
  await setFieldByLabel(browser, "Utilisateur", "e2e");
  await clickButtonByText(browser, "Enregistrer");

  const hostId = await browser.execute(async (label) => {
    try {
      const ws = await window.__TAURI_INTERNALS__.invoke("get_workspace");
      return ws.hosts.find((h) => h.label === label)?.id ?? null;
    } catch {
      return null;
    }
  }, HOST_LABEL);
  if (!hostId) throw new Error("l hôte de test n a pas été enregistré");

  try {
    const hasSftpPanel = await browser.execute(() => {
      const btn = Array.from(document.querySelectorAll("aside nav button"))
        .find((b) => (b.getAttribute("title") || "").split(" — ")[0] === "SFTP");
      if (!(btn instanceof HTMLElement)) return false;
      btn.click();
      return true;
    });
    if (!hasSftpPanel) {
      console.log("Panneaux persistés : ignoré (panneau SFTP masqué dans les préférences de cette machine).");
      return;
    }
    const hostButton = 'button[title^="Transférer — e2e@127.0.0.1"]';
    await browser.waitUntil(async () => await browser.execute((sel) =>
      document.querySelector(`aside ${sel}`) !== null, hostButton,
    ), { timeout: 15_000, timeoutMsg: "l hôte de test n apparaît pas dans le panneau SFTP" });
    await browser.execute((sel) => {
      const btn = document.querySelector(`aside ${sel}`);
      if (btn instanceof HTMLElement) btn.click();
    }, hostButton);

    // Le panneau local ouvert : c'est son fil d'Ariane qu'on va faire bouger.
    await browser.waitUntil(async () => await browser.execute(() =>
      document.querySelector('button[title="Dossier parent"]') !== null
    ), { timeout: 15_000, timeoutMsg: "le panneau local ne s est jamais ouvert (pas de bouton « Dossier parent »)" });

    const readPersistedPanes = () => browser.execute((label) => {
      try {
        const tabs = JSON.parse(localStorage.getItem("gui-termius-tabs") || "[]");
        const tab = tabs.find((t) => t.kind === "transfer" && t.label?.includes(label));
        return tab ? { found: true, panes: tab.panes ?? null } : { found: false };
      } catch {
        return { found: false };
      }
    }, HOST_LABEL);

    // D'abord l'état d'ouverture : le panneau gauche est rapporté dès qu'il
    // liste, avec la source locale et un dossier non vide.
    const opened = await browser.waitUntil(async () => {
      const seen = await readPersistedPanes();
      return seen.found && seen.panes?.left?.source?.kind === "local" && seen.panes.left.cwd ? seen : false;
    }, { timeout: 10_000, timeoutMsg: "l onglet persisté ne porte pas son panneau gauche après l ouverture" });
    const before = opened.panes.left.cwd;

    // Puis une navigation : remonter d'un niveau doit changer le dossier
    // retenu — c'est ce qui permet de rouvrir *là* et pas dans le dossier
    // personnel.
    await browser.execute(() => {
      const btn = document.querySelector('button[title="Dossier parent"]');
      if (btn instanceof HTMLElement) btn.click();
    });
    await browser.waitUntil(async () => {
      const seen = await readPersistedPanes();
      return seen.found && seen.panes?.left?.cwd && seen.panes.left.cwd !== before;
    }, { timeout: 10_000, timeoutMsg: `le dossier retenu du panneau gauche n a pas suivi la navigation (toujours ${before})` });

    // Le côté droit ne doit pas être inventé : sans `sshd` en face il n a
    // jamais listé, donc il n a rien à retenir. L y écrire quand même
    // effacerait, au lancement suivant, un dossier valable par un vide.
    const after = await readPersistedPanes();
    if (after.panes?.right !== undefined && after.panes?.right !== null) {
      throw new Error(`un panneau distant jamais ouvert a été retenu : ${JSON.stringify(after.panes.right)}`);
    }

    console.log("Panneaux persistés : OK (panneau local rapporté à l ouverture, dossier suivi à la navigation, distant non inventé).");
  } finally {
    if (!restoreWasOn) await setRestorePref(false).catch(() => {});
    const cleanup = await browser.execute(async (id) => {
      try {
        await window.__TAURI_INTERNALS__.invoke("delete_host", { hostId: id });
        return { ok: true };
      } catch (e) {
        return { __error: String(e) };
      }
    }, hostId);
    if (!cleanup || cleanup.__error !== undefined) {
      throw new Error(`nettoyage impossible, workspace pollué : ${JSON.stringify(cleanup)}`);
    }
  }
}

/**
 * Le bus d'objets au clavier : une adresse surlignée dans un terminal, envoyée
 * au diagnostic réseau par `Ctrl+Shift+K`.
 *
 * Trois choses que rien d'autre ne prouve, et qui tombent séparément :
 *
 * 1. **Le raccourci traverse xterm.** `palette.open` (Ctrl+K) ne remonte
 *    volontairement pas — c'est `kill-line` — donc l'action du bus est une
 *    action à part, et `bubblesThroughTerminal` est ce qui la rend atteignable
 *    là où on s'en sert. Un test unitaire lit la déclaration ; seul un vrai
 *    terminal focalisé prouve que la touche arrive.
 * 2. **La sélection est lue au déclenchement**, pas au rendu de la palette,
 *    qui prend le focus en s'ouvrant.
 * 3. **L'onglet visé est réellement amorcé** sur l'adresse et son port.
 *
 * Tout se joue dans un terminal **local** : aucun réseau, donc aucun `sshd`
 * requis et le scénario tient en CI.
 */
async function runObjectBusSelectionScenario(browser) {
  const before = await browser.execute(() => document.querySelectorAll(".xterm-rows").length);
  await browser.keys(["Control", "t"]);
  await browser.waitUntil(
    async () => (await browser.execute((n) => document.querySelectorAll(".xterm-rows").length > n, before)),
    { timeout: 10_000, timeoutMsg: "aucun terminal local pour la sélection" },
  );

  // **Le terminal visible**, pas `browser.$(".xterm")`. À ce stade de la suite
  // une dizaine d'onglets sont ouverts, et ils restent *montés* quand ils sont
  // masqués : le premier `.xterm` du DOM est donc un terminal caché, sur lequel
  // WebDriver refuse de cliquer (« element not interactable » — constaté).
  // Le focus est posé sur la zone de saisie cachée de xterm, ce que fait aussi
  // un vrai clic, et c'est elle qui reçoit les frappes.
  const focused = await browser.execute(() => {
    const visible = Array.from(document.querySelectorAll(".xterm"))
      .filter((el) => el.getBoundingClientRect().width > 0);
    const area = visible[visible.length - 1]?.querySelector(".xterm-helper-textarea");
    if (!(area instanceof HTMLElement)) return false;
    area.focus();
    return document.activeElement === area;
  });
  if (!focused) throw new Error("impossible de donner le focus au terminal visible");

  // Faire écrire l'adresse au shell, seule sur sa ligne — c'est cette ligne
  // qu'on surlignera, et `echo` la produit sans rien autour.
  const ADDRESS = "10.0.3.12:5432";
  for (const ch of `echo ${ADDRESS}`) await browser.keys(ch);
  await browser.keys("Enter");

  // Un **vrai** glisser de souris sur la ligne, plutôt qu'un appel à l'API de
  // sélection de xterm : la sélection est précisément ce que le raccourci va
  // lire, et l'obtenir autrement que par le geste de l'utilisateur laisserait
  // passer une régression sur le geste lui-même. On repère la ligne par son
  // texte, donc rien ne dépend de la police ni du nombre de lignes au-dessus.
  const row = await browser.waitUntil(async () => {
    const box = await browser.execute((wanted) => {
      const visible = Array.from(document.querySelectorAll(".xterm"))
        .filter((el) => el.getBoundingClientRect().width > 0);
      const screen = visible[visible.length - 1];
      const found = Array.from(screen?.querySelectorAll(".xterm-rows > div") ?? [])
        .find((r) => (r.textContent || "").trim() === wanted);
      if (!found) return null;
      const r = found.getBoundingClientRect();
      if (r.width < 4) return null;
      return { left: Math.round(r.left) + 1, right: Math.round(r.right) - 1, y: Math.round(r.top + r.height / 2) };
    }, ADDRESS);
    return box ?? false;
  }, { timeout: 10_000, timeoutMsg: `la ligne « ${ADDRESS} » n a jamais été rendue par le terminal` });

  await browser.performActions([{
    type: "pointer",
    id: "souris",
    parameters: { pointerType: "mouse" },
    actions: [
      { type: "pointerMove", duration: 0, x: row.left, y: row.y },
      { type: "pointerDown", button: 0 },
      { type: "pointerMove", duration: 60, x: row.right, y: row.y },
      { type: "pointerUp", button: 0 },
    ],
  }]);

  // **La combinaison en vigueur, pas celle du catalogue.** Les raccourcis
  // vivent dans le `localStorage` de la webview : une fois la carte enregistrée,
  // changer une valeur de `DEFAULT_PREFERENCES` n'a aucun effet rétroactif —
  // c'est le piège que `CLAUDE.md` documente pour les préférences, et il vaut
  // ici aussi. Un scénario qui presserait la combinaison écrite dans le code
  // échouerait sur tout profil déjà utilisé, en accusant xterm à tort.
  const combo = await browser.execute(() => {
    try {
      const raw = JSON.parse(localStorage.getItem("gui-termius-prefs") ?? "{}");
      return raw.keyboardShortcuts?.["objects.sendSelection"] ?? null;
    } catch {
      return null;
    }
  });
  const keys = comboToKeys(combo ?? "Ctrl+Shift+Alt+K");

  // Enregistre ce que la fenêtre reçoit vraiment : si le raccourci n'arrive
  // pas, la question est de savoir si la touche est mal formée ou si elle est
  // avalée avant le listener global.
  await browser.execute(() => {
    window.__e2eKeys = [];
    window.addEventListener("keydown", (e) => {
      window.__e2eKeys.push({ key: e.key, code: e.code, ctrl: e.ctrlKey, shift: e.shiftKey, alt: e.altKey });
    }, true);
  });
  await browser.keys(keys);

  const entries = await browser.waitUntil(async () => {
    const found = await browser.execute(() => {
      const dialog = Array.from(document.querySelectorAll('[role="dialog"]'))
        .find((d) => (d.textContent || "").includes("Envoyer «"));
      return dialog ? Array.from(dialog.querySelectorAll("button"), (b) => b.textContent?.trim() ?? "") : null;
    });
    return found && found.length > 0 ? found : false;
  }, { timeout: 10_000, timeoutMsg: `${combo ?? "Ctrl+Shift+Alt+K"} n a pas ouvert la palette d objet depuis le terminal — le raccourci ne traverse pas xterm ?` })
    .catch(async (e) => {
      const seen = await browser.execute(() => window.__e2eKeys ?? []);
      const stored = await browser.execute(() => {
        try {
          const raw = JSON.parse(localStorage.getItem("gui-termius-prefs") ?? "{}");
          return raw.keyboardShortcuts ?? null;
        } catch (err) {
          return { __error: String(err) };
        }
      });
      console.log("Touches reçues par la fenêtre :", JSON.stringify(seen));
      console.log("Raccourcis persistés :", JSON.stringify(stored && stored["objects.sendSelection"] !== undefined
        ? { "objects.sendSelection": stored["objects.sendSelection"], "palette.open": stored["palette.open"] }
        : stored));
      throw e;
    });

  const probe = entries.find((label) => label.startsWith("Diagnostiquer"));
  if (!probe) {
    throw new Error(`la palette d objet n offre pas l action du diagnostic : ${JSON.stringify(entries)}`);
  }

  await clickButtonByText(browser, probe);
  await browser.waitUntil(async () => await browser.execute(() =>
    Array.from(document.querySelectorAll("input")).some((i) => i.value === "10.0.3.12")
  ), { timeout: 10_000, timeoutMsg: "l onglet de diagnostic ne s est pas ouvert sur l adresse envoyée" });

  console.log(`Bus d objets au clavier : OK (${combo} traverse xterm, « ${probe} », destination amorcée).`);
}

/**
 * Le bus d'objets sur une **sélection de machines** : les cibles cochées dans
 * la flotte, reprises telles quelles par le diagnostic réseau.
 *
 * Le trajet d'un incident réel : « ma commande a échoué sur ces douze-là » →
 * « est-ce qu'elles répondent seulement ? ». Sans ça, il fallait recocher les
 * douze dans un second panneau, de mémoire.
 *
 * Ce que ce scénario prouve et que `objects.test.ts` ne peut pas : l'amorce
 * traverse réellement `TabMeta` jusqu'au magasin de sélection de l'autre
 * onglet. Les deux magasins sont des contextes React montés **au-dessus**
 * d'`App.tsx`, qui ne peut donc pas les écrire — c'est le détour que la
 * tranche a dû prendre, et le seul endroit où il se vérifie de bout en bout.
 */
async function runObjectBusTargetsScenario(browser) {
  await browser.execute(() => {
    const btn = Array.from(document.querySelectorAll("aside nav button"))
      .find((b) => (b.getAttribute("title") || "").startsWith("Opérations de flotte"));
    if (btn instanceof HTMLElement) btn.click();
  });
  await browser.waitUntil(
    async () => await browser.execute(() => !!document.querySelector('[data-sidebar-panel="fleet"]')),
    { timeout: 15_000, timeoutMsg: "le panneau de cibles de la flotte ne s est pas ouvert" },
  );

  // Cocher tout ce qui est cochable : le scénario ne suppose rien du workspace
  // de la machine qui l'exécute — il peut ne contenir que la cible locale.
  const checked = await browser.execute(() => {
    const panel = document.querySelector('[data-sidebar-panel="fleet"]');
    const boxes = Array.from(panel?.querySelectorAll('input[type="checkbox"]') ?? []);
    for (const box of boxes) if (box instanceof HTMLInputElement && !box.checked) box.click();
    return boxes.length;
  });
  if (checked === 0) throw new Error("aucune cible cochable dans le panneau de la flotte");

  const sent = await browser.waitUntil(async () => {
    const found = await browser.execute(() => {
      const btn = Array.from(document.querySelectorAll("button"))
        .find((b) => b.textContent?.trim() === "Envoyer vers…" && b.offsetParent !== null);
      if (!(btn instanceof HTMLElement)) return false;
      btn.click();
      return true;
    });
    return found;
  }, { timeout: 10_000, timeoutMsg: "le bouton « Envoyer vers… » de la flotte n apparaît pas une fois des cibles cochées" });
  if (!sent) throw new Error("bouton « Envoyer vers… » introuvable");

  const items = await browser.waitUntil(async () => {
    const found = await browser.execute(() => {
      const menu = document.querySelector("[data-context-menu]");
      return menu ? Array.from(menu.querySelectorAll("button"), (b) => b.textContent?.trim() ?? "") : null;
    });
    return found && found.length > 0 ? found : false;
  }, { timeout: 5_000, timeoutMsg: "le menu du bus ne s est pas ouvert depuis la flotte" });

  // La flotte accepte les trois formes de cible, donc elle se propose
  // toujours ; le diagnostic n'apparaît que s'il reste un hôte SSH parmi les
  // cases cochées. Un workspace sans hôte SSH est un cas légitime — le dire
  // plutôt que d'échouer, comme le fait le scénario d'import cloud.
  const check = items.find((label) => label.startsWith("Vérifier que"));
  if (!check) {
    console.log(`Bus d objets sur une sélection : ignoré (aucun hôte SSH parmi les cibles) — menu : ${JSON.stringify(items)}`);
    await browser.execute(() => window.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
    await clearFleetSelection(browser);
    return;
  }

  await clickButtonByText(browser, check);

  // L'amorce est arrivée jusqu'au magasin de l'autre onglet : son récapitulatif
  // annonce des machines choisies, et non « Aucune machine choisie ».
  await browser.waitUntil(async () => await browser.execute(() =>
    Array.from(document.querySelectorAll("button"))
      .some((b) => b.offsetParent !== null && /machine(s)? · modifier$/.test((b.textContent || "").trim()))
  ), { timeout: 15_000, timeoutMsg: "le diagnostic réseau n a pas repris la sélection envoyée par la flotte" });

  await clearFleetSelection(browser);
  console.log(`Bus d objets sur une sélection : OK (« ${check} », sélection reprise par le diagnostic).`);
}

/** Décoche tout dans le panneau de cibles de la flotte.
 *
 * **Obligatoire, pas de la politesse.** La sélection de flotte est un magasin
 * *partagé*, monté au-dessus d'`App.tsx` et lu par les runbooks : la laisser
 * sur dix hôtes SSH injoignables fait échouer le scénario runbook, qui compte
 * s'exécuter sur la seule cible locale. Constaté — « l exécution n a pas été
 * enregistrée : [] ». Un scénario qui coche des cases doit les rendre. */
async function clearFleetSelection(browser) {
  await browser.execute(() => {
    const btn = Array.from(document.querySelectorAll("aside nav button"))
      .find((b) => (b.getAttribute("title") || "").startsWith("Opérations de flotte"));
    if (btn instanceof HTMLElement) btn.click();
  });
  await browser.waitUntil(
    async () => await browser.execute(() => !!document.querySelector('[data-sidebar-panel="fleet"]')),
    { timeout: 10_000, timeoutMsg: "impossible de revenir au panneau de la flotte pour rendre les cases" },
  );
  await browser.execute(() => {
    const panel = document.querySelector('[data-sidebar-panel="fleet"]');
    for (const box of panel?.querySelectorAll('input[type="checkbox"]') ?? []) {
      if (box instanceof HTMLInputElement && box.checked) box.click();
    }
  });
  await browser.waitUntil(async () => await browser.execute(() => {
    const panel = document.querySelector('[data-sidebar-panel="fleet"]');
    return Array.from(panel?.querySelectorAll('input[type="checkbox"]') ?? [])
      .every((b) => b instanceof HTMLInputElement && !b.checked);
  }), { timeout: 10_000, timeoutMsg: "des cibles de flotte sont restées cochées derrière ce scénario" });
}

async function runHostAttachmentsScenario(browser) {
  const HOST_LABEL = `e2e-relais-${Date.now()}`;
  const DB_LABEL = `e2e-liee-${Date.now()}`;

  await browser.execute(() => {
    const btn = Array.from(document.querySelectorAll("aside nav button"))
      .find((b) => b.getAttribute("data-sidebar-button") === "hosts");
    if (btn instanceof HTMLElement) btn.click();
  });
  await clickButtonByText(browser, "Ajouter…");
  await clickButtonByText(browser, "Nouvel hôte");
  await setFieldByLabel(browser, "Nom", HOST_LABEL);
  await setFieldByLabel(browser, "Adresse", "127.0.0.1");
  await setFieldByLabel(browser, "Utilisateur", "e2e");
  await clickButtonByText(browser, "Enregistrer");

  const ids = await browser.execute(async (hostLabel, dbLabel) => {
    try {
      const ws = await window.__TAURI_INTERNALS__.invoke("get_workspace");
      const hostId = ws.hosts.find((h) => h.label === hostLabel)?.id ?? null;
      if (!hostId) return { __error: "hôte non enregistré" };
      // La connexion est créée par `invoke` : ce que ce scénario vérifie est la
      // *lecture* du lien, pas le formulaire SQL — déjà couvert ailleurs.
      const after = await window.__TAURI_INTERNALS__.invoke("save_sql_connection", {
        input: {
          id: null, label: dbLabel, engine: "postgres", address: "127.0.0.1", port: 1,
          username: "e2e", database: "", tunnel: { kind: "sshHost", hostId },
          groupId: null, tags: [], secret: null, tls: false, tlsCaFile: null, tlsInsecure: false,
        },
      });
      return { hostId, dbId: after.sqlConnections.find((c) => c.label === dbLabel)?.id ?? null };
    } catch (e) {
      return { __error: String(e) };
    }
  }, HOST_LABEL, DB_LABEL);
  if (!ids || ids.__error !== undefined || !ids.dbId) {
    throw new Error(`préparation impossible : ${JSON.stringify(ids)}`);
  }

  try {
    // La connexion a été écrite par `invoke`, donc React garde encore le
    // workspace d'avant — changer de panneau n'y change rien, c'est le même
    // objet en mémoire. Repasser par le formulaire d'hôte force un vrai
    // `save_host`, dont la réponse rafraîchit le workspace côté React.
    const reopened = await browser.execute((label) => {
      const card = Array.from(document.querySelectorAll("aside div"))
        .find((d) => Array.from(d.querySelectorAll("span")).some((s) => s.textContent?.trim() === label));
      const menu = Array.from(card?.querySelectorAll("button") ?? [])
        .find((b) => b.getAttribute("title") === "Options");
      if (!menu) return false;
      menu.click();
      return true;
    }, HOST_LABEL);
    if (!reopened) throw new Error("le bouton de menu de l hôte de test est introuvable");
    await clickButtonByText(browser, "Modifier");
    await clickButtonByText(browser, "Enregistrer");

    const opened = await browser.execute((label) => {
      const card = Array.from(document.querySelectorAll("aside div"))
        .find((d) => Array.from(d.querySelectorAll("span")).some((s) => s.textContent?.trim() === label));
      const menu = Array.from(card?.querySelectorAll("button") ?? [])
        .find((b) => b.getAttribute("title") === "Options");
      if (!menu) return false;
      menu.click();
      return true;
    }, HOST_LABEL);
    if (!opened) throw new Error("le bouton de menu de l hôte de test est introuvable");

    await browser.waitUntil(async () => await browser.execute((dbLabel) =>
      Array.from(document.querySelectorAll("aside button")).some((b) => b.textContent?.includes(dbLabel)),
      DB_LABEL,
    ), { timeout: 10_000, timeoutMsg: "la base tunnelée n apparaît pas sous l hôte qu elle traverse" });

    // Sens inverse : depuis le panneau des bases, l'hôte traversé doit être un
    // vrai lien et pas seulement le texte « via bastion » qu'il était déjà.
    await browser.execute(() => {
      const btn = Array.from(document.querySelectorAll("aside nav button"))
        .find((b) => (b.getAttribute("title") || "").split(" — ")[0] === "Bases de données");
      if (btn instanceof HTMLElement) btn.click();
    });
    await browser.waitUntil(async () => await browser.execute((hostLabel, dbLabel) => {
      const card = Array.from(document.querySelectorAll("aside div"))
        .find((d) => Array.from(d.querySelectorAll("span")).some((s) => s.textContent?.trim() === dbLabel));
      if (!card) return false;
      return Array.from(card.querySelectorAll("button"))
        .some((b) => (b.getAttribute("title") || "").includes(hostLabel));
    }, HOST_LABEL, DB_LABEL), {
      timeout: 10_000,
      timeoutMsg: "l hôte traversé n est pas un lien cliquable depuis la connexion",
    });

    console.log("Liens entre verticales : OK (base listée sous son hôte, et hôte atteignable depuis la base).");
  } finally {
    const cleanup = await browser.execute(async (hostId, dbId) => {
      try {
        await window.__TAURI_INTERNALS__.invoke("delete_sql_connection", { connectionId: dbId });
        await window.__TAURI_INTERNALS__.invoke("delete_host", { hostId });
        return { ok: true };
      } catch (e) {
        return { __error: String(e) };
      }
    }, ids.hostId, ids.dbId);
    if (!cleanup || cleanup.__error !== undefined) {
      throw new Error(`nettoyage impossible, workspace pollué : ${JSON.stringify(cleanup)}`);
    }
  }
}

/**
 * L'onglet d'une base de données, monté dans la vraie fenêtre.
 *
 * C'est la famille d'onglets où MongoDB était resté inatteignable : backend
 * complet, commandes enregistrées, tests verts, mais aucun chemin depuis
 * l'interface. Rien ne montait un `SqlConnectionTab` dans une vraie fenêtre —
 * ce scénario referme ça pour de bon.
 *
 * Comme pour le terminal SSH : la connexion vise 127.0.0.1:1, elle échoue
 * immédiatement, et ce qu'on vérifie est que l'onglet monte.
 */
async function runSqlTabScenario(browser) {
  const LABEL = `e2e-sql-${Date.now()}`;
  const HEADING = "Nouvelle connexion";

  await browser.execute(() => {
    const btn = Array.from(document.querySelectorAll("aside nav button"))
      .find((b) => b.getAttribute("data-sidebar-button") === "database");
    if (btn instanceof HTMLElement) btn.click();
  });
  await clickButtonContaining(browser, "Nouvelle connexion");

  await browser.waitUntil(async () => await browser.execute((h) =>
    Array.from(document.querySelectorAll("h2")).some((el) => el.textContent?.trim() === h), HEADING,
  ), { timeout: 10_000, timeoutMsg: "le formulaire de connexion SQL ne s est pas ouvert" });

  await setFieldByPlaceholder(browser, HEADING, "Nom", LABEL);
  await setFieldByPlaceholder(browser, HEADING, "Adresse", "127.0.0.1");
  await setFieldByPlaceholder(browser, HEADING, "Port", "1");
  await openFormSection(browser, "auth");
  await setFieldByPlaceholder(browser, HEADING, "Utilisateur", "e2e");
  await clickButtonByText(browser, "Ajouter");

  const lookup = () => browser.execute(async (label) => {
    try {
      const ws = await window.__TAURI_INTERNALS__.invoke("get_workspace");
      return { id: ws.sqlConnections.find((c) => c.label === label)?.id ?? null };
    } catch (e) {
      return { __error: String(e) };
    }
  }, LABEL);

  try {
    await browser.waitUntil(async () => !!(await lookup()).id,
      { timeout: 10_000, timeoutMsg: "la connexion SQL de test n a pas été enregistrée" });
  } catch (e) {
    const formError = await browser.execute(() =>
      Array.from(document.querySelectorAll("p")).map((p) => p.textContent?.trim()).filter((t) => t && t.length < 200).slice(0, 12),
    );
    console.log("Textes du formulaire au moment de l échec :", JSON.stringify(formError));
    throw e;
  }
  const created = await lookup();

  try {
    const tabsBefore = await browser.execute(() => document.querySelectorAll("[data-tab-id]").length);
    // La ligne porte le libellé ; l'action est le bouton « Se connecter »
    // qui l'occupe, pas le bouton « Modifier » à côté.
    const clicked = await browser.execute((label) => {
      const connect = Array.from(document.querySelectorAll('aside button[title^="Se connecter"]'))
        .find((b) => Array.from(b.querySelectorAll("span")).some((s) => s.textContent?.trim() === label));
      if (!connect) return false;
      connect.click();
      return true;
    }, LABEL);
    if (!clicked) throw new Error("le bouton « Connexion » de la carte de test est introuvable");

    await browser.waitUntil(
      async () => (await browser.execute(() => document.querySelectorAll("[data-tab-id]").length)) > tabsBefore,
      { timeout: 10_000, timeoutMsg: "cliquer sur « Connexion » n a pas ouvert d onglet" },
    );

    // L'arborescence bases/tables est le squelette de `SqlConnectionTab` : elle
    // s'affiche avant même qu'une connexion réussisse, donc sa présence prouve
    // le montage sans dépendre d'un serveur.
    await browser.waitUntil(async () => await browser.execute(() => {
      const panes = Array.from(document.querySelectorAll("div.absolute.inset-0"));
      const active = panes.find((p) => !p.classList.contains("hidden"));
      return !!active && (active.textContent || "").length > 0;
    }), { timeout: 20_000, timeoutMsg: "l onglet de base de données est resté vide — le module n a rien rendu" });

    console.log("Base de données : OK (connexion créée, onglet ouvert depuis le panneau, composant monté).");
  } finally {
    const cleanup = await browser.execute(async (id) => {
      try {
        await window.__TAURI_INTERNALS__.invoke("delete_sql_connection", { connectionId: id });
        return { ok: true };
      } catch (e) {
        return { __error: String(e) };
      }
    }, created.id);
    if (!cleanup || cleanup.__error !== undefined) {
      throw new Error(`la connexion de test n a pas pu être supprimée, workspace pollué : ${JSON.stringify(cleanup)}`);
    }
  }
}

/**
 * L'onglet terminal SSH, monté dans la vraie fenêtre.
 *
 * Ajouté avec la migration de `terminal`/`transfer`/`rdp` vers `src/modules/` :
 * ces trois-là étaient le morceau risqué du chantier (poignées de terminal,
 * split pane, broadcast) et **aucun scénario ne les montait**, faute d'hôte à
 * viser. Les tests unitaires prouvent qu'un rendu est enregistré, pas que
 * xterm s'attache pour de bon.
 *
 * L'hôte est créé pour l'occasion sur `127.0.0.1:1` — la connexion est donc
 * refusée immédiatement, sans attente réseau, ce qui suffit : ce qu'on vérifie
 * est que `TerminalTab` a monté, pas qu'une session s'ouvre. Il est supprimé
 * dans tous les cas, y compris en cas d'échec, pour ne pas laisser de déchet
 * dans le vrai workspace.
 */
async function runSshTerminalTabScenario(browser) {
  const LABEL = `e2e-registre-${Date.now()}`;

  // Créé **par le formulaire**, pas par un `invoke` direct : c'est le chemin
  // qui met aussi à jour le workspace côté React. Un hôte écrit derrière le dos
  // de l'app n'apparaîtrait tout simplement pas dans le panneau (constaté).
  await browser.execute(() => {
    const btn = Array.from(document.querySelectorAll("aside nav button"))
      .find((b) => b.getAttribute("data-sidebar-button") === "hosts");
    if (btn instanceof HTMLElement) btn.click();
  });
  await clickButtonByText(browser, "Ajouter…");
  await clickButtonByText(browser, "Nouvel hôte");
  await setFieldByLabel(browser, "Nom", LABEL);
  await setFieldByLabel(browser, "Adresse", "127.0.0.1");
  await setFieldByLabel(browser, "Utilisateur", "e2e");
  await clickButtonByText(browser, "Enregistrer");

  const lookup = () => browser.execute(async (label) => {
    try {
      const ws = await window.__TAURI_INTERNALS__.invoke("get_workspace");
      return { id: ws.hosts.find((h) => h.label === label)?.id ?? null };
    } catch (e) {
      return { __error: String(e) };
    }
  }, LABEL);

  try {
    await browser.waitUntil(async () => !!(await lookup()).id,
      { timeout: 10_000, timeoutMsg: "l hôte de test n a pas été enregistré" });
  } catch (e) {
    // Le formulaire refuse en affichant son propre message — le lire vaut
    // mieux que de deviner quel champ manque.
    const formError = await browser.execute(() =>
      Array.from(document.querySelectorAll("p")).map((p) => p.textContent?.trim()).filter((t) => t && t.length < 200).slice(0, 12),
    );
    console.log("Textes du formulaire au moment de l échec :", JSON.stringify(formError));
    throw e;
  }
  const created = await lookup();

  try {
    const tabsBefore = await browser.execute(() => document.querySelectorAll("[data-tab-id]").length);

    // Un simple clic sur la ligne ouvre la connexion — c'est le chemin qui
    // traverse `openTab` puis le registre.
    await browser.execute((label) => {
      const row = Array.from(document.querySelectorAll("aside button"))
        .find((el) => el.textContent?.trim().startsWith(label));
      if (row instanceof HTMLElement) row.click();
    }, LABEL);

    await browser.waitUntil(
      async () => (await browser.execute(() => document.querySelectorAll("[data-tab-id]").length)) > tabsBefore,
      { timeout: 10_000, timeoutMsg: "cliquer sur l hôte n a pas ouvert d onglet" },
    );

    // Le terminal du nouvel onglet actif. `.xterm-screen` n'existe que si
    // xterm s'est réellement attaché à un conteneur monté — c'est ce qu'un
    // rendu de module qui ne serait jamais appelé ne produirait pas.
    await browser.waitUntil(async () => await browser.execute(() => {
      const panes = Array.from(document.querySelectorAll("div.absolute.inset-0"));
      return panes.some((p) => !p.classList.contains("hidden") && p.querySelector(".xterm-screen"));
    }), { timeout: 20_000, timeoutMsg: "l onglet terminal SSH n a pas monté xterm" });

    console.log("Terminal SSH : OK (hôte créé, onglet ouvert depuis le panneau Hôtes, xterm attaché).");
  } finally {
    const cleanup = await browser.execute(async (id) => {
      try {
        await window.__TAURI_INTERNALS__.invoke("delete_host", { hostId: id });
        return { ok: true };
      } catch (e) {
        return { __error: String(e) };
      }
    }, created.id);
    if (!cleanup || cleanup.__error !== undefined) {
      throw new Error(`l hôte de test n a pas pu être supprimé, workspace pollué : ${JSON.stringify(cleanup)}`);
    }
  }
}

/**
 * La zone qui défile d'un panneau de barre latérale a-t-elle une hauteur
 * *bornée*, ou grandit-elle avec son contenu ?
 *
 * La distinction est invisible à la compilation et invisible aussi à un
 * « le panneau rend du contenu » : un conteneur en `flex-1` sous un parent en
 * bloc n'a aucune hauteur à partager, donc il prend celle de son contenu,
 * déborde, et se fait rogner par l'`overflow-hidden` du parent — sans jamais
 * afficher de barre de défilement. C'est exactement ce qui est arrivé aux
 * panneaux de cibles, et le nombre d'hôtes enregistrés décide si ça se voit :
 * un test qui se contenterait de mesurer serait vide sur un petit espace de
 * travail.
 *
 * D'où la sonde : un enfant très haut est injecté, on mesure, on le retire.
 * Bornée, la zone défile et reste dans les limites du panneau ; non bornée,
 * elle s'étire sous lui.
 */
async function assertSidebarPanelScrolls(browser, kind) {
  const verdict = await browser.execute((k) => {
    const panel = document.querySelector(`[data-sidebar-panel="${k}"]`);
    if (!panel) return `panneau ${k} absent`;
    const scroll = panel.querySelector(".sidebar-scroll");
    if (!scroll) return `le panneau ${k} n a pas de zone .sidebar-scroll`;
    const probe = document.createElement("div");
    probe.style.height = "5000px";
    scroll.appendChild(probe);
    const scrolls = scroll.scrollHeight > scroll.clientHeight + 1;
    const inside = Math.round(scroll.getBoundingClientRect().bottom)
      <= Math.round(panel.getBoundingClientRect().bottom) + 1;
    probe.remove();
    if (!scrolls) return `la zone du panneau ${k} grandit avec son contenu au lieu de défiler`;
    if (!inside) return `la zone du panneau ${k} déborde sous le panneau`;
    return "ok";
  }, kind);
  if (verdict !== "ok") throw new Error(verdict);
}

/**
 * Un runbook, de bout en bout : créé depuis la barre latérale, rempli dans son
 * onglet, lancé pour de vrai sur le terminal local, et son résultat lu à
 * l'écran.
 *
 * C'est le seul contrôle qui parcourt le chemin complet — formulaire → onglet →
 * donnée réelle. `registry.test.ts` prouve qu'un rendu est enregistré pour le
 * `kind` « runbook », `tauriCommands.test.ts` que les cinq commandes existent
 * des deux côtés, et les 32 tests de `core::runbook` que la politique d'échec
 * est juste : aucun des trois ne verrait un onglet qui ne monte pas, un bouton
 * « Lancer » qui n'appelle rien, ou un évènement dont la casse ne correspond
 * pas (le piège serde qui s'est produit six fois ici).
 *
 * **Il écrit dans le vrai `workspace.json` du profil**, contrairement à la
 * plupart des scénarios : une procédure ne peut pas être lancée sans être
 * enregistrée, c'est le backend qui la relit. D'où la suppression en `finally`,
 * par `invoke` pour qu'elle ait lieu même si une assertion tombe au milieu.
 *
 * La cible est le terminal local, donc rien ne sort de la machine et le tour
 * complet passe quand même par `invoke` → pilote de runbook → exécuteur de
 * flotte → shell réel.
 */
async function runRunbookScenario(browser) {
  const NAME = "E2E runbook (supprimable)";
  let runbookId = null;
  try {
    const opened = await browser.execute(() => {
      const buttons = Array.from(document.querySelectorAll("aside nav button"));
      const btn = buttons.find((b) => (b.getAttribute("title") || "").startsWith("Runbooks"));
      if (!(btn instanceof HTMLElement)) {
        return `bouton Runbooks absent de la barre. Titres présents : ${buttons.map((b) => (b.getAttribute("title") || "").split(" —")[0]).join(" | ")}`;
      }
      btn.click();
      return "ok";
    });
    if (opened !== "ok") throw new Error(opened);
    // Attendre le bouton, pas seulement le conteneur : `data-sidebar-panel`
    // existe pendant que le `Suspense` du module charge encore son chunk, donc
    // s'y arrêter chercherait le formulaire dans un panneau vide.
    await browser.waitUntil(async () => await browser.execute(() => {
      const panel = document.querySelector('[data-sidebar-panel="runbook"]');
      return !!panel && Array.from(panel.querySelectorAll("button"))
        .some((b) => (b.getAttribute("title") || "") === "Nouvelle procédure");
    }), { timeout: 15_000, timeoutMsg: "le panneau Runbooks ne s est pas rendu" });

    // Création depuis le panneau — le formulaire, pas un `invoke` direct.
    const created = await browser.execute((name) => {
      const panel = document.querySelector('[data-sidebar-panel="runbook"]');
      const add = Array.from(panel.querySelectorAll("button"))
        .find((b) => (b.getAttribute("title") || "") === "Nouvelle procédure");
      if (!(add instanceof HTMLElement)) return "bouton « Nouvelle procédure » introuvable";
      add.click();
      const input = panel.querySelector('input[placeholder="Nom de la procédure"]');
      if (!(input instanceof HTMLInputElement)) return "champ de nom introuvable";
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
      setter.call(input, name);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      const submit = Array.from(panel.querySelectorAll("button")).find((b) => b.textContent?.trim() === "Créer");
      if (!(submit instanceof HTMLElement)) return "bouton « Créer » introuvable";
      submit.click();
      return "ok";
    }, NAME);
    if (created !== "ok") throw new Error(created);

    // La création doit ouvrir l'onglet elle-même : une procédure vide dans une
    // liste, sans nulle part où la remplir, serait un cul-de-sac.
    //
    // Sur *cet* onglet-ci, et pas sur celui d'à côté : voir `waitForActiveTab`.
    await waitForActiveTab(browser, NAME);
    await browser.waitUntil(async () => await browser.execute(() =>
      Array.from(document.querySelectorAll("button"))
        .some((b) => b.offsetParent !== null && (b.textContent || "").includes("Ajouter une étape"))
    ), { timeout: 15_000, timeoutMsg: "l onglet du runbook ne s est pas ouvert après la création" });

    runbookId = await browser.execute(async (name) => {
      const ws = await window.__TAURI_INTERNALS__.invoke("get_workspace");
      return ws.runbooks.find((r) => r.name === name)?.id ?? null;
    }, NAME);
    if (!runbookId) throw new Error("le runbook créé n apparaît pas dans le workspace");

    // Une étape : titre + commande. `echo` existe sous PowerShell comme sous
    // sh, donc le même scénario tourne sur les deux plateformes.
    const filled = await browser.execute(() => {
      // Le bouton de l'onglet **visible** : les onglets inactifs restent
      // montés, donc le premier du document peut appartenir à un runbook
      // laissé ouvert par un scénario précédent.
      const add = Array.from(document.querySelectorAll("button"))
        .find((b) => b.offsetParent !== null && (b.textContent || "").includes("Ajouter une étape"));
      add.click();
      return true;
    });
    if (!filled) throw new Error("impossible d ajouter une étape");

    const typed = await browser.execute(() => {
      const setValue = (el, value) => {
        const proto = el instanceof HTMLTextAreaElement ? window.HTMLTextAreaElement : window.HTMLInputElement;
        Object.getOwnPropertyDescriptor(proto.prototype, "value").set.call(el, value);
        el.dispatchEvent(new Event("input", { bubbles: true }));
      };
      const title = document.querySelector('input[placeholder="Ce que fait cette étape"]');
      const command = document.querySelector('textarea[placeholder="systemctl restart nginx"]');
      if (!title || !command) return "champs de l étape introuvables";
      setValue(title, "Dire bonjour");
      setValue(command, "echo bonjour-runbook");
      return "ok";
    });
    if (typed !== "ok") throw new Error(typed);

    // Les cibles vivent dans le panneau de flotte — c'est la décision de
    // conception que ce scénario vérifie aussi : le runbook n'a pas sa propre
    // arborescence, il partage celle des opérations de flotte.
    await browser.execute(() => {
      const btn = Array.from(document.querySelectorAll("aside nav button"))
        .find((b) => (b.getAttribute("title") || "").startsWith("Opérations de flotte"));
      if (btn instanceof HTMLElement) btn.click();
    });
    await browser.waitUntil(async () => await browser.execute(() =>
      !!document.querySelector('[data-sidebar-panel="fleet"]')
    ), { timeout: 10_000, timeoutMsg: "le panneau de cibles ne s est pas affiché" });

    const ticked = await browser.execute(() => {
      // La case d'une cible se nomme par son `aria-label` : la ligne n'est
      // plus un `<label>`, son libellé est un bouton à part.
      const panel = document.querySelector('[data-sidebar-panel="fleet"]');
      const box = panel?.querySelector('input[type="checkbox"][aria-label="Sélectionner Terminal local"]');
      if (!(box instanceof HTMLInputElement)) return "la cible « Terminal local » est introuvable";
      if (!box.checked) box.click();
      return "ok";
    });
    if (ticked !== "ok") throw new Error(ticked);

    // Retour sur l'onglet de la procédure. Contrairement à la flotte et au
    // diagnostic, activer un onglet de runbook ne change **pas** le panneau :
    // ses cibles sont celles qu'on vient de cocher, les lui faire quitter
    // ferait perdre de vue ce sur quoi on est sur le point de lancer.
    const backToTab = await browser.execute((label) => {
      const tab = Array.from(document.querySelectorAll("[data-tab-id]"))
        .find((el) => (el.textContent || "").includes(label));
      if (!(tab instanceof HTMLElement)) return "onglet du runbook introuvable dans la barre d onglets";
      tab.click();
      return "ok";
    }, NAME);
    if (backToTab !== "ok") throw new Error(backToTab);
    if (!await browser.execute(() => !!document.querySelector('[data-sidebar-panel="fleet"]'))) {
      throw new Error("activer l onglet du runbook a fait quitter le panneau de cibles");
    }

    const launched = await browser.execute(() => {
      const btn = Array.from(document.querySelectorAll("button")).find((b) => (b.textContent || "").trim() === "Lancer");
      if (!(btn instanceof HTMLElement)) return "bouton « Lancer » introuvable";
      btn.click();
      return "ok";
    });
    if (launched !== "ok") throw new Error(launched);

    // Le résultat réel : une ligne « Terminal local » avec son code de sortie.
    // C'est ce qui prouve la chaîne entière, y compris la casse des champs des
    // évènements — un `stepIndex` qui arriverait en `step_index` laisserait la
    // ligne introuvable sans qu'aucun outil ne bronche.
    await browser.waitUntil(async () => await browser.execute(() =>
      Array.from(document.querySelectorAll("button")).some(
        (b) => (b.textContent || "").includes("Terminal local") && /code 0/.test(b.textContent || ""),
      )
    ), { timeout: 60_000, timeoutMsg: "aucun résultat d étape : le runbook n atteint pas l exécuteur" });

    // Et la sortie réelle de la commande, dépliée.
    const output = await browser.execute(() => {
      const row = Array.from(document.querySelectorAll("button"))
        .find((b) => (b.textContent || "").includes("Terminal local") && /code 0/.test(b.textContent || ""));
      row.click();
      const pre = Array.from(document.querySelectorAll("pre")).map((p) => p.textContent || "");
      return pre.join("\n");
    });
    if (!output.includes("bonjour-runbook")) {
      throw new Error(`la sortie de l étape ne contient pas ce que la commande a écrit : ${output.slice(0, 200)}`);
    }

    // Le rapport est persisté : c'est ce qui distingue une exécution d'un
    // affichage éphémère.
    const history = await browser.execute(async (id) => {
      const runs = await window.__TAURI_INTERNALS__.invoke("get_runbook_history");
      return runs.filter((r) => r.runbookId === id).map((r) => ({ status: r.status, steps: r.steps.length }));
    }, runbookId);
    if (!history.some((r) => r.status === "completed" && r.steps === 1)) {
      throw new Error(`l exécution n a pas été enregistrée : ${JSON.stringify(history)}`);
    }

    console.log("Runbooks : OK (créé depuis la barre, étape remplie, lancé sur le terminal local, sortie réelle et rapport persisté).");
  } finally {
    // Toujours, même sur échec : ce scénario est le seul à écrire dans le vrai
    // workspace de la machine de dev.
    if (runbookId) {
      await browser.execute(async (id) => {
        try { await window.__TAURI_INTERNALS__.invoke("delete_runbook", { runbookId: id }); } catch { /* rien à nettoyer */ }
      }, runbookId).catch(() => {});
    }
  }
}

/**
 * La pause d'approbation : la boîte s'affiche, approuver laisse passer,
 * refuser arrête la procédure — et l'étape d'après ne part pas.
 *
 * **C'est l'assertion qui compte, et elle ne se prouve qu'ici.** Les tests de
 * `core::runbook` déroulent le pilote avec des résultats fabriqués, donc ils
 * vérifient la décision mais jamais l'aller-retour : l'évènement émis, la
 * modale rendue, `answer_runbook_approval` qui retrouve l'attente parquée sur
 * son canal, et la casse des champs sur le fil (un `stepIndex` arrivé en
 * `step_index` laisserait la boîte sans rien à afficher — le piège serde qui
 * s'est produit six fois dans ce dépôt).
 *
 * La procédure est créée par `invoke` plutôt qu'à la main : l'éditeur d'étapes
 * est déjà couvert par le scénario précédent, et le sujet ici est le round
 * trip. Trois étapes réglées sur « toujours demander » / « toujours demander »
 * / « jamais », toutes en `echo` sur le terminal local — rien ne sort de la
 * machine, et la troisième existe uniquement pour prouver qu'elle **ne part
 * pas**.
 */
async function runRunbookApprovalScenario(browser) {
  const NAME = "E2E approbation (supprimable)";
  let runbookId = null;
  try {
    // Créée par l'interface, pas par `invoke` : l'app tient son espace de
    // travail en mémoire et le rafraîchit après *ses* appels — un runbook
    // écrit dans le dos de React existerait sur disque sans apparaître nulle
    // part. Le sujet du scénario est l'aller-retour d'approbation, mais le
    // chemin d'entrée doit rester celui de l'utilisateur.
    await browser.execute(() => {
      const btn = Array.from(document.querySelectorAll("aside nav button"))
        .find((b) => (b.getAttribute("title") || "").startsWith("Runbooks"));
      if (btn instanceof HTMLElement) btn.click();
    });
    await browser.waitUntil(async () => await browser.execute(() => {
      const panel = document.querySelector('[data-sidebar-panel="runbook"]');
      return !!panel && Array.from(panel.querySelectorAll("button"))
        .some((b) => (b.getAttribute("title") || "") === "Nouvelle procédure");
    }), { timeout: 15_000, timeoutMsg: "le panneau Runbooks ne s est pas rendu" });

    const created = await browser.execute((name) => {
      const panel = document.querySelector('[data-sidebar-panel="runbook"]');
      const add = Array.from(panel.querySelectorAll("button"))
        .find((b) => (b.getAttribute("title") || "") === "Nouvelle procédure");
      add.click();
      const input = panel.querySelector('input[placeholder="Nom de la procédure"]');
      if (!(input instanceof HTMLInputElement)) return "champ de nom introuvable";
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set.call(input, name);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      Array.from(panel.querySelectorAll("button")).find((b) => b.textContent?.trim() === "Créer").click();
      return "ok";
    }, NAME);
    if (created !== "ok") throw new Error(created);

    await waitForActiveTab(browser, NAME);
    await browser.waitUntil(async () => await browser.execute(() =>
      Array.from(document.querySelectorAll("button"))
        .some((b) => b.offsetParent !== null && (b.textContent || "").includes("Ajouter une étape"))
    ), { timeout: 15_000, timeoutMsg: "l onglet de la procédure d approbation ne s est pas ouvert" });

    runbookId = await browser.execute(async (name) => {
      const ws = await window.__TAURI_INTERNALS__.invoke("get_workspace");
      return ws.runbooks.find((r) => r.name === name)?.id ?? null;
    }, NAME);
    if (!runbookId) throw new Error("la procédure d approbation n apparaît pas dans le workspace");

    // Trois étapes : approuvée, refusée, et une troisième réglée sur « jamais
    // demander » qui existe uniquement pour prouver qu'elle ne part pas.
    const built = await browser.execute(() => {
      const setValue = (el, value, event) => {
        const proto = el instanceof HTMLTextAreaElement ? window.HTMLTextAreaElement
          : el instanceof HTMLSelectElement ? window.HTMLSelectElement
          : window.HTMLInputElement;
        Object.getOwnPropertyDescriptor(proto.prototype, "value").set.call(el, value);
        el.dispatchEvent(new Event(event, { bubbles: true }));
      };
      const wanted = [
        ["approuvée", "echo etape-un", "always"],
        ["refusée", "echo etape-deux", "always"],
        ["jamais atteinte", "echo etape-trois", "never"],
      ];
      for (let i = 0; i < wanted.length; i++) {
        const add = Array.from(document.querySelectorAll("button"))
          .find((b) => b.offsetParent !== null && (b.textContent || "").includes("Ajouter une étape"));
        if (!(add instanceof HTMLElement)) return "bouton « Ajouter une étape » introuvable";
        add.click();
      }
      for (let i = 0; i < wanted.length; i++) {
        const card = document.querySelector(`[data-runbook-step="${i}"]`);
        if (!card) return `carte de l étape ${i + 1} introuvable`;
        const [title, command, approval] = wanted[i];
        setValue(card.querySelector('input[placeholder="Ce que fait cette étape"]'), title, "input");
        setValue(card.querySelector('textarea[placeholder="systemctl restart nginx"]'), command, "input");
        const selects = card.querySelectorAll("select");
        if (selects.length < 2) return `l étape ${i + 1} n a pas son choix d approbation`;
        setValue(selects[1], approval, "change");
      }
      return "ok";
    });
    if (built !== "ok") throw new Error(built);

    // Cocher le terminal local dans le panneau de cibles.
    await browser.execute(() => {
      const btn = Array.from(document.querySelectorAll("aside nav button"))
        .find((b) => (b.getAttribute("title") || "").startsWith("Opérations de flotte"));
      if (btn instanceof HTMLElement) btn.click();
    });
    await browser.waitUntil(async () => await browser.execute(() => {
      const panel = document.querySelector('[data-sidebar-panel="fleet"]');
      const box = panel?.querySelector('input[type="checkbox"][aria-label="Sélectionner Terminal local"]');
      if (!(box instanceof HTMLInputElement)) return false;
      if (!box.checked) box.click();
      return true;
    }), { timeout: 10_000, timeoutMsg: "impossible de cocher le terminal local" });

    await browser.execute((label) => {
      const tab = Array.from(document.querySelectorAll("[data-tab-id]"))
        .find((el) => (el.textContent || "").includes(label));
      if (tab instanceof HTMLElement) tab.click();
    }, NAME);

    const launched = await browser.execute(() => {
      const btn = Array.from(document.querySelectorAll("button")).find((b) => (b.textContent || "").trim() === "Lancer");
      if (!(btn instanceof HTMLElement)) return "bouton « Lancer » introuvable";
      btn.click();
      return "ok";
    });
    if (launched !== "ok") throw new Error(launched);

    // ── Première étape : la boîte s'affiche, et on approuve ────────────────
    await browser.waitUntil(async () => await browser.execute(() =>
      Array.from(document.querySelectorAll('[role="dialog"]'))
        .some((d) => (d.textContent || "").includes("Approbation demandée"))
    ), { timeout: 30_000, timeoutMsg: "la demande d approbation ne s est jamais affichée" });

    // La boîte doit dire de quelle étape il s'agit et ce qui partira : une
    // demande qui ne montre pas la commande n'est pas une décision, c'est un
    // clic.
    const shown = await browser.execute(() => {
      const dialog = Array.from(document.querySelectorAll('[role="dialog"]'))
        .find((d) => (d.textContent || "").includes("Approbation demandée"));
      return dialog ? dialog.textContent || "" : "";
    });
    if (!shown.includes("approuvée") || !shown.includes("etape-un") || !shown.includes("Terminal local")) {
      throw new Error(`la boîte n affiche pas l étape, sa commande et sa cible : ${shown.slice(0, 300)}`);
    }

    const approved = await browser.execute(() => {
      const btn = Array.from(document.querySelectorAll("button"))
        .find((b) => (b.textContent || "").trim() === "Approuver et continuer");
      if (!(btn instanceof HTMLElement)) return "bouton d approbation introuvable";
      btn.click();
      return "ok";
    });
    if (approved !== "ok") throw new Error(approved);

    // ── Deuxième étape : on refuse ─────────────────────────────────────────
    await browser.waitUntil(async () => await browser.execute(() =>
      Array.from(document.querySelectorAll('[role="dialog"]'))
        .some((d) => (d.textContent || "").includes("refusée"))
    ), { timeout: 30_000, timeoutMsg: "la deuxième demande d approbation ne s est pas affichée — l approbation n a pas laissé passer" });

    const refused = await browser.execute(() => {
      const btn = Array.from(document.querySelectorAll("button"))
        .find((b) => (b.textContent || "").trim() === "Refuser et arrêter");
      if (!(btn instanceof HTMLElement)) return "bouton de refus introuvable";
      btn.click();
      return "ok";
    });
    if (refused !== "ok") throw new Error(refused);

    // ── Le verdict, lu dans le rapport persisté ────────────────────────────
    // Deux étapes enregistrées et pas trois : la troisième n'a jamais démarré.
    // C'est *la* garantie de la pause — avoir demandé puis continuer quand même
    // serait pire que de ne pas demander.
    const report = await browser.waitUntil(async () => {
      const runs = await browser.execute(async (id) => {
        const all = await window.__TAURI_INTERNALS__.invoke("get_runbook_history");
        return all.filter((r) => r.runbookId === id);
      }, runbookId);
      return runs.length > 0 ? runs[0] : false;
    }, { timeout: 30_000, timeoutMsg: "aucun rapport enregistré pour la procédure d approbation" });

    if (report.status !== "stopped") {
      throw new Error(`un refus doit arrêter la procédure, statut reçu : ${report.status}`);
    }
    if (report.steps.length !== 2) {
      throw new Error(
        `la troisième étape n aurait jamais dû partir — étapes enregistrées : ${report.steps.map((s) => s.title).join(", ")}`,
      );
    }
    if (report.steps[0].outcomes.length !== 1) {
      throw new Error("l étape approuvée aurait dû s exécuter sur le terminal local");
    }
    if (report.steps[1].outcomes.length !== 0) {
      throw new Error("l étape refusée n aurait rien dû exécuter");
    }
    if (!(report.steps[1].stopReason || "").includes("refus")) {
      throw new Error(`le rapport doit dire pourquoi : ${JSON.stringify(report.steps[1].stopReason)}`);
    }

    console.log("Runbooks : OK (approbation demandée avec sa commande, approuver laisse passer, refuser arrête — l étape suivante n a jamais démarré).");
  } finally {
    if (runbookId) {
      await browser.execute(async (id) => {
        try { await window.__TAURI_INTERNALS__.invoke("delete_runbook", { runbookId: id }); } catch { /* rien à nettoyer */ }
      }, runbookId).catch(() => {});
    }
  }
}

/**
 * Un runbook est un fichier : exporté, supprimé de l'app, réimporté à
 * l'identique — et un rapport écrit en markdown.
 *
 * L'aller-retour complet est le seul contrôle qui vaille ici. Un export seul
 * prouverait qu'on sait écrire du JSON ; c'est la relecture qui dit si le
 * format tient, si la validation laisse passer ce qu'elle a elle-même écrit, et
 * si un réimport met à jour au lieu d'empiler une copie — les trois choses qui
 * feraient d'un runbook versionné une fausse promesse.
 *
 * Les **sélecteurs de fichiers natifs ne sont pas pilotés** : ce sont des
 * fenêtres de l'OS, pas du DOM. Les chemins sont donc passés directement aux
 * commandes, ce qui laisse hors couverture les deux `save()`/`open()` du
 * frontend — dit ici plutôt que sous-entendu.
 */
async function runRunbookFileScenario(browser) {
  const NAME = "E2E fichier (supprimable)";
  const filePath = path.join(outDir, "e2e-runbook.runbook.json");
  const reportPath = path.join(outDir, "e2e-runbook-rapport.md");
  let runbookId = null;
  try {
    await mkdir(outDir, { recursive: true });

    runbookId = await browser.execute(async (name) => {
      const runbook = {
        id: crypto.randomUUID(),
        name,
        description: "Vérifie l aller-retour fichier",
        steps: [{
          id: crypto.randomUUID(),
          title: "Dire bonjour",
          notes: "une note qui doit survivre au fichier",
          action: { kind: "command", command: "echo depuis-le-fichier" },
          scope: { tags: ["web"], groups: ["Paris"] },
          onFailure: "dropFailed",
          approval: "never",
        }],
      };
      await window.__TAURI_INTERNALS__.invoke("save_runbook", { runbook });
      return runbook.id;
    }, NAME);

    await browser.execute(async (id, target) => {
      await window.__TAURI_INTERNALS__.invoke("export_runbook", { runbookId: id, path: target });
    }, runbookId, filePath);

    // Le fichier doit être relisible **hors de l'app** : c'est tout l'intérêt.
    const onDisk = JSON.parse(await readFile(filePath, "utf8"));
    if (onDisk.exportVersion !== 1 || onDisk.runbook?.name !== NAME) {
      throw new Error(`enveloppe de fichier inattendue : ${JSON.stringify(onDisk).slice(0, 200)}`);
    }
    if (onDisk.runbook.steps[0].scope.groups[0] !== "Paris" || onDisk.runbook.steps[0].approval !== "never") {
      throw new Error("la portée et le réglage d approbation n ont pas survécu à l export");
    }
    // La garantie qui rend un runbook partageable : la **portée** d'une étape
    // ne nomme jamais de machine, elle se dit par tag et par dossier. Une portée
    // par `hostId` ne voudrait rien dire ailleurs.
    //
    // L'assertion vise la portée et non le fichier entier depuis qu'une étape
    // playbook désigne son relais par identifiant : c'est une exception
    // assumée et documentée (`RunbookAction::Playbook`), qui rend ce type
    // d'étape machine-spécifique — mais elle ne doit pas contaminer le
    // ciblage, qui décide *qui* est touché.
    for (const step of onDisk.runbook.steps) {
      if (/hostId/i.test(JSON.stringify(step.scope))) {
        throw new Error(`la portée de « ${step.title} » nomme une machine : ${JSON.stringify(step.scope)}`);
      }
    }

    // Supprimé de l'app, puis relu : c'est la moitié qui compte.
    await browser.execute(async (id) => {
      await window.__TAURI_INTERNALS__.invoke("delete_runbook", { runbookId: id });
    }, runbookId);

    const reimported = await browser.execute(async (source, id) => {
      const ws = await window.__TAURI_INTERNALS__.invoke("import_runbook", { path: source });
      const found = ws.runbooks.filter((r) => r.id === id);
      return { count: found.length, book: found[0] ?? null, total: ws.runbooks.length };
    }, filePath, runbookId);

    if (reimported.count !== 1) throw new Error("le runbook réimporté est introuvable");
    if (reimported.book.steps[0].notes !== "une note qui doit survivre au fichier") {
      throw new Error("les notes de l étape n ont pas survécu à l aller-retour");
    }
    if (reimported.book.steps[0].onFailure !== "dropFailed") {
      throw new Error("la politique d échec n a pas survécu à l aller-retour");
    }

    // Réimporter le même fichier met à jour au lieu d'empiler une copie —
    // c'est ce qui rend un `git pull` suivi d'un import inoffensif.
    const twice = await browser.execute(async (source, id) => {
      const ws = await window.__TAURI_INTERNALS__.invoke("import_runbook", { path: source });
      return ws.runbooks.filter((r) => r.id === id).length;
    }, filePath, runbookId);
    if (twice !== 1) throw new Error(`un réimport a dupliqué la procédure (${twice} exemplaires)`);

    // Un fichier qui n'en est pas un doit être refusé en le disant, pas
    // accepté à moitié.
    const refused = await browser.execute(async (source) => {
      try {
        await window.__TAURI_INTERNALS__.invoke("import_runbook", { path: source });
        return "accepté à tort";
      } catch (e) {
        return String(e);
      }
    }, reportPath.replace(/\.md$/, "-inexistant.md"));
    if (refused === "accepté à tort") throw new Error("un fichier absent doit être refusé");

    // ── Le rapport ────────────────────────────────────────────────────────
    const runId = await browser.execute(async (id) => {
      const runs = await window.__TAURI_INTERNALS__.invoke("get_runbook_history");
      return runs.find((r) => r.runbookId !== id)?.id ?? runs[0]?.id ?? null;
    }, runbookId);
    if (!runId) throw new Error("aucune exécution dans l historique pour écrire un rapport");

    await browser.execute(async (id, target) => {
      await window.__TAURI_INTERNALS__.invoke("export_runbook_report", { runId: id, path: target });
    }, runId, reportPath);

    const report = await readFile(reportPath, "utf8");
    if (!report.startsWith("# ")) throw new Error(`le rapport n est pas du markdown : ${report.slice(0, 120)}`);
    if (!report.includes("(UTC)")) throw new Error("le rapport doit dater son exécution sans ambiguïté");
    if (!/\| Machine \| Résultat \| Durée \|/.test(report)) {
      throw new Error(`le rapport n a pas son tableau de résultats : ${report.slice(0, 300)}`);
    }

    console.log("Runbooks : OK (exporté sans aucun identifiant d hôte, supprimé, réimporté à l identique, réimport non dupliquant, rapport markdown écrit).");
  } finally {
    if (runbookId) {
      await browser.execute(async (id) => {
        try { await window.__TAURI_INTERNALS__.invoke("delete_runbook", { runbookId: id }); } catch { /* rien à nettoyer */ }
      }, runbookId).catch(() => {});
    }
    await rm(filePath, { force: true }).catch(() => {});
    await rm(reportPath, { force: true }).catch(() => {});
  }
}

/**
 * Une étape playbook : l'éditeur propose ses trois champs à sélection, et le
 * moteur refuse de jouer quand le relais n'existe plus.
 *
 * Le scénario est en deux moitiés parce que l'interface et le moteur ne se
 * testent pas au même endroit. Côté interface, on vérifie que la forme
 * « Playbook » existe, qu'elle affiche un sélecteur de relais et deux boutons
 * « Parcourir… », et que **ces boutons restent désactivés tant qu'aucun relais
 * n'est choisi** — il n'y a rien à parcourir avant, et un champ de chemin qu'on
 * pourrait remplir sans machine serait un chemin qu'on ne vérifie qu'au
 * lancement, c'est-à-dire au milieu d'un incident.
 *
 * Ce qui **ne peut pas** être piloté ici, et c'est assumé : le parcours du
 * système de fichiers distant, qui demande une vraie connexion SSH, et a
 * fortiori le jeu d'un playbook, qui demanderait un nœud de contrôle Ansible et
 * des machines à configurer.
 *
 * La seconde moitié passe donc par les commandes, sans l'interface : une étape
 * dont le relais a disparu doit arrêter la procédure en nommant la machine
 * manquante, sans rien exécuter nulle part. C'est la garantie qui compte — un
 * playbook joué depuis une machine choisie au hasard serait le pire résultat
 * possible.
 */
async function runRunbookPlaybookScenario(browser) {
  const NAME = "E2E playbook (supprimable)";
  let runbookId = null;
  try {
    // ── L'éditeur ────────────────────────────────────────────────────────
    await browser.execute(() => {
      const btn = Array.from(document.querySelectorAll("aside nav button"))
        .find((b) => (b.getAttribute("title") || "").startsWith("Runbooks"));
      if (btn instanceof HTMLElement) btn.click();
    });
    await browser.waitUntil(async () => await browser.execute(() => {
      const panel = document.querySelector('[data-sidebar-panel="runbook"]');
      return !!panel && Array.from(panel.querySelectorAll("button"))
        .some((b) => (b.getAttribute("title") || "") === "Nouvelle procédure");
    }), { timeout: 15_000, timeoutMsg: "le panneau Runbooks ne s est pas rendu" });

    await browser.execute((name) => {
      const panel = document.querySelector('[data-sidebar-panel="runbook"]');
      panel.querySelector('button[title="Nouvelle procédure"]').click();
      const input = panel.querySelector('input[placeholder="Nom de la procédure"]');
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set.call(input, name);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      Array.from(panel.querySelectorAll("button")).find((b) => b.textContent?.trim() === "Créer").click();
    }, NAME);

    await waitForActiveTab(browser, NAME);
    await browser.waitUntil(async () => await browser.execute(() =>
      Array.from(document.querySelectorAll("button"))
        .some((b) => b.offsetParent !== null && (b.textContent || "").includes("Ajouter une étape"))
    ), { timeout: 15_000, timeoutMsg: "l onglet de la procédure ne s est pas ouvert" });

    // Le clic et la lecture du DOM dans deux appels séparés : React rend de
    // façon asynchrone, donc la carte n'existe pas encore à la fin de l'appel
    // qui vient de cliquer. Les autres scénarios de ce fichier séparent déjà
    // les deux — ne pas le faire ici a coûté un aller-retour de CI.
    // `visibles()` et non `querySelectorAll` : les onglets inactifs restent
    // montés, et les scénarios runbook précédents en laissent derrière eux dont
    // l'éditeur est toujours rendu — leur suppression par `invoke` n'atteint
    // jamais l'état React. Sans ce filtre, le clic part sur le « Ajouter une
    // étape » d'un autre onglet, et la carte n'apparaît jamais ici.
    await browser.execute(() => {
      const visibles = Array.from(document.querySelectorAll("button")).filter((b) => b.offsetParent !== null);
      visibles.find((b) => (b.textContent || "").includes("Ajouter une étape")).click();
    });
    await browser.waitUntil(async () => await browser.execute(() =>
      Array.from(document.querySelectorAll('[data-runbook-step="0"]')).some((el) => el.offsetParent !== null)
    ), { timeout: 10_000, timeoutMsg: "la carte de la première étape ne s est pas rendue" });

    const forme = await browser.execute(() => {
      const card = Array.from(document.querySelectorAll('[data-runbook-step="0"]'))
        .find((el) => el.offsetParent !== null);
      if (!card) return "carte d étape introuvable";
      const bouton = Array.from(card.querySelectorAll("button")).find((b) => b.textContent?.trim() === "Playbook");
      if (!(bouton instanceof HTMLElement)) return "la forme « Playbook » n est pas proposée";
      bouton.click();
      return "ok";
    });
    if (forme !== "ok") throw new Error(forme);

    await browser.waitUntil(async () => await browser.execute(() => {
      const card = Array.from(document.querySelectorAll('[data-runbook-step="0"]'))
        .find((el) => el.offsetParent !== null);
      return !!card && Array.from(card.querySelectorAll("button")).some((b) => b.textContent?.trim() === "Parcourir…");
    }), { timeout: 10_000, timeoutMsg: "les champs de l étape playbook ne se sont pas affichés" });

    const champs = await browser.execute(() => {
      const card = Array.from(document.querySelectorAll('[data-runbook-step="0"]'))
        .find((el) => el.offsetParent !== null);
      const relais = Array.from(card.querySelectorAll("button"))
        .some((b) => (b.textContent || "").includes("Choisir le relais"));
      const parcourir = Array.from(card.querySelectorAll("button"))
        .filter((b) => b.textContent?.trim() === "Parcourir…");
      if (!relais) return "le sélecteur de relais n est pas affiché";
      if (parcourir.length !== 2) return `attendu deux boutons « Parcourir… », vu ${parcourir.length}`;
      if (!parcourir.every((b) => b.disabled)) {
        return "les boutons « Parcourir… » doivent rester désactivés tant qu aucun relais n est choisi";
      }
      return "ok";
    });
    if (champs !== "ok") throw new Error(champs);

    // ── Le moteur ────────────────────────────────────────────────────────
    // Écrite par la commande plutôt que par l'interface : remplir les chemins
    // demanderait de parcourir une machine distante, ce que ce scénario ne peut
    // pas faire. Ce qui est vérifié ici est le refus, pas la saisie.
    runbookId = await browser.execute(async (name) => {
      const runbook = {
        id: crypto.randomUUID(),
        name: `${name} (moteur)`,
        description: "",
        steps: [{
          id: crypto.randomUUID(),
          title: "Jouer le playbook",
          notes: "",
          action: {
            kind: "playbook",
            relayHostId: crypto.randomUUID(),
            relayHostLabel: "control-disparu",
            playbook: "/opt/infra/site.yml",
            inventory: "",
          },
          scope: { tags: [], groups: [] },
          onFailure: "stop",
          approval: "never",
        }],
      };
      await window.__TAURI_INTERNALS__.invoke("save_runbook", { runbook });
      return runbook.id;
    }, NAME);

    // La casse sur le fil : `relayHostId`, pas `relay_host_id`. Un aller-retour
    // Rust → Rust resterait vert même si le champ partait en snake_case.
    const action = await browser.execute(async (id) => {
      const ws = await window.__TAURI_INTERNALS__.invoke("get_workspace");
      return ws.runbooks.find((r) => r.id === id)?.steps?.[0]?.action ?? null;
    }, runbookId);
    if (!action || action.relayHostLabel !== "control-disparu" || action.playbook !== "/opt/infra/site.yml") {
      throw new Error(`l action playbook n a pas traversé serde correctement : ${JSON.stringify(action)}`);
    }

    const rapport = await browser.execute(async (id) => {
      await window.__TAURI_INTERNALS__.invoke("run_runbook", {
        runId: crypto.randomUUID(),
        runbookId: id,
        targets: [{ kind: "local" }],
      });
      const runs = await window.__TAURI_INTERNALS__.invoke("get_runbook_history");
      return runs.find((r) => r.runbookId === id) ?? null;
    }, runbookId);

    if (!rapport) throw new Error("aucun rapport pour la procédure playbook");
    if (rapport.status !== "stopped") {
      throw new Error(`un relais disparu doit arrêter la procédure, statut : ${rapport.status}`);
    }
    const raison = rapport.steps[0]?.stopReason || "";
    if (!raison.includes("control-disparu")) {
      throw new Error(`l arrêt doit nommer le relais manquant, reçu : ${JSON.stringify(raison)}`);
    }
    if ((rapport.steps[0].outcomes || []).length !== 0) {
      throw new Error("une étape playbook au relais disparu ne doit rien avoir exécuté");
    }

    console.log("Runbooks : OK (éditeur playbook à sélection, parcours verrouillé sans relais, et un relais disparu arrête sans rien exécuter).");
  } finally {
    // Fermer l'onglet, et pas seulement supprimer les procédures : il reste
    // sinon un brouillon modifié, dont l'en-tête affiche un bouton
    // « Enregistrer ». Les onglets inactifs restent montés, donc ce bouton
    // reste dans le document — et le scénario du sélecteur d'hôte, bien plus
    // loin, cliquait dessus au lieu du sien. Un scénario qui laisse l'interface
    // dans un état inattendu fait échouer un autre scénario, à un endroit qui
    // n'a aucun rapport : c'est la panne la plus coûteuse à diagnostiquer.
    await browser.execute((label) => {
      const tab = Array.from(document.querySelectorAll("[data-tab-id]"))
        .find((el) => (el.textContent || "").includes(label));
      const fermer = tab?.querySelector('[aria-label="Fermer l\'onglet"]');
      if (fermer instanceof HTMLElement) fermer.click();
    }, NAME).catch(() => {});

    const ws = await browser.execute(async () => await window.__TAURI_INTERNALS__.invoke("get_workspace")).catch(() => null);
    for (const book of (ws?.runbooks ?? []).filter((r) => r.name.startsWith(NAME))) {
      await browser.execute(async (id) => {
        try { await window.__TAURI_INTERNALS__.invoke("delete_runbook", { runbookId: id }); } catch { /* rien à nettoyer */ }
      }, book.id).catch(() => {});
    }
  }
}

/**
 * Les opérations de flotte : le choix des cibles dans la barre latérale, la
 * composition dans l'onglet.
 *
 * Ce scénario a d'abord prouvé que `FleetTab` montait pour de vrai —
 * `registry.test.ts` prouve qu'un rendu est enregistré pour ce `kind`, pas que
 * le composant qu'il renvoie s'affiche. Il couvre maintenant en plus le
 * partage : l'arborescence est sortie de l'onglet pour devenir un panneau, et
 * les deux lisent le même magasin. Un panneau qui rendrait à vide, ou un
 * récapitulatif qui ne ramènerait plus à lui, passerait toutes les
 * vérifications de compilation.
 */
async function runFleetTabScenario(browser) {
  await browser.execute(() => {
    const btn = Array.from(document.querySelectorAll("aside nav button"))
      .find((b) => (b.getAttribute("title") || "").startsWith("Opérations de flotte"));
    if (btn instanceof HTMLElement) btn.click();
  });

  await browser.waitUntil(async () => await browser.execute(() =>
    Array.from(document.querySelectorAll("textarea")).some(
      (t) => (t.getAttribute("placeholder") || "").includes("Commande à exécuter sur les cibles"),
    )
  ), { timeout: 15_000, timeoutMsg: "l onglet Flotte ne s est pas rendu depuis la barre latérale" });

  // Le filtre de cibles doit être **dans le panneau**, pas seulement quelque
  // part dans le document : c'est tout l'objet du déplacement. La recherche est
  // donc ancrée sur `data-sidebar-panel`, et distingue au passage « le panneau
  // a monté » de « un fallback de Suspense est resté ».
  await browser.waitUntil(async () => await browser.execute(() => {
    const panel = document.querySelector('[data-sidebar-panel="fleet"]');
    return !!panel && Array.from(panel.querySelectorAll("input")).some(
      (i) => (i.getAttribute("placeholder") || "").startsWith("Rechercher un hôte"),
    );
  }), { timeout: 15_000, timeoutMsg: "le panneau Flotte ne porte pas son filtre de cibles" });

  await assertSidebarPanelScrolls(browser, "fleet");

  // Le repli : la barre part sur un autre panneau, et le récapitulatif de
  // l'onglet doit l'y ramener. Sans lui, on composerait une commande de flotte
  // sans aucun moyen de voir ni de changer ce qu'elle vise.
  await browser.execute(() => {
    const btn = Array.from(document.querySelectorAll("aside nav button"))
      .find((b) => (b.getAttribute("title") || "").startsWith("Hôtes"));
    if (btn instanceof HTMLElement) btn.click();
  });
  await browser.waitUntil(
    async () => await browser.execute(() => !!document.querySelector('[data-sidebar-panel="hosts"]')),
    { timeout: 10_000, timeoutMsg: "la barre latérale n est pas passée sur le panneau Hôtes" },
  );

  const recapped = await browser.execute(() => {
    const button = Array.from(document.querySelectorAll("button"))
      .find((b) => /cible(s)? · modifier$|^Aucune cible sélectionnée$/.test((b.textContent || "").trim()));
    if (!(button instanceof HTMLElement)) return "récapitulatif de cibles introuvable dans l onglet";
    button.click();
    return "ok";
  });
  if (recapped !== "ok") throw new Error(recapped);
  await browser.waitUntil(
    async () => await browser.execute(() => !!document.querySelector('[data-sidebar-panel="fleet"]')),
    { timeout: 10_000, timeoutMsg: "le récapitulatif de cibles n a pas ramené la barre sur le panneau Flotte" },
  );

  // Le panneau doit suivre l'onglet *actif*, pas seulement son ouverture. Sans
  // ça, revenir d'un onglet à l'autre laissait lire la composition de l'un
  // au-dessus de l'arborescence de l'autre — et une commande sur le point
  // d'être lancée sur des cibles qui ne sont pas celles affichées. Les deux
  // onglets existent à ce stade : le scénario du diagnostic a déjà ouvert le
  // sien.
  const switchToTab = async (label, panel) => {
    const switched = await browser.execute((l) => {
      const tab = Array.from(document.querySelectorAll("[data-tab-id]"))
        .find((el) => (el.textContent || "").includes(l));
      if (!(tab instanceof HTMLElement)) return false;
      tab.click();
      return true;
    }, label);
    if (!switched) throw new Error(`onglet « ${label} » introuvable dans la barre d onglets`);
    await browser.waitUntil(
      async () => await browser.execute((p) => !!document.querySelector(`[data-sidebar-panel="${p}"]`), panel),
      { timeout: 10_000, timeoutMsg: `passer sur l onglet « ${label} » n a pas amené son panneau de cibles` },
    );
  };

  await switchToTab("Diagnostic réseau", "netdiag");

  // Les critères par état collecté, côté diagnostic réseau : les mêmes que la
  // flotte, avec le bouton de collecte qui les alimente. Contrôlé **pendant**
  // que ce panneau est à l'écran — un seul panneau est monté à la fois, donc le
  // faire après le retour sur la flotte ne trouverait rien et échouerait pour
  // la mauvaise raison. La condition sur les hôtes SSH n'est pas décorative
  // non plus : sans aucun, le bloc n'a rien à dire, et l'affirmer quand même
  // rendrait ce contrôle faux au lieu de simplement muet.
  const criteria = await browser.execute(async () => {
    const ws = await window.__TAURI_INTERNALS__.invoke("get_workspace");
    if (!ws.hosts.some((h) => (h.kind ?? "ssh") === "ssh")) return "sans-hôte-ssh";
    const panel = document.querySelector('[data-sidebar-panel="netdiag"]');
    const hasCollect = Array.from(panel?.querySelectorAll("button") ?? [])
      .some((b) => (b.textContent || "").includes("Collecter l"));
    return hasCollect ? "ok" : "le panneau du diagnostic ne propose pas de collecter l état";
  });
  if (criteria !== "ok" && criteria !== "sans-hôte-ssh") throw new Error(criteria);

  await switchToTab("Opérations de flotte", "fleet");

  console.log(`Flotte : OK (panneau de cibles dans la barre, composition dans l onglet, récapitulatif qui y ramène ; `
    + `le panneau suit l onglet actif, critères d état côté diagnostic : ${criteria}).`);
}

/**
 * Les onze panneaux de la barre latérale, ouverts un par un.
 *
 * Ajouté avec la migration des panneaux vers `src/modules/` : `Sidebar.tsx`
 * n'a plus aucun dispatch, un panneau dont le module manquerait s'afficherait
 * simplement vide. `registry.test.ts` prouve qu'un rendu est enregistré pour
 * chacun ; seul ceci prouve qu'il monte pour de vrai.
 *
 * Un seul scénario en boucle plutôt qu'un par panneau : cinq étaient déjà
 * traversés par d'autres scénarios (hôtes, AWS, tunnels, bases, paramètres),
 * mais `knownHosts`, `sftp`, `snippets` et `keychain` n'étaient montés nulle
 * part — et c'est l'axe entier qui avait changé de mécanisme.
 *
 * La liste est écrite à la main, donc elle ne suit pas d'elle-même l'ajout
 * d'un panneau : `sidebarButtons.test.ts` tient l'inventaire côté types, ce
 * scénario prouve le montage réel. Y ajouter la ligne fait partie de l'ajout
 * d'un panneau.
 */
async function runSidebarPanelsScenario(browser) {
  const panels = [
    ["hosts", "Hôtes"],
    ["sftp", "SFTP"],
    ["snippets", "Snippets"],
    ["tunnels", "Tunnels"],
    ["database", "Bases de données"],
    // Ces deux-là ouvrent aussi leur onglet de travail (voir `Sidebar.tsx`) ;
    // ce qui est vérifié ici est seulement que leur panneau monte.
    ["fleet", "Opérations de flotte"],
    ["netdiag", "Diagnostic réseau"],
  ];

  for (const [kind, title] of panels) {
    const clicked = await browser.execute((t) => {
      const btn = Array.from(document.querySelectorAll("aside nav button"))
        .find((b) => (b.getAttribute("title") || "").split(" — ")[0].split("\n")[0] === t);
      if (!btn) return false;
      btn.click();
      return true;
    }, title);
    if (!clicked) throw new Error(`le bouton « ${title} » est absent de la barre latérale`);

    // Non vide : un module manquant laisserait le conteneur rendu mais sans
    // contenu, ce qu'aucune erreur ne signalerait par ailleurs.
    await browser.waitUntil(async () => await browser.execute((k) => {
      const host = document.querySelector(`[data-sidebar-panel="${k}"]`);
      return !!host && (host.textContent || "").trim().length > 0;
    }, kind), { timeout: 15_000, timeoutMsg: `le panneau « ${kind} » est resté vide` });
  }

  // Les pages (`lib/pages.ts`) : le bouton ouvre un onglet unique, qui rend
  // du contenu, et le panneau latéral se replie le temps qu'il est affiché.
  // [bouton du rail, page qu'il ouvre]
  const pages = [["settings", "settings"], ["activity", "activity"], ["keychain", "keys"], ["aws", "cloud"], ["guivault", "guivault"]];
  for (const [button, page] of pages) {
    await browser.execute((b) => {
      const btn = document.querySelector(`aside nav button[data-sidebar-button="${b}"]`);
      if (btn instanceof HTMLElement) btn.click();
    }, button);
    await browser.waitUntil(async () => await browser.execute((p) => {
      const host = document.querySelector(`[data-page="${p}"]`);
      const panelWidth = document.querySelector("[data-sidebar-panel]")?.parentElement?.getBoundingClientRect().width;
      return !!host && (host.textContent || "").trim().length > 0 && panelWidth === 0;
    }, page), { timeout: 15_000, timeoutMsg: `la page « ${page} » est restée vide, ou le panneau latéral ne s est pas replié` });
  }

  // Remettre la barre sur son panneau d'origine pour les scénarios suivants.
  await browser.execute(() => {
    const btn = Array.from(document.querySelectorAll("aside nav button"))
      .find((b) => b.getAttribute("data-sidebar-button") === "hosts");
    if (btn instanceof HTMLElement) btn.click();
  });

  console.log(`Panneaux de la barre latérale : OK (${panels.length} panneaux ouverts, chacun rend du contenu ; ${pages.length} pages en onglet).`);
}

/** Titres des boutons de la barre verticale, libellé seul (l'infobulle de
 * certains ajoute « — … »). */
function sidebarButtonTitles(browser) {
  return browser.execute(() =>
    Array.from(document.querySelectorAll("aside nav button"))
      .map((b) => (b.getAttribute("title") || "").split(" — ")[0].split("\n")[0]),
  );
}

function storedHiddenSidebarButtons(browser) {
  return browser.execute(() => {
    try {
      return JSON.parse(localStorage.getItem("gui-termius-prefs") ?? "{}").hiddenSidebarButtons ?? null;
    } catch {
      return null;
    }
  });
}

/** Coche/décoche une ligne du réglage, désignée par son libellé. `.click()`
 * natif plutôt qu'un élément WebdriverIO : React écoute l'événement `click`
 * pour les cases à cocher, donc `onChange` part bien. */
function toggleSidebarButtonRow(browser, label) {
  return browser.execute((wanted) => {
    const row = Array.from(document.querySelectorAll("label")).find(
      (l) => l.querySelector("span")?.textContent?.trim() === wanted && l.querySelector('input[type="checkbox"]'),
    );
    if (!row) return { found: false };
    const input = row.querySelector('input[type="checkbox"]');
    const before = input.checked;
    if (!input.disabled) input.click();
    return { found: true, disabled: input.disabled, before, after: input.checked };
  }, label);
}

/**
 * L'agent SSH, de bout en bout : Paramètres › Agent SSH, l'allumer depuis la
 * case, le voir écouter, puis le joindre **de l'extérieur** comme le ferait un
 * terminal — `ssh-add -L` sur sa socket. Code 1 (« aucune identité ») prouve
 * qu'un agent a répondu ; 2 voudrait dire que rien n'écoute. Le réglage est
 * celui du vrai profil : remis comme il était à la fin.
 */
async function runSshAgentScenario(browser) {
  if (process.platform === "win32") return; // la sonde `ssh-add` vise la socket Unix
  const invoke = (cmd, args) => browser.execute(async (c, a) => {
    try {
      return await window.__TAURI_INTERNALS__.invoke(c, a ?? {});
    } catch (e) {
      return { __error: String(e) };
    }
  }, cmd, args);
  const initial = await invoke("ssh_agent_status");
  if (!initial || initial.__error) throw new Error(`ssh_agent_status : ${JSON.stringify(initial)}`);

  // Les Réglages sont une page : le bouton du rail l'ouvre ou la ramène.
  // Toujours cliquer : la page peut être ouverte mais en arrière-plan.
  await browser.execute(() => {
    const btn = Array.from(document.querySelectorAll("aside nav button"))
      .find((b) => (b.getAttribute("title") || "").split(" — ")[0] === "Paramètres");
    if (btn instanceof HTMLElement) btn.click();
  });
  await browser.waitUntil(async () => await browser.execute(() => {
    const cat = document.querySelector('[data-settings-category="agent"]');
    if (cat instanceof HTMLElement) cat.click();
    return document.body.innerText.includes("Activer l'agent SSH de Guiterm");
  }), { timeout: 15_000, timeoutMsg: "la catégorie « Agent SSH » est absente des Paramètres" });
  const toggle = async () => browser.execute(() => {
    const row = Array.from(document.querySelectorAll("label")).find((l) => l.textContent?.includes("Activer l'agent SSH de Guiterm"));
    const box = row?.querySelector("input[type=checkbox]");
    if (box instanceof HTMLInputElement) box.click();
    return !!box;
  });

  try {
    if (!initial.enabled) {
      if (!(await toggle())) throw new Error("case « Activer l'agent SSH » introuvable");
    }
    await browser.waitUntil(async () => await browser.execute(() => document.body.innerText.includes("À l'écoute sur")),
      { timeout: 10_000, timeoutMsg: "l'agent SSH allumé ne dit pas qu'il écoute" });
    const status = await invoke("ssh_agent_status");
    if (!status.running || !status.endpoint) throw new Error(`agent allumé mais pas en marche : ${JSON.stringify(status)}`);

    const probe = await new Promise((resolve) => {
      const child = spawn("ssh-add", ["-L"], { env: { ...process.env, SSH_AUTH_SOCK: status.endpoint } });
      let out = "";
      child.stdout.on("data", (d) => { out += d; });
      child.stderr.on("data", (d) => { out += d; });
      child.on("close", (code) => resolve({ code, out }));
      child.on("error", (e) => resolve({ code: -1, out: String(e) }));
    });
    const expected = status.keys.some((k) => k.enabled) ? 0 : 1;
    if (probe.code !== expected) throw new Error(`ssh-add -L sur ${status.endpoint} : code ${probe.code} (attendu ${expected}) — ${probe.out}`);
    console.log(`Agent SSH : OK (allumé depuis les Paramètres, ssh-add -L répond sur ${status.endpoint}, réglage remis comme avant).`);
  } finally {
    if (!initial.enabled) {
      await toggle();
      await browser.waitUntil(async () => !(await browser.execute(() => document.body.innerText.includes("À l'écoute sur"))),
        { timeout: 10_000, timeoutMsg: "l'agent SSH n'a pas pu être éteint à la fin du scénario" });
    }
  }
}

/**
 * Masquer un bouton de la barre latérale, de bout en bout.
 *
 * `lib/sidebarButtons.test.ts` prouve la logique (catalogue exhaustif, repli,
 * `hosts` inmasquable) et `tsc` prouve qu'aucun bouton n'est sans icône — mais
 * aucun des deux ne prouve le **câblage** : que la case du panneau Paramètres
 * parle bien à la barre, et que le choix est réellement persisté. C'est
 * exactement le trou par lequel MongoDB était passé, d'où ce scénario.
 *
 * Le repli d'un panneau masqué pendant qu'il est ouvert n'est pas couvert ici :
 * ouvrir les Paramètres change déjà le panneau courant, donc la situation est
 * inatteignable depuis l'UI. Elle reste couverte par `resolveVisiblePanel` en
 * test unitaire.
 */
async function runSidebarButtonsScenario(browser) {
  await browser.execute(() => {
    const btn = Array.from(document.querySelectorAll("aside nav button"))
      .find((b) => (b.getAttribute("title") || "").split(" — ")[0] === "Paramètres");
    if (btn instanceof HTMLElement) btn.click();
  });
  // La page Réglages reste ouverte en onglet sur la dernière catégorie vue :
  // choisir Apparence, plutôt que de compter qu'on y arrive.
  await browser.waitUntil(async () => await browser.execute(() => {
    const cat = document.querySelector('[data-settings-category="apparence"]');
    if (cat instanceof HTMLElement) cat.click();
    return Array.from(document.querySelectorAll("p")).some((p) => p.textContent?.trim() === "Boutons de la barre latérale");
  }), { timeout: 10_000, timeoutMsg: "la section « Boutons de la barre latérale » ne s est pas affichée dans Apparence" });

  // « Hôtes » est le point d'entrée : la case doit exister mais rester
  // inactionnable, sinon l'utilisateur peut s'enfermer hors de ses connexions.
  const hosts = await toggleSidebarButtonRow(browser, "Hôtes");
  if (!hosts.found) throw new Error("la ligne « Hôtes » est absente du réglage");
  if (!hosts.disabled) throw new Error("la ligne « Hôtes » est décochable : le point d entrée peut disparaître");
  if (!hosts.before) throw new Error("« Hôtes » n est pas coché alors qu il est toujours visible");

  // Remettre « Tunnels » visible plutôt que l'exiger : ces préférences sont
  // celles du vrai profil, et un run précédent interrompu au mauvais moment
  // aurait sinon fait échouer tous les suivants sur son propre résidu.
  const initial = await toggleSidebarButtonRow(browser, "Tunnels");
  if (!initial.found) throw new Error("la ligne « Tunnels » est absente du réglage");
  if (initial.before === false) {
    await browser.waitUntil(async () => (await sidebarButtonTitles(browser)).includes("Tunnels"),
      { timeout: 5_000, timeoutMsg: "« Tunnels » masqué par un run précédent n a pas pu être réaffiché" });
  } else {
    // Il était déjà visible : le clic ci-dessus vient de le masquer, on annule.
    await toggleSidebarButtonRow(browser, "Tunnels");
  }
  if (!(await sidebarButtonTitles(browser)).includes("Tunnels")) {
    throw new Error("« Tunnels » n est pas visible au moment de commencer le scénario");
  }

  const off = await toggleSidebarButtonRow(browser, "Tunnels");
  if (!off.found || off.before !== true || off.after !== false) {
    throw new Error(`décocher « Tunnels » n a pas pris : ${JSON.stringify(off)}`);
  }

  await browser.waitUntil(async () => !(await sidebarButtonTitles(browser)).includes("Tunnels"),
    { timeout: 5_000, timeoutMsg: "« Tunnels » est resté dans la barre après avoir été décoché" });

  const hidden = await storedHiddenSidebarButtons(browser);
  if (!Array.isArray(hidden) || !hidden.includes("tunnels")) {
    throw new Error(`le masquage n a pas été persisté dans les préférences : ${JSON.stringify(hidden)}`);
  }
  // Le réglage ne doit rien emporter d'autre avec lui.
  const remaining = await sidebarButtonTitles(browser);
  for (const kept of ["Hôtes", "Snippets", "Paramètres"]) {
    if (!remaining.includes(kept)) {
      throw new Error(`masquer « Tunnels » a aussi fait disparaître « ${kept} » : ${JSON.stringify(remaining)}`);
    }
  }

  const on = await toggleSidebarButtonRow(browser, "Tunnels");
  if (!on.found || on.after !== true) throw new Error(`recocher « Tunnels » n a pas pris : ${JSON.stringify(on)}`);
  await browser.waitUntil(async () => (await sidebarButtonTitles(browser)).includes("Tunnels"),
    { timeout: 5_000, timeoutMsg: "« Tunnels » n est pas revenu dans la barre après avoir été recoché" });

  // Ce scénario écrit dans les vraies préférences du profil : il doit les
  // laisser sans trace de son passage.
  const restored = await storedHiddenSidebarButtons(browser);
  if (Array.isArray(restored) && restored.includes("tunnels")) {
    throw new Error(`préférences non restaurées, « tunnels » toujours masqué : ${JSON.stringify(restored)}`);
  }

  console.log("Barre latérale : OK (case décochée → bouton retiré et persisté, recoché → revenu, « Hôtes » verrouillé).");
}

async function runTunnelEditScenario(browser) {
  const BIND_PORT = "59137";
  const NEW_PORT = "59138";

  await browser.execute(() => {
    const tab = Array.from(document.querySelectorAll("button"))
      .find((b) => b.getAttribute("data-sidebar-button") === "tunnels");
    if (tab instanceof HTMLElement) tab.click();
  });

  await browser.waitUntil(async () => await browser.execute(() =>
    Array.from(document.querySelectorAll("button")).some((b) => b.textContent?.trim() === "Nouveau tunnel")
  ), { timeout: 10_000, timeoutMsg: "le panneau Tunnels ne s est pas ouvert" });

  await clickButtonByText(browser, "Nouveau tunnel");

  // Lu dans le workspace, plus dans le DOM : le champ hôte n'est plus un
  // `<select>` mais l'arborescence partagée (`HostTreePicker`), et
  // `document.querySelector("select")` attrapait depuis le sélecteur de *type*
  // de tunnel — donc « il y a un hôte » était vrai même sur un workspace vide.
  const hasHost = await browser.execute(async () => {
    try {
      const ws = await window.__TAURI_INTERNALS__.invoke("get_workspace");
      return ws.hosts.length > 0;
    } catch {
      return false;
    }
  });
  if (!hasHost) {
    console.log("Modification de tunnel : ignoré (aucun hôte dans le workspace de cette machine).");
    await clickButtonByText(browser, "Fermer le formulaire");
    return;
  }

  // Par les setters natifs + événement `input`, jamais par `.value = …` : une
  // affectation directe modifie le DOM sans prévenir React, et le formulaire
  // partirait avec des ports vides (même piège que `runNetDiagScenario`).
  const filled = await browser.execute((bind) => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    const ports = Array.from(document.querySelectorAll('input[placeholder="Port"]'));
    if (ports.length < 2) return false;
    setter.call(ports[0], bind);
    ports[0].dispatchEvent(new Event("input", { bubbles: true }));
    setter.call(ports[1], "5432");
    ports[1].dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  }, BIND_PORT);
  if (!filled) throw new Error("le formulaire d ajout de tunnel n expose pas ses deux champs de port");

  await clickButtonByText(browser, "Ajouter");

  await browser.waitUntil(async () => await browser.execute((port) =>
    Array.from(document.querySelectorAll("aside span")).some((p) => (p.textContent || "").includes(`127.0.0.1:${port}`)),
  BIND_PORT), { timeout: 5_000, timeoutMsg: "le tunnel ajouté n apparaît pas dans la liste" });

  // Le bouton de la ligne est une icône : c'est son `aria-label` qui le nomme.
  const labels = await browser.execute(() =>
    Array.from(document.querySelectorAll("button")).map((b) => b.getAttribute("aria-label") || b.textContent?.trim()));
  if (!labels.includes("Modifier le tunnel")) {
    throw new Error("la ligne de tunnel n offre pas de bouton « Modifier »");
  }
  if (labels.includes("Supprimer")) {
    throw new Error("« Supprimer » est encore un bouton de la ligne : il devait passer dans le formulaire de modification");
  }

  const clickTunnelEdit = () => browser.execute(() => {
    const btn = Array.from(document.querySelectorAll("button")).find((b) => b.getAttribute("aria-label") === "Modifier le tunnel");
    if (btn instanceof HTMLElement) btn.click();
  });
  await clickTunnelEdit();
  await browser.waitUntil(async () => await browser.execute(() => {
    const found = Array.from(document.querySelectorAll("button")).map((b) => b.textContent?.trim());
    return found.includes("Enregistrer") && found.includes("Supprimer ce tunnel");
  }), {
    timeout: 5_000,
    timeoutMsg: "« Modifier » n ouvre pas un formulaire portant « Enregistrer » et « Supprimer ce tunnel »",
  });

  // Le formulaire doit arriver rempli avec le tunnel existant, pas vide : une
  // modification qui repart de zéro écraserait ce qu'on ne touche pas.
  const prefilled = await browser.execute((port) => {
    const ports = Array.from(document.querySelectorAll('input[placeholder="Port"]'));
    return ports.some((i) => i.value === port);
  }, BIND_PORT);
  if (!prefilled) throw new Error("le formulaire de modification n est pas prérempli avec le tunnel choisi");

  const changed = await browser.execute((port) => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    const field = Array.from(document.querySelectorAll('input[placeholder="Port"]')).find((i) => i.value === "59137");
    if (!(field instanceof HTMLInputElement)) return false;
    setter.call(field, port);
    field.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  }, NEW_PORT);
  if (!changed) throw new Error("le champ de port du formulaire de modification est introuvable");

  await clickButtonByText(browser, "Enregistrer");

  await browser.waitUntil(async () => await browser.execute((port) =>
    Array.from(document.querySelectorAll("aside span")).some((p) => (p.textContent || "").includes(`127.0.0.1:${port}`)),
  NEW_PORT), { timeout: 10_000, timeoutMsg: "le nouveau port n apparaît pas dans la liste après enregistrement" });

  // Le nettoyage passe par le bouton du formulaire : c'est aussi la dernière
  // assertion, puisque « Supprimer ce tunnel » est ce que la demande a déplacé.
  await clickTunnelEdit();
  await browser.waitUntil(async () => await browser.execute(() =>
    Array.from(document.querySelectorAll("button")).some((b) => b.textContent?.trim() === "Supprimer ce tunnel")
  ), { timeout: 5_000, timeoutMsg: "le formulaire de modification n offre pas « Supprimer ce tunnel »" });
  await clickButtonByText(browser, "Supprimer ce tunnel");

  await browser.waitUntil(async () => await browser.execute((port) =>
    !Array.from(document.querySelectorAll("aside span")).some((p) => (p.textContent || "").includes(`127.0.0.1:${port}`)),
  NEW_PORT), { timeout: 10_000, timeoutMsg: "le tunnel de test n a pas été supprimé — il reste dans le workspace" });

  console.log("Modification de tunnel : OK (ajout, « Modifier » à la place de « Supprimer », formulaire prérempli, enregistrement, suppression depuis le formulaire).");
}

async function runSsmTunnelScenario(browser) {
  await browser.execute(() => {
    const tab = Array.from(document.querySelectorAll("button"))
      .find((b) => (b.getAttribute("title") || "").toLowerCase().includes("base"));
    if (tab instanceof HTMLElement) tab.click();
  });
  const opened = await browser.execute(() => {
    const button = Array.from(document.querySelectorAll("button"))
      .find((b) => b.textContent?.trim() === "Nouvelle connexion");
    if (!(button instanceof HTMLElement)) return false;
    button.click();
    return true;
  });
  if (!opened) {
    console.log("Tunnel SSM : ignoré (bouton « Nouvelle connexion » introuvable).");
    return;
  }
  // Le tunnel vit dans la section Réseau du formulaire.
  await openFormSection(browser, "reseau");

  await browser.waitUntil(async () => await browser.execute(() =>
    Array.from(document.querySelectorAll("select")).some((s) => Array.from(s.options).some((o) => o.value === "ssm"))
  ), { timeout: 5_000, timeoutMsg: "le formulaire de connexion n offre pas le mode « ssm »" });

  // Through React's own event, not by assigning `.value`: a direct assignment
  // updates the DOM without telling React, so the SSM fields would never
  // appear and this would fail for a reason unrelated to the feature (same
  // trap as `runCertificateFieldScenario`).
  await browser.execute(() => {
    const select = Array.from(document.querySelectorAll("select"))
      .find((s) => Array.from(s.options).some((o) => o.value === "ssm"));
    if (!(select instanceof HTMLSelectElement)) return;
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(select, "ssm");
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });

  await browser.waitUntil(async () => await browser.execute(() =>
    Array.from(document.querySelectorAll("input")).some((i) => (i.getAttribute("placeholder") || "").includes("Instance SSM"))
  ), {
    timeout: 5_000,
    timeoutMsg: "choisir « Tunnel AWS SSM » n affiche pas le champ d instance — le mode est inatteignable",
  });

  const probe = await browser.execute(async () => {
    try {
      return { value: await window.__TAURI_INTERNALS__.invoke("test_ssm_tunnel", {
        target: "i-00000000000000000",
        profile: null,
        region: null,
        address: "127.0.0.1",
        port: 5432,
      }) };
    } catch (e) {
      return { __error: String(e) };
    }
  });
  if (!probe || probe.__error !== undefined) {
    throw new Error(`invoke("test_ssm_tunnel") a échoué : ${JSON.stringify(probe)}`);
  }
  if (probe.value?.kind !== "failed" || typeof probe.value.message !== "string") {
    throw new Error(`une instance inexistante doit rendre un échec typé, reçu : ${JSON.stringify(probe.value)}`);
  }

  await clickButtonByText(browser, "Annuler");
  console.log("Tunnel SSM : OK (mode sélectionnable, champs affichés, test_ssm_tunnel répond un échec typé).");
}

/**
 * The network diagnostics tab runs a real diagnostic, end to end.
 *
 * Replaces the reachability-panel scenario, which this tab absorbed. Opened
 * from the command palette rather than from a host's menu — the other entry
 * point — because that one needs a host to exist in the developer's real
 * workspace, and a test that only runs on some machines proves nothing on the
 * others.
 *
 * Diagnoses `127.0.0.1` **from this machine only**, so nothing touches anyone's
 * infrastructure: the round trip stays local while still going through
 * `invoke` → fleet executor → local shell → the real scripts. That also makes
 * it the one automated check of the flavour split — under WSL the local target
 * is POSIX, on Windows it is PowerShell, and each platform exercises its own
 * scripts here.
 *
 * The assertion is that verdicts come back for both tools, not which ones:
 * whether an sshd happens to be listening is not this test's business.
 */
async function runNetDiagScenario(browser) {
  await browser.keys(["Control", "k"]);
  for (const ch of "Diagnostic") await browser.keys(ch);
  await browser.keys("Enter");

  await browser.waitUntil(async () => await browser.execute(() =>
    Array.from(document.querySelectorAll("h2")).some((el) => el.textContent?.trim() === "Diagnostic réseau")
  ), { timeout: 10_000, timeoutMsg: "l onglet de diagnostic ne s est pas ouvert depuis la palette" });

  // Le choix des sources est un panneau de barre latérale depuis qu'il est
  // sorti de l'onglet. Ouvrir l'onglet doit l'amener avec — par la palette
  // aussi, pas seulement par le bouton de la barre : sinon on arriverait sur
  // une question sans avoir sous la main les machines à qui la poser.
  await browser.waitUntil(async () => await browser.execute(() => {
    const panel = document.querySelector('[data-sidebar-panel="netdiag"]');
    return !!panel && Array.from(panel.querySelectorAll("input")).some(
      (i) => (i.getAttribute("placeholder") || "").startsWith("Rechercher un hôte"),
    );
  }), { timeout: 15_000, timeoutMsg: "le panneau de sources du diagnostic n a pas suivi l ouverture de l onglet" });

  await assertSidebarPanelScrolls(browser, "netdiag");

  // The destination is the tab's first text input; the local machine is
  // preselected as the source, which is what the palette's way in means.
  const filled = await browser.execute(() => {
    const input = document.querySelector('input[placeholder^="Adresse à joindre"]');
    if (!(input instanceof HTMLInputElement)) return false;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    setter.call(input, "127.0.0.1");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  });
  if (!filled) throw new Error("le champ adresse du diagnostic est introuvable");

  const started = await browser.execute(() => {
    const button = Array.from(document.querySelectorAll("button"))
      .find((b) => (b.textContent || "").startsWith("Lancer sur"));
    if (!(button instanceof HTMLElement) || button.disabled) return false;
    button.click();
    return true;
  });
  if (!started) throw new Error("bouton « Lancer sur … » introuvable ou désactivé");

  // TCP and DNS are both on by default, so two cells must fill in. Each
  // rendered verdict is a button carrying its explanation as a `title` —
  // waiting on that is waiting on `describeVerdict` having run over a real
  // backend answer. (It was a `span` until the cells became unfoldable; the
  // scenario caught the change, which is the point of asserting on the DOM.)
  await browser.waitUntil(async () => (await browser.execute(() =>
    document.querySelectorAll("table td button[title]").length
  )) >= 2, {
    timeout: 60_000,
    timeoutMsg: "aucun verdict de diagnostic — la sonde n atteint pas le backend",
  });

  const verdicts = await browser.execute(() =>
    Array.from(document.querySelectorAll("table td button[title]"), (el) => el.textContent?.trim()),
  );
  console.log(`Diagnostic réseau : OK (palette → onglet → sonde réelle locale, verdicts : ${verdicts.join(" | ")}).`);

  // The other direction is a different execution path entirely — N local
  // processes rather than the fleet executor, because `run_on_hosts` is keyed
  // by target and every probe here runs on `Local`. Asserting the command is
  // registered and typed is what tells that apart from a wiring mistake.
  const toHosts = await browser.execute(async () => {
    try {
      return { ok: await window.__TAURI_INTERNALS__.invoke("run_netdiag_to_hosts", {
        runId: "e2e", hostIds: [], tools: [{ kind: "dns" }],
      }) };
    } catch (e) {
      return { failed: String(e) };
    }
  });
  // An empty host list must be refused with a sentence, not accepted silently.
  if (!/au moins un h/i.test(toHosts.failed ?? "")) {
    throw new Error(`run_netdiag_to_hosts doit refuser une liste vide en le disant, reçu : ${JSON.stringify(toHosts)}`);
  }
  console.log("Diagnostic réseau : OK (sens « vers les hôtes » enregistré, liste vide refusée explicitement).");
}

/**
 * The AWS identities sidebar tab is reachable, loads, and opens the SSO panel.
 *
 * This is the assertion the MongoDB release didn't have: a backend that
 * answers, commands registered, bindings typed — and a tab nothing renders.
 * `tauriCommands.test.ts` catches an unreachable *command*; only clicking the
 * tab catches an unreachable *panel*.
 *
 * The verdict waited for is deliberately "the panel finished loading, however
 * that turned out": with no `aws` CLI on the machine the honest outcome is the
 * failure block, and demanding a listing would make this fail for the wrong
 * reason. Nothing is written — the panel only reads until a button is pressed.
 */
async function runAwsIdentitiesPanelScenario(browser) {
  await browser.execute(() => {
    const tab = Array.from(document.querySelectorAll("button"))
      .find((b) => b.getAttribute("data-sidebar-button") === "aws");
    if (tab instanceof HTMLElement) tab.click();
  });

  // Lazy-loaded like every other sidebar panel: the chunk resolves a tick
  // after the click.
  await browser.waitUntil(async () => await browser.execute(() =>
    Array.from(document.querySelectorAll("button")).some((b) => b.textContent?.trim() === "Nouvelle session SSO")
  ), { timeout: 10_000, timeoutMsg: "l onglet Identités AWS ne rend rien — onglet inerte ou panneau jamais monté" });

  // Une page depuis la tranche 5 : son texte est dans la zone principale.
  const panelText = () => browser.execute(() => document.querySelector("[data-page='cloud']")?.textContent ?? "");
  await browser.waitUntil(async () => {
    const text = await panelText();
    return text.includes("Aucune identité AWS")
      || text.includes("Sans session SSO")
      || text.includes("Se connecter")
      || text.includes("Ajouter des profils")
      || text.includes("introuvable")
      || text.includes("aws");
  }, {
    timeout: 30_000,
    timeoutMsg: "le panneau des identités n a jamais rendu de verdict — les commandes n atteignent pas le backend",
  });

  // "No session configured" and "the command never answered" render almost
  // identically — an empty list either way. This distinguishes them, and is
  // what catches a command dropped from `generate_handler!` or renamed on one
  // side only. It really did fail here first, against a binary built before
  // the command existed.
  if ((await panelText()).includes("Les sessions SSO n'ont pas pu être lues")) {
    throw new Error("list_aws_sso_status n a pas repondu — commande absente du binaire ou renommee d un seul cote");
  }

  // The SSO modal opens from the sidebar too, not only from the import panels
  // — same z-index question, and here the opener is behind rather than above.
  await clickButtonByText(browser, "Nouvelle session SSO");
  await browser.waitUntil(async () => await browser.execute(() => {
    const heading = Array.from(document.querySelectorAll("p"))
      .find((el) => el.textContent?.trim() === "Configurer une session SSO");
    const dialog = heading?.closest("div.flex.max-h-full");
    if (!dialog) return false;
    const topmost = document.elementFromPoint(window.innerWidth / 2, window.innerHeight / 2);
    return !!topmost && dialog.contains(topmost);
  }), {
    timeout: 5_000,
    timeoutMsg: "le panneau SSO ne s ouvre pas depuis l onglet Identités AWS",
  });
  await closeDialogTitled(browser, "Configurer une session SSO");
  console.log("Identités AWS : OK (onglet atteignable, backend interrogé, panneau SSO ouvrable).");
}

/**
 * The SSO setup panel opens from the EC2 import panel and its form works.
 *
 * Stops short of pressing Connect: that runs a real `aws sso login`, which
 * opens a browser and waits for a human. What is checked is everything up to
 * it — the entry point exists, the form mounts, and the action is only enabled
 * once the three fields it needs are filled, which is the part a user hits
 * first and the part no unit test can see.
 */
async function runAwsSsoPanelScenario(browser) {
  await clickButtonByText(browser, "Configurer une session SSO…");

  const panelText = () => browser.execute(() => {
    const heading = Array.from(document.querySelectorAll("p"))
      .find((el) => el.textContent?.trim() === "Configurer une session SSO");
    return heading?.closest("div.flex.max-h-full")?.textContent ?? "";
  });
  await browser.waitUntil(async () => (await panelText()).length > 0, {
    timeout: 5_000,
    timeoutMsg: "le panneau de configuration SSO ne s est pas ouvert",
  });

  const connectDisabled = () => browser.execute(() => {
    const button = Array.from(document.querySelectorAll("button"))
      .find((b) => b.textContent?.trim() === "Se connecter");
    return button instanceof HTMLButtonElement ? button.disabled : null;
  });
  if ((await connectDisabled()) !== true) {
    throw new Error("« Se connecter » doit rester desactive tant que le formulaire est vide");
  }

  const fill = async (labelPrefix, value) => {
    const done = await browser.execute((prefix, text) => {
      const holder = Array.from(document.querySelectorAll("label"))
        .find((el) => el.textContent?.trim().startsWith(prefix));
      const input = holder?.querySelector("input");
      if (!input) return false;
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set?.call(input, text);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    }, labelPrefix, value);
    if (!done) throw new Error(`champ « ${labelPrefix} » introuvable`);
  };
  await fill("Nom de la session", "e2e-session");
  await fill("URL du portail", "https://exemple.awsapps.com/start");

  await browser.waitUntil(async () => (await connectDisabled()) === false, {
    timeout: 5_000,
    timeoutMsg: "« Se connecter » est reste desactive alors que le formulaire est rempli",
  });

  await closeDialogTitled(browser, "Configurer une session SSO");
  console.log("Session SSO : OK (panneau atteignable depuis l import EC2, formulaire fonctionnel).");
}

/**
 * L'arborescence de sélection d'hôtes, dans la vraie fenêtre.
 *
 * Ce que ni `tsc`, ni vitest, ni `visual-check-host-picker.mjs` ne couvrent :
 * ceux-là montent `HostTreePicker` avec des données fabriquées. Ici l'hôte et
 * son dossier sont créés **par les vraies commandes Tauri**, relus par React
 * depuis le workspace, et le champ est celui du formulaire de tunnel — le
 * chemin complet, dossier compris. C'est le trou qui a laissé passer MongoDB :
 * un composant qui marche isolément mais que rien n'alimente.
 *
 * L'hôte et le dossier sont supprimés dans tous les cas, y compris en cas
 * d'échec : ce scénario tourne contre le vrai workspace de la machine.
 */
async function runHostTreePickerScenario(browser) {
  const stamp = Date.now();
  const GROUP = `e2e-dossier-${stamp}`;
  const HOST = `e2e-arbre-${stamp}`;
  const TAG = `e2e-tag-${stamp}`;

  // Tout passe par les formulaires, jamais par un `invoke` direct : le
  // workspace n'est relu qu'au montage de l'app, donc une écriture faite
  // derrière son dos n'apparaîtrait dans aucun champ — constaté ici même, et
  // déjà noté sur le scénario du terminal SSH.
  let groupId = null;
  let hostId = null;
  try {
    await browser.execute(() => {
      const btn = Array.from(document.querySelectorAll("aside nav button"))
        .find((b) => b.getAttribute("data-sidebar-button") === "hosts");
      if (btn instanceof HTMLElement) btn.click();
    });

    await clickButtonByText(browser, "Ajouter…");
    await clickButtonByText(browser, "Nouveau dossier");
    await setFieldByPlaceholder(browser, "", "Mon dossier", GROUP);
    await clickButtonByText(browser, "Enregistrer");
    await browser.waitUntil(async () => {
      const found = await browser.execute(async (group) => {
        try {
          const ws = await window.__TAURI_INTERNALS__.invoke("get_workspace");
          return ws.groups.find((g) => g.name === group)?.id ?? null;
        } catch {
          return null;
        }
      }, GROUP);
      if (found) groupId = found;
      return !!found;
    }, { timeout: 10_000, timeoutMsg: "le dossier de test n a pas été enregistré" });

    await clickButtonByText(browser, "Ajouter…");
    await clickButtonByText(browser, "Nouvel hôte");
    await setFieldByLabel(browser, "Nom", HOST);
    await setFieldByLabel(browser, "Adresse", "127.0.0.1");
    await setFieldByLabel(browser, "Utilisateur", "e2e");
    await openFormSection(browser, "organisation");

    // L'étiquette se valide à Entrée — c'est ce que le formulaire écoute.
    await browser.execute((tag) => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
      const field = Array.from(document.querySelectorAll("input"))
        .find((i) => (i.getAttribute("placeholder") || "").startsWith("Ajouter une étiquette"));
      if (!(field instanceof HTMLInputElement)) return;
      setter.call(field, tag);
      field.dispatchEvent(new Event("input", { bubbles: true }));
      field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    }, TAG);

    // Le dossier se choisit dans `GroupTreePicker` — l'arborescence de dossiers
    // qui existait déjà, et dont ce chantier reprend la mécanique pour les
    // hôtes.
    await browser.execute(() => {
      const field = Array.from(document.querySelectorAll("label"))
        .find((l) => l.querySelector("span")?.textContent?.trim() === "Dossier");
      const btn = field?.querySelector("button");
      if (btn instanceof HTMLElement) btn.click();
    });
    // `includes`, pas `===` : la ligne d'un dossier porte son icône dans le
    // même bouton que son nom (« 📁mon-dossier »).
    // Scopé au formulaire : la liste des hôtes, derrière, porte désormais le
    // même nom de dossier sur un bouton (celui qui replie le dossier).
    await browser.waitUntil(async () => await browser.execute((group) =>
      Array.from(document.querySelector("[data-form]")?.querySelectorAll("button") ?? []).some((b) => (b.textContent || "").includes(group)),
    GROUP), { timeout: 5_000, timeoutMsg: "le dossier de test n apparaît pas dans le sélecteur de dossier" });
    await browser.execute((group) => {
      const btn = Array.from(document.querySelector("[data-form]")?.querySelectorAll("button") ?? [])
        .find((b) => (b.textContent || "").includes(group));
      if (btn instanceof HTMLElement) btn.click();
    }, GROUP);

    await clickButtonByText(browser, "Enregistrer");
    await browser.waitUntil(async () => {
      const found = await browser.execute(async (host) => {
        try {
          const ws = await window.__TAURI_INTERNALS__.invoke("get_workspace");
          return ws.hosts.find((h) => h.label === host)?.id ?? null;
        } catch {
          return null;
        }
      }, HOST);
      if (found) hostId = found;
      return !!found;
    }, { timeout: 10_000, timeoutMsg: "l hôte de test n a pas été enregistré" });
  } catch (e) {
    // Le dossier peut déjà exister alors que l'hôte n'a pas abouti : le
    // retirer ici, sinon il resterait dans le vrai workspace de la machine.
    if (groupId) {
      await browser.execute(async (id) => {
        try { await window.__TAURI_INTERNALS__.invoke("delete_group", { groupId: id }); } catch { /* rien à nettoyer */ }
      }, groupId);
    }
    throw e;
  }
  const created = { groupId, hostId };

  try {
    // Le formulaire d'ajout de tunnel : un champ de sélection d'hôte ordinaire,
    // représentatif des onze autres.
    await browser.execute(() => {
      const tab = Array.from(document.querySelectorAll("button"))
        .find((b) => b.getAttribute("data-sidebar-button") === "tunnels");
      if (tab instanceof HTMLElement) tab.click();
    });
    await browser.waitUntil(async () => await browser.execute(() =>
      Array.from(document.querySelectorAll("button")).some((b) => b.textContent?.trim() === "Nouveau tunnel")
    ), { timeout: 10_000, timeoutMsg: "le panneau Tunnels ne s est pas ouvert" });
    await clickButtonByText(browser, "Nouveau tunnel");

    // Rien n'est déployé tant qu'on n'a pas cliqué : c'est un bouton.
    const openRows = await browser.execute(() => document.querySelectorAll("[data-host-tree-row]").length);
    if (openRows > 0) throw new Error("l arborescence est déployée avant tout clic");

    // Le bouton du champ hôte, reconnu à ce qu'il affiche — le libellé de
    // l'hôte actuellement choisi, quel qu'il soit.
    await browser.execute(() => {
      const form = document.querySelector("aside") ?? document.body;
      const btn = Array.from(form.querySelectorAll("button")).find((b) => b.querySelector("svg") && b.className.includes("justify-between"));
      if (btn instanceof HTMLElement) btn.click();
    });
    await browser.waitUntil(async () => await browser.execute(() =>
      document.querySelectorAll("[data-host-tree-row]").length > 0
    ), { timeout: 5_000, timeoutMsg: "le champ hôte ne déploie pas d arborescence" });

    // Le dossier est là, et l'hôte est **dedans** — plus profond que lui.
    const placed = await browser.execute((group, host) => {
      const rows = Array.from(document.querySelectorAll("[data-host-tree-row]")).map((el) => ({
        kind: el.getAttribute("data-host-tree-row"),
        label: el.getAttribute("data-host-tree-label"),
        depth: Number(el.getAttribute("data-host-tree-depth") ?? -1),
      }));
      const folder = rows.find((r) => r.kind === "group" && r.label === group);
      const machine = rows.find((r) => r.kind === "host" && r.label === host);
      return { folder, machine, total: rows.length };
    }, GROUP, HOST);
    if (!placed.folder) throw new Error(`le dossier « ${GROUP} » n apparaît pas dans le champ (${placed.total} lignes)`);
    if (!placed.machine) throw new Error(`l hôte « ${HOST} » n apparaît pas dans le champ`);
    if (!(placed.machine.depth > placed.folder.depth)) {
      throw new Error(`l hôte n est pas rangé sous son dossier (hôte@${placed.machine.depth}, dossier@${placed.folder.depth})`);
    }

    // Son tag est dessiné, et sert à le retrouver — un tag n'est ni le libellé
    // ni l'adresse, donc c'est bien la recherche par tag qui répond.
    const tagged = await browser.execute((tag) =>
      Array.from(document.querySelectorAll("[data-host-tree-tag]")).some((el) => el.getAttribute("data-host-tree-tag") === tag),
    TAG);
    if (!tagged) throw new Error(`le tag « ${TAG} » n est pas affiché à côté de son hôte`);

    await browser.execute((tag) => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
      const field = Array.from(document.querySelectorAll("input"))
        .find((i) => (i.getAttribute("placeholder") || "").startsWith("Rechercher un hôte"));
      if (!(field instanceof HTMLInputElement)) return;
      setter.call(field, tag);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    }, TAG);
    await browser.waitUntil(async () => await browser.execute((host) => {
      const hosts = Array.from(document.querySelectorAll('[data-host-tree-row="host"]'));
      return hosts.length === 1 && hosts[0].getAttribute("data-host-tree-label") === host;
    }, HOST), { timeout: 5_000, timeoutMsg: "la recherche par tag ne réduit pas la liste à l hôte tagué" });

    // Et le choix aboutit : la liste se referme, le champ porte le nouvel hôte.
    await browser.execute(() => {
      const row = document.querySelector('[data-host-tree-row="host"] button');
      if (row instanceof HTMLElement) row.click();
    });
    await browser.waitUntil(async () => await browser.execute((host) =>
      document.querySelectorAll("[data-host-tree-row]").length === 0
      && Array.from(document.querySelectorAll("button")).some((b) => b.textContent?.includes(host)),
    HOST), { timeout: 5_000, timeoutMsg: "choisir un hôte dans l arborescence n a pas refermé la liste sur ce choix" });

    // Refermer le formulaire : son bouton d'annulation n'a qu'une icône, donc
    // il se désigne par son `aria-label`.
    await browser.execute(() => {
      const btn = document.querySelector('button[aria-label="Annuler la saisie"]');
      if (btn instanceof HTMLElement) btn.click();
    });
    console.log("Sélection d hôte : OK (dossier réel, hôte rangé dedans, tag affiché et cherchable, choix appliqué).");
  } finally {
    const cleanup = await browser.execute(async (hostId, groupId) => {
      try {
        await window.__TAURI_INTERNALS__.invoke("delete_host", { hostId });
        await window.__TAURI_INTERNALS__.invoke("delete_group", { groupId });
        return "ok";
      } catch (e) {
        return String(e);
      }
    }, created.hostId, created.groupId);
    if (cleanup !== "ok") {
      throw new Error(`l hôte/dossier de test n ont pas pu être supprimés, workspace pollué : ${cleanup}`);
    }
  }
}

/**
 * Le réglage « session persistante », de bout en bout dans la vraie fenêtre.
 *
 * Ce que ce scénario couvre et que rien d'autre ne couvre : que le réglage est
 * **atteignable** et **persisté**. Le test d'intégration
 * `core/tests/persistent_shell_integration.rs` prouve qu'une session tmux
 * survit à sa connexion, mais il parle à `core` directement — il ne dit rien
 * du chemin formulaire → `save_host` → `workspace.json` → relecture, qui est
 * exactement l'endroit où MongoDB s'était perdu.
 *
 * Il vérifie aussi qu'ouvrir un terminal sur cet hôte échoue **pour la bonne
 * raison** : l'hôte de test pointe sur 127.0.0.1:1, donc la connexion est
 * refusée tout de suite. Ce qui doit *ne pas* apparaître, c'est une erreur de
 * forme d'appel — `connect_terminal` a gagné un argument `sessionKey`, et une
 * casse ratée s'y verrait comme un « invalid args » plutôt qu'un refus TCP.
 */
/**
 * Le mot de passe d'un hôte : enregistré par le formulaire, montré tel quel à
 * la réouverture, remplacé quand on le change.
 *
 * Ce que ce scénario couvre : le chemin complet champ « Mot de passe » →
 * `save_host` → coffre → `get_host_secrets` → champ prérempli — sur le vrai
 * binaire, avec le vrai backend de secrets. Rapporté le 2026-09-21 :
 * « modifier le champ mot de passe ne change pas le mot de passe de
 * connexion » — invérifiable tant que le formulaire s'ouvrait avec un champ
 * vide, sans dire ce qui était enregistré. Le test relit le secret par
 * `invoke`, pas dans l'état React : c'est ce que `ssh::authenticate` lira.
 */
async function runHostPasswordScenario(browser) {
  const LABEL = `e2e-mdp-${Date.now()}`;
  const FIRST = "e2e-premier-mot-de-passe";
  const SECOND = "e2e-second-mot-de-passe";

  const readSecret = (id) => browser.execute(async (hostId) => {
    try {
      const s = await window.__TAURI_INTERNALS__.invoke("get_host_secrets", { hostId });
      return { password: s.password, passphrase: s.passphrase };
    } catch (e) {
      return { __error: String(e) };
    }
  }, id);

  await browser.execute(() => {
    const btn = Array.from(document.querySelectorAll("aside nav button"))
      .find((b) => b.getAttribute("data-sidebar-button") === "hosts");
    if (btn instanceof HTMLElement) btn.click();
  });
  await clickButtonByText(browser, "Ajouter…");
  await clickButtonByText(browser, "Nouvel hôte");
  await setFieldByLabel(browser, "Nom", LABEL);
  await setFieldByLabel(browser, "Adresse", "127.0.0.1");
  await setFieldByLabel(browser, "Port", "1");
  await setFieldByLabel(browser, "Utilisateur", "e2e");
  await openFormSection(browser, "auth");
  const authSet = await browser.execute(() => {
    const field = Array.from(document.querySelectorAll("[data-form] label"))
      .find((l) => l.querySelector("span")?.textContent?.trim() === "Authentification");
    const select = field?.querySelector("select");
    if (!(select instanceof HTMLSelectElement)) return false;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value").set;
    setter.call(select, "password");
    select.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  });
  if (!authSet) throw new Error("le sélecteur « Authentification » est introuvable");
  await setFieldByLabel(browser, "Mot de passe", FIRST);
  await clickButtonByText(browser, "Enregistrer");

  let hostId = null;
  await browser.waitUntil(async () => {
    hostId = await browser.execute(async (label) => {
      try {
        const ws = await window.__TAURI_INTERNALS__.invoke("get_workspace");
        return ws.hosts.find((h) => h.label === label)?.id ?? null;
      } catch {
        return null;
      }
    }, LABEL);
    return !!hostId;
  }, { timeout: 10_000, timeoutMsg: "l hôte de test n a pas été enregistré" });

  try {
    const stored = await readSecret(hostId);
    if (stored.password !== FIRST) {
      throw new Error(`le mot de passe saisi à la création n est pas dans le coffre : ${JSON.stringify(stored)}`);
    }

    // Rouvrir : le champ doit montrer la valeur enregistrée, masquée, et
    // l'œil la révéler — c'est ce qui rend « a-t-il changé ? » vérifiable.
    const menuOpened = await browser.execute((label) => {
      const row = document.querySelector(`[data-host-row='${label}']`);
      const menu = Array.from(row?.querySelectorAll("button") ?? []).find((b) => b.getAttribute("title") === "Options");
      if (!(menu instanceof HTMLElement)) return false;
      menu.click();
      return true;
    }, LABEL);
    if (!menuOpened) throw new Error("le menu de l hôte de test est introuvable");
    await clickButtonByText(browser, "Modifier");
    await openFormSection(browser, "auth");
    const shown = await browser.waitUntil(async () => {
      const state = await browser.execute(() => {
        const input = document.querySelector("[data-form] [data-testid='host-secret']");
        return input instanceof HTMLInputElement && input.value ? { type: input.type, value: input.value } : null;
      });
      return state || false;
    }, { timeout: 10_000, timeoutMsg: "le formulaire rouvert n a pas chargé le mot de passe enregistré" });
    if (shown.type !== "password" || shown.value !== FIRST) {
      throw new Error(`champ mot de passe à la réouverture : ${JSON.stringify(shown)}`);
    }
    const revealed = await browser.execute(() => {
      const eye = document.querySelector("[data-form] button[aria-label='Afficher le mot de passe']");
      if (!(eye instanceof HTMLElement)) return null;
      eye.click();
      return document.querySelector("[data-form] [data-testid='host-secret']")?.type ?? null;
    });
    if (revealed !== "text") throw new Error(`l œil ne révèle pas le mot de passe : ${JSON.stringify(revealed)}`);

    await setFieldByLabel(browser, "Mot de passe", SECOND);
    await clickButtonByText(browser, "Enregistrer");
    await browser.waitUntil(async () => (await readSecret(hostId)).password === SECOND, {
      timeout: 10_000,
      timeoutMsg: `le mot de passe modifié n a pas remplacé l ancien : ${JSON.stringify(await readSecret(hostId))}`,
    });

    console.log("Mot de passe d'hôte : OK (enregistré à la création, montré à la réouverture, révélé par l'œil, remplacé à la modification).");
  } finally {
    const cleanup = await browser.execute(async (id) => {
      try {
        await window.__TAURI_INTERNALS__.invoke("delete_host", { hostId: id });
        return "ok";
      } catch (e) {
        return String(e);
      }
    }, hostId);
    if (cleanup !== "ok") {
      throw new Error(`l hôte de test n a pas pu être supprimé, workspace pollué : ${cleanup}`);
    }
  }
}

async function runPersistentSessionScenario(browser) {
  const LABEL = `e2e-tmux-${Date.now()}`;
  const FIELD = "Session persistante";

  await browser.execute(() => {
    const btn = Array.from(document.querySelectorAll("aside nav button"))
      .find((b) => b.getAttribute("data-sidebar-button") === "hosts");
    if (btn instanceof HTMLElement) btn.click();
  });
  await clickButtonByText(browser, "Ajouter…");
  await clickButtonByText(browser, "Nouvel hôte");
  await setFieldByLabel(browser, "Nom", LABEL);
  await setFieldByLabel(browser, "Adresse", "127.0.0.1");
  await setFieldByLabel(browser, "Port", "1");
  await setFieldByLabel(browser, "Utilisateur", "e2e");

  // Le champ existe-t-il seulement ? Un réglage backend sans son champ est
  // précisément la panne que ce dépôt a déjà livrée une fois.
  await openFormSection(browser, "session");
  const selected = await browser.execute((fieldLabel) => {
    const field = Array.from(document.querySelectorAll("label"))
      .find((l) => l.querySelector("span")?.textContent?.trim() === fieldLabel);
    const select = field?.querySelector("select");
    if (!(select instanceof HTMLSelectElement)) return { __error: "champ introuvable" };
    const values = Array.from(select.options).map((o) => o.value);
    const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value").set;
    setter.call(select, "tmux");
    select.dispatchEvent(new Event("change", { bubbles: true }));
    return { values, value: select.value };
  }, FIELD);
  if (selected.__error) throw new Error(`« ${FIELD} » : ${selected.__error}`);
  if (!selected.values.includes("off") || !selected.values.includes("tmux")) {
    throw new Error(`« ${FIELD} » n offre pas off/tmux mais ${JSON.stringify(selected.values)}`);
  }

  await clickButtonByText(browser, "Enregistrer");

  let hostId = null;
  await browser.waitUntil(async () => {
    const found = await browser.execute(async (label) => {
      try {
        const ws = await window.__TAURI_INTERNALS__.invoke("get_workspace");
        const host = ws.hosts.find((h) => h.label === label);
        return host ? { id: host.id, persistentShell: host.persistentShell } : null;
      } catch {
        return null;
      }
    }, LABEL);
    if (found) hostId = found;
    return !!found;
  }, { timeout: 10_000, timeoutMsg: "l hôte de test n a pas été enregistré" });

  try {
    // Relu depuis le backend, pas depuis l'état React : c'est le voyage par
    // `workspace.json` qui est en question, et la casse du champ avec.
    if (hostId.persistentShell !== "tmux") {
      throw new Error(`le réglage n a pas fait l aller-retour : persistentShell = ${JSON.stringify(hostId.persistentShell)}`);
    }

    // `tabsBefore` **avant** le clic : mesuré après, il compte déjà l'onglet
    // qu'on attend, et l'attente ne peut plus aboutir.
    const tabsBefore = await browser.execute(() => document.querySelectorAll("[data-tab-id]").length);
    await browser.execute((label) => {
      const row = Array.from(document.querySelectorAll("aside button"))
        .find((el) => el.textContent?.trim().startsWith(label));
      if (row instanceof HTMLElement) row.click();
    }, LABEL);
    await browser.waitUntil(
      async () => (await browser.execute(() => document.querySelectorAll("[data-tab-id]").length)) > tabsBefore,
      { timeout: 10_000, timeoutMsg: "cliquer sur l hôte n a pas ouvert d onglet" },
    );

    // 127.0.0.1:1 : refus immédiat. Ce qui compte est *le message*. Le texte
    // est relu sur le bloc le plus profond qui le contient (`querySelectorAll`
    // rend les ancêtres d'abord), donc titre + message d'erreur ensemble, tels
    // que `ConnectionFailed` les rend.
    const failure = await browser.waitUntil(async () => {
      const text = await browser.execute((label) => {
        const blocks = Array.from(document.querySelectorAll("div"))
          .map((d) => d.textContent || "")
          .filter((t) => t.includes(`Impossible de se connecter à « ${label} »`));
        return blocks.length ? blocks[blocks.length - 1] : null;
      }, LABEL);
      return text || false;
    }, { timeout: 20_000, timeoutMsg: "le terminal n a jamais rendu d échec de connexion" });

    if (/invalid args|missing required key|deserialize/i.test(failure)) {
      throw new Error(`connect_terminal a refusé la forme de l appel, pas la connexion : ${failure}`);
    }

    // « Réessayer » : le bouton doit relancer la connexion, pas seulement
    // exister.
    //
    // Ce qui est guetté n'est pas le retour fugace à « Connexion à … » — sur
    // 127.0.0.1:1 le refus arrive si vite que les deux `setStatus` peuvent
    // être groupés dans un seul rendu, et cet état n'atteint alors jamais le
    // DOM (mesuré : un MutationObserver posé avant le clic ne le voit pas).
    // Le signal retenu est persistant : l'effet de connexion crée son
    // `Terminal` xterm et le détruit dans son nettoyage, donc rejouer l'effet
    // **remplace le nœud `.xterm`**. Un bouton inerte le laisserait en place.
    const marked = await browser.execute((label) => {
      const screens = Array.from(document.querySelectorAll("div"))
        .filter((d) => (d.textContent || "").includes(`Impossible de se connecter à « ${label} »`));
      // Les onglets ouverts par les scénarios précédents restent montés et
      // plusieurs affichent déjà un « Réessayer » (panneau de transfert,
      // onglet de base de données) : le bouton est cherché *dans* l'écran
      // d'échec de ce terminal, jamais dans tout le document.
      const screen = screens[screens.length - 1];
      if (!screen) return "aucun écran d échec pour cet hôte";
      const tab = screen.parentElement;
      const xterm = tab?.querySelector(".xterm");
      if (!xterm) return "l onglet en échec ne contient pas de terminal xterm";
      tab.setAttribute("data-e2e-retry-tab", "1");
      xterm.setAttribute("data-e2e-retry-xterm", "old");
      const button = Array.from(screen.querySelectorAll("button"))
        .find((b) => b.textContent?.trim() === "Réessayer");
      if (!(button instanceof HTMLElement)) return "écran d échec sans bouton « Réessayer »";
      button.click();
      return "ok";
    }, LABEL);
    if (marked !== "ok") {
      throw new Error(`l écran d échec du terminal ne propose pas de réessai : ${marked}`);
    }
    await browser.waitUntil(async () => await browser.execute(() => {
      const tab = document.querySelector("[data-e2e-retry-tab]");
      const xterm = tab?.querySelector(".xterm");
      return !!xterm && xterm.getAttribute("data-e2e-retry-xterm") !== "old";
    }), {
      timeout: 15_000,
      timeoutMsg: "« Réessayer » n a pas relancé la connexion (le terminal xterm n a jamais été recréé)",
    });

    console.log("Session persistante : OK (réglage atteignable, enregistré, relu ; connect_terminal accepte sessionKey).");
    console.log("Réessai de session : OK (échec de connexion, « Réessayer » relance vraiment la connexion).");
  } finally {
    const cleanup = await browser.execute(async (id) => {
      try {
        await window.__TAURI_INTERNALS__.invoke("delete_host", { hostId: id });
        return "ok";
      } catch (e) {
        return String(e);
      }
    }, hostId.id);
    if (cleanup !== "ok") {
      throw new Error(`l hôte de test n a pas pu être supprimé, workspace pollué : ${cleanup}`);
    }
  }
}

/**
 * Le gestionnaire de sessions persistantes, atteignable depuis le menu d'un
 * hôte.
 *
 * Une session persistante survit à la fermeture de son onglet — c'est le but —
 * mais l'onglet emportait la seule clé que l'app connaissait, et la session
 * tournait ensuite hors de portée de l'interface. Ce scénario vérifie la
 * partie que le test d'intégration ne voit pas : que l'entrée existe, que la
 * modale s'ouvre, et que `list_persistent_sessions` répond pour de vrai.
 *
 * L'hôte de test vise 127.0.0.1:1, donc la connexion est refusée tout de
 * suite : ce qu'on attend est une **erreur de connexion**, pas une commande
 * inconnue ni un argument mal nommé — c'est ce dernier point qui ferait passer
 * une commande jamais enregistrée pour une simple panne réseau.
 */
/** L'accueil (tranche 3 de la refonte) : le logo l'ouvre, la page se rend
 * avec les données réelles, et l'import de `~/.ssh/config` répond — une liste,
 * vide ou non, selon la machine, jamais une erreur. La fenêtre d'import se
 * rend dans la vraie webview, puis se referme sans rien écrire. */
async function runHomeScenario(browser) {
  await browser.execute(() => document.querySelector("[data-home-button]")?.click());
  await browser.waitUntil(async () => await browser.execute(() => !!document.querySelector("[data-home-page]")),
    { timeout: 5_000, timeoutMsg: "le logo n a pas ouvert l accueil" });
  const variant = await browser.execute(() => document.querySelector("[data-home-page]")?.getAttribute("data-home-page"));

  const preview = await browser.execute(async () => {
    try {
      const hosts = await window.__TAURI_INTERNALS__.invoke("preview_ssh_config_import", { path: null });
      return { ok: Array.isArray(hosts), count: Array.isArray(hosts) ? hosts.length : -1 };
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  });
  if (!preview.ok) throw new Error(`preview_ssh_config_import : ${JSON.stringify(preview)}`);

  // La fenêtre d'import : depuis l'accueil au premier lancement, depuis le
  // menu « Ajouter… » du panneau Hôtes sinon — les deux ouvrent « Importer
  // des hôtes » sur `~/.ssh/config`.
  if (variant === "first-launch") {
    await browser.execute(() => document.querySelector("[data-welcome-choice='ssh-config'] button")?.click());
  } else {
    await openImportSource(browser, "sshConfig");
  }
  await browser.waitUntil(async () => await browser.execute(() => {
    const source = document.querySelector("[data-import-source='sshConfig'][aria-checked='true'] [data-import-status]");
    return !!source && source.textContent !== "Lecture…";
  }), { timeout: 10_000, timeoutMsg: "la fenêtre d import ne s est pas ouverte sur ~/.ssh/config, ou ne l a pas lu" });
  await closeImportDialog(browser);

  // Quitter l'accueil pour les scénarios suivants : choisir un onglet le
  // referme (sans onglet, il reste l'écran par défaut, comme avant).
  await browser.execute(() => document.querySelector("[data-tab-id]")?.click());
  console.log(`Accueil : OK (ouvert par le logo, variante « ${variant} », ~/.ssh/config lu : ${preview.count} hôte(s), fenêtre d'import ouverte puis refermée).`);
}

async function runSessionManagerScenario(browser) {
  const LABEL = `e2e-sessions-${Date.now()}`;

  // Créé **par le formulaire** : le workspace n'est relu qu'au montage de
  // l'app, donc un hôte écrit par `invoke` direct n'apparaîtrait dans aucun
  // panneau et la partie interface de ce scénario se contenterait de passer.
  await browser.execute(() => {
    const btn = Array.from(document.querySelectorAll("aside nav button"))
      .find((b) => b.getAttribute("data-sidebar-button") === "hosts");
    if (btn instanceof HTMLElement) btn.click();
  });
  await clickButtonByText(browser, "Ajouter…");
  await clickButtonByText(browser, "Nouvel hôte");
  await setFieldByLabel(browser, "Nom", LABEL);
  await setFieldByLabel(browser, "Adresse", "127.0.0.1");
  await setFieldByLabel(browser, "Port", "1");
  await setFieldByLabel(browser, "Utilisateur", "e2e");
  await clickButtonByText(browser, "Enregistrer");

  let hostId = null;
  await browser.waitUntil(async () => {
    const found = await browser.execute(async (label) => {
      try {
        const ws = await window.__TAURI_INTERNALS__.invoke("get_workspace");
        return ws.hosts.find((h) => h.label === label)?.id ?? null;
      } catch {
        return null;
      }
    }, LABEL);
    if (found) hostId = found;
    return !!found;
  }, { timeout: 10_000, timeoutMsg: "l hôte de test n a pas été enregistré" });

  try {
    // L'entrée de menu, la modale, et la commande derrière.
    await browser.execute((label) => {
      const row = Array.from(document.querySelectorAll("aside div"))
        .find((el) => el.textContent?.trim().startsWith(label));
      const menu = row?.querySelector('button[title="Options"]');
      if (menu instanceof HTMLElement) menu.click();
    }, LABEL);

    await browser.waitUntil(async () => await browser.execute(() =>
      Array.from(document.querySelectorAll("button")).some((b) => b.textContent?.trim() === "Sessions persistantes")
    ), { timeout: 5_000, timeoutMsg: "le menu de l hôte n offre pas « Sessions persistantes »" });
    await clickButtonByText(browser, "Sessions persistantes");

    await browser.waitUntil(async () => await browser.execute(() =>
      Array.from(document.querySelectorAll("p")).some((p) => (p.textContent || "").startsWith("Sessions persistantes —"))
    ), { timeout: 5_000, timeoutMsg: "la modale des sessions ne s est pas ouverte" });

    // La commande de partage ne dépend d'aucune session vivante : elle se
    // compose à partir de l'hôte et d'un nom. C'est donc la partie du partage
    // qu'un hôte injoignable permet quand même de vérifier — et la seule chose
    // que l'app puisse offrir, puisqu'elle n'invite personne : rejoindre une
    // session suppose déjà un accès SSH.
    const shared = await browser.execute(async (id) => {
      try {
        return { ok: await window.__TAURI_INTERNALS__.invoke("persistent_session_share_command", {
          hostId: id, sessionKey: "guiterm-e2e-exemple",
        }) };
      } catch (e) {
        return { err: String(e) };
      }
    }, hostId);
    if (shared.err) throw new Error(`persistent_session_share_command a échoué : ${shared.err}`);
    for (const expected of ["ssh ", "-t ", "attach-session -r", "guiterm-e2e-exemple", "e2e@127.0.0.1"]) {
      if (!shared.ok.includes(expected)) {
        throw new Error(`la commande de partage ne contient pas ${expected} : ${shared.ok}`);
      }
    }

    // 127.0.0.1:1 refuse : la modale doit finir sur une **erreur**, pas rester
    // à « Interrogation en cours… ». Et surtout pas sur un message de commande
    // inconnue ou d'argument mal nommé, qui ferait passer une commande jamais
    // enregistrée pour une simple panne réseau.
    const shown = await browser.waitUntil(async () => {
      const text = await browser.execute(() => {
        const paragraphs = Array.from(document.querySelectorAll("p")).map((p) => p.textContent || "");
        if (paragraphs.some((t) => t.includes("Interrogation en cours"))) return null;
        return paragraphs.find((t) => t.includes("127.0.0.1") || /erreur|error|refus/i.test(t)) ?? null;
      });
      return text || false;
    }, { timeout: 20_000, timeoutMsg: "la modale n a jamais rendu de verdict pour un hôte injoignable" });

    if (/unknown command|not allowed|invalid args|missing required key/i.test(shown)) {
      throw new Error(`list_persistent_sessions n est pas joignable : ${shown}`);
    }

    await clickButtonByText(browser, "Fermer");
    console.log("Gestionnaire de sessions : OK (entrée de menu, modale ouverte, list_persistent_sessions répond, commande de partage composée).");
  } finally {
    const cleanup = await browser.execute(async (id) => {
      try {
        await window.__TAURI_INTERNALS__.invoke("delete_host", { hostId: id });
        return "ok";
      } catch (e) {
        return String(e);
      }
    }, hostId);
    if (cleanup !== "ok") {
      throw new Error(`l hôte de test n a pas pu être supprimé, workspace pollué : ${cleanup}`);
    }
  }
}

/**
 * Le réglage « reprendre seules les sessions persistantes au lancement ».
 *
 * Ce qu'il change ne se vérifie qu'au **prochain** démarrage, ce qu'un scénario
 * ne peut pas provoquer. Ce qui est vérifiable ici, et qui est le vrai risque,
 * c'est le câblage : que la case existe, qu'elle soit branchée sur la bonne
 * préférence, et que le choix soit réellement écrit. `restoredTabStatus` couvre
 * la décision elle-même en test unitaire.
 *
 * La case est conditionnée à « Restaurer les onglets au démarrage » : ce
 * scénario tourne contre les vraies préférences du profil, donc il lit l'état
 * en place, l'ajuste si besoin, et le remet comme il l'a trouvé.
 */
async function runResumeOnLaunchScenario(browser) {
  const LABEL = "Reprendre seules les sessions persistantes";
  const PARENT = "Restaurer les onglets au démarrage";

  const readPrefs = () => browser.execute(() => {
    try {
      return JSON.parse(localStorage.getItem("gui-termius-prefs") || "{}");
    } catch {
      return {};
    }
  });

  const setToggle = (label, value) => browser.execute((text, next) => {
    const row = Array.from(document.querySelectorAll("label"))
      .find((l) => l.querySelector("span")?.textContent?.trim() === text);
    const box = row?.querySelector('input[type="checkbox"]');
    if (!(box instanceof HTMLInputElement)) return { found: false };
    if (box.checked !== next) box.click();
    return { found: true, checked: box.checked };
  }, label, value);

  await browser.execute(() => {
    const btn = Array.from(document.querySelectorAll("aside nav button"))
      .find((b) => (b.getAttribute("title") || "").split(" — ")[0] === "Paramètres");
    if (btn instanceof HTMLElement) btn.click();
  });
  // Les catégories du panneau sont des boutons à icône : leur libellé est dans
  // `title`, pas dans le texte.
  await browser.execute(() => {
    const tab = Array.from(document.querySelectorAll("nav button"))
      .find((b) => (b.getAttribute("title") || "") === "Général");
    if (tab instanceof HTMLElement) tab.click();
  });
  await browser.waitUntil(async () => await browser.execute((text) =>
    Array.from(document.querySelectorAll("label")).some((l) => l.querySelector("span")?.textContent?.trim() === text),
  PARENT), { timeout: 10_000, timeoutMsg: "la section « Session » des paramètres ne s est pas affichée" });

  const before = await readPrefs();
  const parentWasOn = before.restoreTabsOnLaunch !== false;
  if (!parentWasOn) {
    const parent = await setToggle(PARENT, true);
    if (!parent.found) throw new Error(`la case « ${PARENT} » est introuvable`);
  }

  try {
    // La case n'apparaît que sous son parent activé — c'est le sous-réglage
    // d'un réglage, et l'afficher seul n'aurait aucun sens.
    await browser.waitUntil(async () => await browser.execute((text) =>
      Array.from(document.querySelectorAll("label")).some((l) => l.querySelector("span")?.textContent?.trim() === text),
    LABEL), { timeout: 5_000, timeoutMsg: `la case « ${LABEL} » n apparaît pas sous « ${PARENT} »` });

    const wanted = before.resumePersistentTabsOnLaunch !== true;
    const toggled = await setToggle(LABEL, wanted);
    if (!toggled.found) throw new Error(`la case « ${LABEL} » est introuvable`);

    await browser.waitUntil(async () => {
      const prefs = await readPrefs();
      return prefs.resumePersistentTabsOnLaunch === wanted;
    }, { timeout: 5_000, timeoutMsg: "le choix n a pas été persisté dans les préférences" });

    // La barre d'état tmux : même section, pas de parent, et son réglage vaut
    // pour les sessions déjà ouvertes puisqu'il est réappliqué à chaque
    // rattachement.
    const statusWanted = before.tmuxHideStatusBar === false;
    const status = await setToggle("Masquer la barre d'état tmux", statusWanted);
    if (!status.found) throw new Error("la case « Masquer la barre d'état tmux » est introuvable");
    await browser.waitUntil(async () => {
      const prefs = await readPrefs();
      return prefs.tmuxHideStatusBar === statusWanted;
    }, { timeout: 5_000, timeoutMsg: "le réglage de la barre d'état tmux n a pas été persisté" });
    await setToggle("Masquer la barre d'état tmux", before.tmuxHideStatusBar !== false);

    console.log("Reprise au lancement : OK (cases présentes et branchées, choix persistés).");
  } finally {
    // Remettre les préférences du profil comme elles étaient — ce scénario
    // tourne contre les vraies.
    await setToggle(LABEL, before.resumePersistentTabsOnLaunch === true);
    if (!parentWasOn) await setToggle(PARENT, false);
  }
}

/**
 * The GuiVault panel is reachable from the sidebar and its status command
 * answers over IPC.
 *
 * Same MongoDB-class concern as the other panel scenarios: a registered
 * backend with no way in from the UI. `guivault_status` is read-only (it
 * reports what `guivault.json` and the local vault hold, creating nothing),
 * so this is safe against the real profile. On a machine with no account the
 * expected panel content is the connection form — that's the assertion, not
 * a live server.
 */
async function runGuiVaultPanelScenario(browser) {
  const status = await browser.execute(async () => {
    try {
      return await window.__TAURI_INTERNALS__.invoke("guivault_status");
    } catch (e) {
      return { __error: String(e) };
    }
  });
  if (!status || typeof status.configured !== "boolean" || !Array.isArray(status.vaults)) {
    throw new Error(`invoke("guivault_status") n'a pas répondu correctement via IPC : ${JSON.stringify(status)}`);
  }

  // The vault contents tree is built from `guivault_list_entities`, whose
  // rows must carry `parentId` (the tree) alongside `path` (flat lists). The
  // local scope is read-only and needs no account: it lists what the shown
  // workspace holds, so every row here must also be a host/group/key/… of the
  // workspace, with the same id — the two commands disagreeing is exactly the
  // "which workspace" bug class of 2026-09-17.
  const listed = await browser.execute(async () => {
    try {
      const [entities, workspace] = await Promise.all([
        window.__TAURI_INTERNALS__.invoke("guivault_list_entities", { scope: "local" }),
        window.__TAURI_INTERNALS__.invoke("get_workspace"),
      ]);
      const ids = new Set([
        ...workspace.hosts, ...workspace.groups, ...workspace.keychain, ...workspace.snippets, ...workspace.sqlConnections,
      ].map((e) => e.id));
      return {
        count: entities.length,
        shape: entities.every((e) => typeof e.id === "string" && typeof e.kind === "string" && typeof e.name === "string" && "parentId" in e && "vaultId" in e),
        known: entities.every((e) => ids.has(e.id)),
        expected: ids.size,
      };
    } catch (e) {
      return { __error: String(e) };
    }
  });
  if (!listed || listed.__error || !listed.shape || !listed.known || listed.count !== listed.expected) {
    throw new Error(`invoke("guivault_list_entities") ne décrit pas le workspace affiché : ${JSON.stringify(listed)}`);
  }

  await browser.execute(() => {
    const tab = Array.from(document.querySelectorAll("button"))
      .find((b) => (b.getAttribute("title") || "").startsWith("GuiVault"));
    if (tab instanceof HTMLElement) tab.click();
  });
  await browser.waitUntil(async () => await browser.execute(() => {
    const panel = document.querySelector('[data-page="guivault"]');
    if (!panel) return false;
    const text = panel.textContent || "";
    // Not configured: the connect form. Configured: the account card or the
    // unlock form. Any of the three proves the panel mounted with content.
    return text.includes("Se connecter") || text.includes("Synchroniser") || text.includes("Déverrouiller");
  }), { timeout: 10_000, timeoutMsg: "la page GuiVault ne s est pas chargée (ni formulaire de connexion, ni compte)" });
  // Une page reste ouverte en onglet, au premier plan : la refermer rend la
  // main à l'onglet de travail que les scénarios suivants attendent.
  await closePageTab(browser, "GuiVault");
  console.log(`GuiVault : OK (guivault_status répond — ${status.configured ? "compte configuré" : "aucun compte"}, ${listed.count} entité(s) listée(s), page atteignable).`);

  // « Coller depuis GuiVault » : la commande répond sur l'IPC — la liste
  // (compte déverrouillé, sans aucune valeur dedans) ou l'erreur typée
  // « aucun compte / verrouillé » —, et le panneau s'ouvre au raccourci,
  // à droite, dans l'état qui correspond. Comme l'import cloud : passe avec
  // ou sans compte sur la machine, sans jamais toucher au profil.
  const browse = await browser.execute(async () => {
    try {
      const entries = await window.__TAURI_INTERNALS__.invoke("guivault_browse");
      return {
        count: entries.length,
        shape: entries.every((e) => typeof e.id === "string" && typeof e.vaultId === "string" && typeof e.kind === "string" && Array.isArray(e.fields)
          && e.fields.every((f) => typeof f.key === "string" && typeof f.label === "string" && typeof f.secret === "boolean" && !("value" in f))),
      };
    } catch (e) {
      return { __error: String(e) };
    }
  });
  const browseOk = browse.__error ? /compte GuiVault/.test(browse.__error) : browse.shape;
  if (!browseOk) throw new Error(`invoke("guivault_browse") : ${JSON.stringify(browse)}`);

  await browser.keys(["Control", "Shift", "g"]);
  await browser.waitUntil(async () => await browser.execute(() => {
    const panel = document.querySelector("[data-vault-browser]");
    if (!panel) return false;
    const text = panel.textContent || "";
    return text.includes("Aucun compte GuiVault") || text.includes("verrouillé") || text.includes("Lecture des vaults") || text.includes("Coller écrit dans") || text.includes("Aucun terminal actif");
  }), { timeout: 10_000, timeoutMsg: "le panneau « Coller depuis GuiVault » ne s est pas ouvert au raccourci" });
  await browser.keys(["Control", "Shift", "g"]);
  await browser.waitUntil(async () => await browser.execute(() => !document.querySelector("[data-vault-browser]")),
    { timeout: 5_000, timeoutMsg: "le panneau « Coller depuis GuiVault » ne se referme pas au raccourci" });
  console.log(`Coller depuis GuiVault : OK (${browse.__error ? "sans compte, erreur typée" : `${browse.count} item(s) listé(s), aucune valeur`}, panneau ouvert et refermé au raccourci).`);
}
