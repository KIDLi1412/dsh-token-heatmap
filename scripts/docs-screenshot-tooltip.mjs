// Capture the per-day cell tooltip from the RUNNING dsh web GUI.
//
// The panel only exists while a cell is hovered, so this drives a disposable
// headless browser over CDP, finds the busiest rendered day cell, moves the
// pointer onto it, waits for `.thm_tip`, prints its text (a check in itself) and
// saves a JPEG framed around the panel.
//
// Usage (the GUI gates on a signed cookie):
//   $env:NO_PROXY="127.0.0.1,localhost"
//   $env:THM_COOKIE = (node scripts/docs-screenshot-auth.mjs).Trim()
//   node scripts/docs-screenshot-tooltip.mjs
//
// Output: temp/shot-tooltip.jpg (gitignored). Copy it to docs/预览-* style assets
// with the same crop pipeline used for the other README shots.
//
// Optional env:
//   THM_CDP_PORT  debugging port (default 9333; the script launches a headless
//                 Chrome/Edge on it unless one is already listening)
//   THM_BASE      GUI origin (default http://127.0.0.1:3080)
//   THM_OUT       output path (default temp/shot-tooltip.jpg)
//   THM_DAY       hover this `YYYY-MM-DD` cell instead of the busiest day
//   THM_WIDTH/THM_HEIGHT  viewport (default 1440x800)
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const PORT = Number(process.env.THM_CDP_PORT ?? 9333);
const BASE = process.env.THM_BASE ?? "http://127.0.0.1:3080";
const OUT = process.env.THM_OUT ?? join("temp", "shot-tooltip.jpg");
const DAY = process.env.THM_DAY ?? "";
const WIDTH = Number(process.env.THM_WIDTH ?? 1440);
const HEIGHT = Number(process.env.THM_HEIGHT ?? 800);
const cookie = process.env.THM_COOKIE ?? "";
if (cookie === "") throw new Error("THM_COOKIE is required (see scripts/docs-screenshot-auth.mjs)");

/** A browser is already listening when /json/version answers. */
async function browserReady() {
	try {
		const response = await fetch(`http://127.0.0.1:${String(PORT)}/json/version`);
		return response.ok;
	} catch {
		return false;
	}
}

if (await browserReady() === false) {
	const browser = [
		"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
		"C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
		"C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
		"C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe"
	].find((candidate) => existsSync(candidate));
	if (browser === undefined) throw new Error("no Chrome/Edge found and no CDP endpoint on the port");
	mkdirSync(join(process.cwd(), "temp", "chrome-tooltip"), { recursive: true });
	const child = spawn(browser, [
		"--headless=new",
		`--remote-debugging-port=${String(PORT)}`,
		`--user-data-dir=${join(process.cwd(), "temp", "chrome-tooltip")}`,
		`--window-size=${String(WIDTH)},${String(HEIGHT)}`,
		"--lang=zh-CN",
		"--no-first-run",
		"--no-default-browser-check",
		"about:blank"
	], { detached: true, stdio: "ignore" });
	child.unref();
}

async function target() {
	for (let attempt = 0; attempt < 60; attempt += 1) {
		try {
			const response = await fetch(`http://127.0.0.1:${String(PORT)}/json/list`);
			const pages = await response.json();
			const page = pages.find((entry) => entry.type === "page");
			if (page !== undefined) return page;
		} catch { /* not up yet */ }
		await sleep(500);
	}
	throw new Error("CDP endpoint never came up");
}

const page = await target();
const socket = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
	socket.addEventListener("open", resolve, { once: true });
	socket.addEventListener("error", reject, { once: true });
});
let nextId = 0;
const pending = new Map();
socket.addEventListener("message", (event) => {
	const message = JSON.parse(typeof event.data === "string" ? event.data : event.data.toString());
	if (message.id === undefined) return;
	const entry = pending.get(message.id);
	if (entry === undefined) return;
	pending.delete(message.id);
	if (message.error !== undefined) entry.reject(new Error(`${entry.method}: ${JSON.stringify(message.error)}`));
	else entry.resolve(message.result);
});
const send = (method, params = {}) => {
	const id = (nextId += 1);
	return new Promise((resolve, reject) => {
		pending.set(id, { resolve, reject, method });
		socket.send(JSON.stringify({ id, method, params }));
	});
};
const evaluate = async (expression) => {
	const result = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
	if (result.exceptionDetails !== undefined) throw new Error(JSON.stringify(result.exceptionDetails));
	return result.result.value;
};
const waitFor = async (expression, label, timeoutMs = 45000) => {
	const started = Date.now();
	for (;;) {
		if (await evaluate(expression) === true) return;
		if (Date.now() - started > timeoutMs) throw new Error(`timeout waiting for ${label}`);
		await sleep(300);
	}
};

await send("Page.enable");
await send("Runtime.enable");
await send("Network.enable");
await send("Network.setExtraHTTPHeaders", { headers: { "accept-language": "zh-CN,zh;q=0.9", cookie } });
await send("Emulation.setDeviceMetricsOverride", { width: WIDTH, height: HEIGHT, deviceScaleFactor: 2, mobile: false });
await send("Page.navigate", { url: `${BASE}/` });
await waitFor("document.readyState === 'complete'", "document load");
await waitFor("document.querySelector('.thm_card') !== null", "heatmap card");
await sleep(1200);

// The busiest rendered day, or THM_DAY when asked for one.
const cell = await evaluate(`(() => {
	const wanted = ${JSON.stringify(DAY)};
	const parse = (label) => Number(((/· ([\\d,]+) tokens/.exec(label ?? "") ?? [])[1] ?? "0").replace(/,/g, ""));
	let best = null;
	let bestTokens = -1;
	for (const node of document.querySelectorAll(".thm_cell[data-day]")) {
		if (wanted !== "" && node.dataset.day !== wanted) continue;
		const tokens = parse(node.getAttribute("aria-label"));
		if (tokens > bestTokens) { bestTokens = tokens; best = node; }
	}
	if (best === null) return null;
	const box = best.getBoundingClientRect();
	return { key: best.dataset.day, tokens: bestTokens, x: box.x + box.width / 2, y: box.y + box.height / 2, label: best.getAttribute("aria-label") };
})()`);
if (cell === null) throw new Error("no day cell found (open the new-session screen on the year view)");
console.log("hovered cell:", JSON.stringify(cell));

await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: cell.x, y: cell.y, button: "none" });
await waitFor("document.querySelector('.thm_tip') !== null", "tooltip");
await sleep(400);

const tip = await evaluate(`(() => {
	const panel = document.querySelector(".thm_tip");
	const box = panel.getBoundingClientRect();
	const list = panel.querySelector(".thm_tipModels");
	return {
		text: panel.innerText,
		left: box.x, top: box.y, width: box.width, height: box.height,
		visibility: getComputedStyle(panel).visibility,
		models: list === null ? null : { clientHeight: list.clientHeight, scrollHeight: list.scrollHeight }
	};
})()`);
console.log("tooltip:", JSON.stringify(tip, null, 2));
if (tip.visibility !== "visible" || tip.width === 0) throw new Error("the tooltip never became visible");

// A viewport-relative clip (no captureBeyondViewport) keeps the fixed-position
// panel in place, so the crop can be framed around it.
const crop = await send("Page.captureScreenshot", {
	format: "jpeg",
	quality: 92,
	clip: {
		x: Math.max(0, tip.left - 40),
		y: Math.max(0, tip.top - 30),
		width: tip.width + 120,
		height: tip.height + 90,
		scale: 2
	}
});
mkdirSync(join(process.cwd(), "temp"), { recursive: true });
writeFileSync(OUT, Buffer.from(crop.data, "base64"));
console.log(`screenshot: ${OUT}`);

await send("Browser.close").catch(() => {});
