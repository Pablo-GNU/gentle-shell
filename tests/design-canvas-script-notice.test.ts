import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { embedArtboardAssets } from "../lib/design-artboard-assets.ts";
import { loadCanvas, structuredCopy } from "./support/design-canvas-dom.ts";

const html = '<html><head><script src="tabs.js"></script></head><body><script src="other.js"></script></body></html>';
const embed = (source: string) => embedArtboardAssets(source, "board.html", async () => undefined, '<script>inspector()</script>', 10000, '<script src="inspector.js"></script>');

test("local script errors are captured early, reported once without URLs, and do not report success", async () => {
	const output = await embed(html);
	const prefix = output.slice(0, output.indexOf('<script src="tabs.js">'));
	const code = /<script>([\s\S]*?)<\/script>/.exec(prefix)?.[1];
	assert.ok(code, "listener precedes the synchronous script");
	assert.ok(output.includes('<script src="tabs.js"></script>'));
	const run = (events: Array<{ type: string; target?: unknown }>) => {
		const listeners = new Map<string, Array<(event: any) => void>>();
		const posted: unknown[] = [];
		const window = { addEventListener(type: string, callback: (event: any) => void) { listeners.set(type, [...(listeners.get(type) ?? []), callback]); }, parent: { postMessage(message: unknown) { posted.push(structuredCopy(message)); } } };
		vm.runInNewContext(code, { window });
		for (const event of events) for (const listener of listeners.get(event.type) ?? []) listener(event);
		return posted;
	};
	const script = (src: string) => ({ localName: "script", getAttribute: () => src });
	assert.deepEqual(run([{ type: "load" }]), []);
	assert.deepEqual(run([{ type: "error", target: script("https://example.test/x.js") }, { type: "error", target: { localName: "img" } }, { type: "load" }]), []);
	assert.deepEqual(run([{ type: "error", target: script("tabs.js?secret=1") }, { type: "error", target: script("other.js") }, { type: "load" }, { type: "error", target: script("late.js") }]), [{ type: "gd:script-load-failed" }]);
	assert.deepEqual(run([{ type: "load" }, { type: "error", target: script("late.js") }]), [{ type: "gd:script-load-failed" }]);
});

test("a restrictive script CSP never receives the inline listener", async () => {
	const source = `<html><head><meta http-equiv="Content-Security-Policy" content="script-src 'self'"><script src="tabs.js"></script></head></html>`;
	const output = await embed(source);
	assert.ok(output.includes(source.slice(0, source.indexOf("</html>"))));
	assert.ok(!output.includes("gd:script-load-failed"));
});

test("only a known frame can show the localized script failure toast", async () => {
	const canvas = await loadCanvas();
	const toast = canvas.document.getElementById("gd-toast");
	canvas.message({}, { type: "gd:script-load-failed" });
	assert.equal(toast.textContent, "");
	canvas.message(canvas.boards[0].frame.contentWindow, { type: "gd:script-load-failed", url: "secret" });
	assert.equal(toast.textContent, "A local script failed to load; this artboard may not work as expected.");
	assert.equal(toast.hidden, false);
	assert.ok(toast.classList.contains("gd-error"));
});
