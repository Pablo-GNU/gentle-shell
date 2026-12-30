import { posix } from "node:path";
import { parse, type DefaultTreeAdapterMap } from "parse5";

/** Rewrite only local references; callers enforce containment, types and read budgets. */
export async function embedArtboardAssets(
	html: string,
	file: string,
	read: (file: string, kind: "css" | "image", maxBytes: number) => Promise<{ data: Buffer; type: string } | undefined>,
	inspector: string,
	budget: number,
	externalInspector: string,
): Promise<string> {
	let remaining = budget, work = budget;
	let protectImages = false, protectStyleElements = false, protectStyleAttributes = false;
	const failedSheets = new Set<string>();
	function normalizeUrl(url: string): string {
		let start = 0, end = url.length;
		while (start < end && url.charCodeAt(start) <= 0x20) start++;
		while (end > start && url.charCodeAt(end - 1) <= 0x20) end--;
		return url.slice(start, end).replace(/[\t\n\r]/g, "");
	}
	function relative(owner: string, url: string): string | undefined {
		if (!url || /^(?:[a-z][a-z\d+.-]*:|\/|#|\?)/i.test(url) || /[\\\u0000-\u001f]/.test(url)) return;
		let path: string;
		try { path = decodeURIComponent(url.split(/[?#]/, 1)[0]); } catch { return; }
		if (!path || /[\\:\u0000-\u001f]/.test(path)) return;
		const resolved = posix.normalize(posix.join(posix.dirname(owner), path));
		if (resolved === ".." || resolved.startsWith("../") || resolved.startsWith("/")) return;
		if (resolved.split("/").some((part) => !part || part.startsWith("."))) return;
		return resolved;
	}
	async function image(owner: string, url: string): Promise<string | undefined> {
		if (protectImages) return;
		url = normalizeUrl(url);
		const path = relative(owner, url);
		if (!path) return;
		const asset = await read(path, "image", Math.max(0, Math.floor((remaining - 32) * 3 / 4)));
		if (!asset) return;
		let fragment = "";
		if (url.includes("#")) {
			try { fragment = `#${encodeURIComponent(decodeURIComponent(url.slice(url.indexOf("#") + 1))).replaceAll("'", "%27")}`; } catch { return; }
		}
		const cost = 4 * Math.ceil(asset.data.length / 3) + asset.type.length + fragment.length + 32;
		if (cost > remaining || cost > work) return;
		remaining -= cost;
		work -= cost;
		return `data:${asset.type};base64,${asset.data.toString("base64")}${fragment}`;
	}
	async function css(source: string, owner: string): Promise<{ text: string; complete: boolean }> {
		let i = 0, last = 0, out = "", complete = true;
		while (i < source.length) {
			if (source.startsWith("/*", i)) {
				const end = source.indexOf("*/", i + 2);
				if (end < 0) { complete = false; break; }
				i = end + 2; continue;
			}
			if (source[i] === '"' || source[i] === "'") {
				const quote = source[i++];
				while (i < source.length && source[i] !== quote) { if (source[i] === "\\") i++; i++; }
				if (i >= source.length) { complete = false; break; }
				i++; continue;
			}
			if (source[i] === "\\") complete = false;
			if ((i === 0 || !/[-\w\\]/.test(source[i - 1])) && /^(?:-webkit-)?image-set\(/i.test(source.slice(i, i + 18))) complete = false;
			if (source.slice(i, i + 7).toLowerCase() === "@import" && !/[\w-]/.test(source[i + 7] ?? "")) complete = false;
			if (source.slice(i, i + 4).toLowerCase() !== "url(" || (i > 0 && /[-\w\\]/.test(source[i - 1]))) { i++; continue; }
			const start = i; i += 4;
			while (/\s/.test(source[i] ?? "")) i++;
			const quote = source[i] === '"' || source[i] === "'" ? source[i++] : "";
			const begin = i;
			let escaped = false;
			while (i < source.length && (quote ? source[i] !== quote : source[i] !== ")" && !/\s/.test(source[i]))) {
				if (source[i] === "\\") { escaped = true; i++; }
				i++;
			}
			const url = source.slice(begin, i);
			if (quote && source[i] === quote) i++;
			else if (quote) { complete = false; break; }
			while (/\s/.test(source[i] ?? "")) i++;
			if (source[i] !== ")") { complete = false; continue; }
			i++;
			if (escaped) { complete = false; continue; }
			const uri = await image(owner, url);
			if (uri) { out += source.slice(last, start) + `url('${uri}')`; last = i; }
			else if (!/^(?:[a-z][a-z\d+.-]*:|\/)/i.test(url)) complete = false;
		}
		return { text: out + source.slice(last), complete };
	}
	const document = parse(html, { sourceCodeLocationInfo: true, scriptingEnabled: true });
	const nodes: DefaultTreeAdapterMap["element"][] = [];
	const stack: DefaultTreeAdapterMap["childNode"][] = [...document.childNodes];
	while (stack.length) {
		const node = stack.pop()!;
		if ("tagName" in node) nodes.push(node);
		if ("childNodes" in node) for (const child of node.childNodes) stack.push(child);
	}
	nodes.sort((a, b) => (a.sourceCodeLocation?.startOffset ?? -1) - (b.sourceCodeLocation?.startOffset ?? -1));
	for (const node of nodes) {
		if (node.tagName !== "meta" || node.namespaceURI !== "http://www.w3.org/1999/xhtml" || !("tagName" in node.parentNode!) || node.parentNode.tagName !== "head") continue;
		const attr = (name: string) => node.attrs.find((entry) => entry.name === name)?.value;
		if (attr("http-equiv")?.toLowerCase() !== "content-security-policy") continue;
		for (const policy of (attr("content") ?? "").split(",")) {
			const directives = new Map<string, string[]>();
			for (const part of policy.split(";")) {
				const [name, ...values] = part.trim().toLowerCase().split(/\s+/);
				if (name && !directives.has(name)) directives.set(name, values);
			}
			protectImages ||= directives.has("img-src") || directives.has("default-src");
			protectStyleElements ||= directives.has("style-src-elem") || directives.has("style-src") || directives.has("default-src");
			protectStyleAttributes ||= directives.has("style-src-attr") || directives.has("style-src") || directives.has("default-src");
			const sources = directives.get("script-src-elem") ?? directives.get("script-src") ?? directives.get("default-src");
			if (sources && (!sources.includes("'unsafe-inline'") || sources.some((value) => /^'(?:nonce-|sha256-|sha384-|sha512-)/.test(value)))) inspector = externalInspector;
		}
	}
	const edits: Array<{ start: number; end: number; text: string }> = [];
	let inserted = false;
	for (const node of nodes) {
		const location = node.sourceCodeLocation;
		if (node.namespaceURI !== "http://www.w3.org/1999/xhtml" || !location?.startTag) continue;
		if (!inserted && node.tagName === "body" && location.endTag) {
			edits.push({ start: location.endTag.startOffset, end: location.endTag.startOffset, text: inspector });
			inserted = true;
		}
		const attr = (name: string) => node.attrs.find((entry) => entry.name === name);
		if (node.tagName === "style" && location.endTag && !protectStyleElements) {
			const start = location.startTag.endOffset, end = location.endTag.startOffset;
			const source = html.slice(start, end);
			const rewritten = (await css(source, file)).text;
			if (source !== rewritten) edits.push({ start, end, text: rewritten });
		}
		if (node.tagName === "link" && !protectStyleElements) {
			const rel = attr("rel"), href = attr("href"), media = attr("media"), type = attr("type");
			if (rel?.value.toLowerCase() !== "stylesheet" || !href || (type && type.value.trim().toLowerCase() !== "text/css") || node.attrs.some((entry) => !["rel", "href", "media", "type"].includes(entry.name))) continue;
			const path = relative(file, normalizeUrl(href.value));
			if (!path || failedSheets.has(path)) continue;
			const sheet = await read(path, "css", Math.max(0, Math.min(remaining - 32, work)));
			if (!sheet) continue;
			work -= sheet.data.length;
			const encoding = sheet.data[0] === 255 && sheet.data[1] === 254 ? "utf-16le" : sheet.data[0] === 254 && sheet.data[1] === 255 ? "utf-16be" : "utf-8";
			const source = new TextDecoder(encoding).decode(sheet.data);
			if (/<\/style[\s/>]/i.test(source)) { failedSheets.add(path); continue; }
			const checkpoint = remaining;
			remaining -= Buffer.byteLength(source) + 32;
			if (remaining < 0) { remaining = checkpoint; continue; }
			const rewritten = await css(source, path!);
			if (!rewritten.complete) { failedSheets.add(path); remaining = checkpoint; continue; }
			const mediaLocation = location.attrs?.media;
			const mediaText = media && mediaLocation ? " " + html.slice(mediaLocation.startOffset, mediaLocation.endOffset) : "";
			edits.push({ start: location.startTag.startOffset, end: location.startTag.endOffset, text: `<style${mediaText}>${rewritten.text}</style>` });
			continue;
		}
		if (node.tagName === "img") {
			const src = attr("src"), sourceLocation = location.attrs?.src;
			const uri = src && sourceLocation ? await image(file, src.value) : undefined;
			if (uri && sourceLocation) edits.push({ start: sourceLocation.startOffset, end: sourceLocation.endOffset, text: `src="${uri}"` });
		}
		const style = attr("style"), styleLocation = location.attrs?.style;
		if (style && styleLocation && !protectStyleAttributes) {
			const value = (await css(style.value, file)).text;
			if (value !== style.value) {
				const original = html.slice(styleLocation.startOffset, styleLocation.endOffset);
				const quote = /=[\t\n\f\r ]*(['"])/.exec(original)?.[1] ?? '"';
				const safe = value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(quote, quote === '"' ? "&quot;" : "&#39;");
				edits.push({ start: styleLocation.startOffset, end: styleLocation.endOffset, text: `style=${quote}${safe}${quote}` });
			}
		}
	}
	edits.sort((a, b) => a.start - b.start);
	let out = "", last = 0;
	for (const edit of edits) {
		out += html.slice(last, edit.start) + edit.text;
		last = edit.end;
	}
	return out + html.slice(last) + (inserted ? "" : inspector);
}
