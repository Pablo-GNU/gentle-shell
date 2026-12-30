import { posix } from "node:path";
import { tokenizer, TokenType } from "@csstools/css-tokenizer";
import { parse, type DefaultTreeAdapterMap } from "parse5";
import { parseSrcset, stringifySrcset } from "srcset";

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
	let protectImages = false, protectStyleElements = false, protectStyleAttributes = false, protectInlineScripts = false;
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
		let last = 0, out = "", complete = true;
		let declarationStart = true, customProperty = false, valueDepth = 0, property = "";
		const stream = tokenizer({ css: source }, { onParseError: () => { complete = false; } });
		while (true) {
			const token = stream.nextToken();
			if (token[0] === TokenType.EOF) break;
			if (token[0] === TokenType.Whitespace || token[0] === TokenType.Comment) continue;
			// Nested values such as if(...; else: ...) can contain declaration separators.
			// Quoted url() consumes its closing parenthesis in the URL parser below.
			if (customProperty && (token[0] === TokenType.OpenParen || token[0] === TokenType.OpenSquare || token[0] === TokenType.OpenCurly ||
				(token[0] === TokenType.Function && token[4].value.toLowerCase() !== "url"))) {
				valueDepth++;
			} else if (valueDepth && (token[0] === TokenType.CloseParen || token[0] === TokenType.CloseSquare || token[0] === TokenType.CloseCurly)) {
				valueDepth--;
			} else if (!valueDepth && (token[0] === TokenType.OpenCurly || token[0] === TokenType.CloseCurly || token[0] === TokenType.Semicolon)) {
				declarationStart = true;
				customProperty = false;
				property = "";
			} else if (declarationStart) {
				property = token[0] === TokenType.Ident ? token[4].value.toLowerCase() : "";
				customProperty = property.startsWith("--");
				declarationStart = false;
			}
			// A variable may supply a URL resolved relative to its consuming stylesheet.
			if (posix.dirname(owner) !== posix.dirname(file) && token[0] === TokenType.Function && token[4].value.toLowerCase() === "var" &&
				property !== "color" && property !== "background-color") complete = false;
			if (token[0] === TokenType.AtKeyword && token[4].value.toLowerCase() === "import") complete = false;
			if (token[0] === TokenType.Function && /^(?:-webkit-)?image-set$/i.test(token[4].value)) complete = false;
			let url: string | undefined, end = token[3] + 1;
			if (token[0] === TokenType.URL) url = token[4].value;
			else if (token[0] === TokenType.Function && token[4].value.toLowerCase() === "url") {
				let value = stream.nextToken();
				while (value[0] === TokenType.Whitespace || value[0] === TokenType.Comment) value = stream.nextToken();
				if (value[0] !== TokenType.String) { complete = false; continue; }
				url = value[4].value;
				let close = stream.nextToken();
				while (close[0] === TokenType.Whitespace || close[0] === TokenType.Comment) close = stream.nextToken();
				if (close[0] !== TokenType.CloseParen) { complete = false; continue; }
				end = close[3] + 1;
			}
			if (url === undefined) continue;
			const normalized = normalizeUrl(url);
			// Relative custom-property URLs resolve at the consuming declaration, not here.
			if (customProperty && normalized && !/^(?:[a-z][a-z\d+.-]*:|\/|#)/i.test(normalized)) {
				if (owner !== file) complete = false;
				continue;
			}
			const uri = await image(owner, normalized);
			let replacement = uri;
			if (!replacement && owner !== file && normalized && !/^(?:[a-z][a-z\d+.-]*:|\/|#)/i.test(normalized)) {
				const path = relative(owner, normalized);
				if (!path || protectImages || /%2f/i.test(normalized.split(/[?#]/, 1)[0])) { complete = false; continue; }
				const rel = posix.relative(posix.dirname(file), path);
				const suffix = normalized.slice(normalized.search(/[?#]/) < 0 ? normalized.length : normalized.search(/[?#]/));
				replacement = rel.split("/").map((part) => part === ".." ? part : encodeURIComponent(part)).join("/") + suffix;
			}
			if (!replacement) continue;
			const safe = replacement.replace(/[\\'\n\r\f<>]/g, (char) => `\\${char.codePointAt(0)!.toString(16)} `);
			const text = `url('${safe}')`;
			if (!uri) {
				const cost = Math.max(0, Buffer.byteLength(text) - Buffer.byteLength(source.slice(token[2], end)));
				if (cost > remaining || cost > work) { complete = false; continue; }
				remaining -= cost; work -= cost;
			}
			out += source.slice(last, token[2]) + text;
			last = end;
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
			if (sources && (!sources.includes("'unsafe-inline'") || sources.some((value) => /^'(?:nonce-|sha256-|sha384-|sha512-)/.test(value)))) { inspector = externalInspector; protectInlineScripts = true; }
		}
	}
	const edits: Array<{ start: number; end: number; text: string }> = [];
	let inserted = false, listening = false;
	// No page content or URL is interpolated into this listener. Delay early failures until
	// load, when the parent has registered the frame; late async failures report immediately.
	const scriptNotice = `<script>(()=>{let failed=false,loaded=false,sent=false;function report(){if(failed&&loaded&&!sent){sent=true;window.parent.postMessage({type:"gd:script-load-failed"},"*")}}window.addEventListener("error",e=>{const t=e.target;if(!t||t.localName!=="script")return;const s=(t.getAttribute("src")||"").trim().replace(/[\\t\\n\\r]/g,"");if(!s||/^(?:[a-z][a-z\\d+.-]*:|\\/\\/|#|\\?)/i.test(s))return;failed=true;report()},true);window.addEventListener("load",()=>{loaded=true;report()},{once:true})})()</script>`;
	for (const node of nodes) {
		const location = node.sourceCodeLocation;
		if (node.namespaceURI !== "http://www.w3.org/1999/xhtml" || !location?.startTag) continue;
		if (!inserted && node.tagName === "body" && location.endTag) {
			edits.push({ start: location.endTag.startOffset, end: location.endTag.startOffset, text: inspector });
			inserted = true;
		}
		const attr = (name: string) => node.attrs.find((entry) => entry.name === name);
		if (!listening && !protectInlineScripts && node.tagName === "script" && attr("src")) {
			const src = normalizeUrl(attr("src")!.value);
			const cost = Buffer.byteLength(scriptNotice);
			if (src && !/^(?:[a-z][a-z\d+.-]*:|\/\/|#|\?)/i.test(src) && cost <= remaining && cost <= work) {
				edits.push({ start: location.startTag.startOffset, end: location.startTag.startOffset, text: scriptNotice });
				remaining -= cost; work -= cost; listening = true;
			}
		}
		if (node.tagName === "style" && location.endTag && !protectStyleElements) {
			const start = location.startTag.endOffset, end = location.endTag.startOffset;
			const source = html.slice(start, end);
			const rewritten = (await css(source, file)).text;
			if (source !== rewritten) edits.push({ start, end, text: rewritten });
		}
		if (node.tagName === "link" && !protectStyleElements) {
			const rel = attr("rel"), href = attr("href"), type = attr("type");
			if (rel?.value.toLowerCase() !== "stylesheet" || !href || (type && type.value.trim().toLowerCase() !== "text/css") || node.attrs.some((entry) => !["rel", "href", "media", "type", "id", "class"].includes(entry.name) && !entry.name.startsWith("data-"))) continue;
			const retained = node.attrs.filter((entry) => ["media", "id", "class"].includes(entry.name) || entry.name.startsWith("data-"));
			if (retained.some((entry) => !location.attrs?.[entry.name])) continue;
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
			const attributes = retained.map((entry) => {
				const span = location.attrs![entry.name];
				return " " + html.slice(span.startOffset, span.endOffset);
			}).join("");
			edits.push({ start: location.startTag.startOffset, end: location.startTag.endOffset, text: `<style${attributes}>${rewritten.text}</style>` });
			continue;
		}
		if (node.tagName === "img") {
			const src = attr("src"), sourceLocation = location.attrs?.src;
			const uri = src && sourceLocation ? await image(file, src.value) : undefined;
			if (uri && src && sourceLocation) {
				let text = `src="${uri}"`;
				if (!attr("alt") && !attr("data-gd-image-name")) {
					const name = src.value.split(/[?#]/, 1)[0].split("/").pop() || "";
					const metadata = ` data-gd-image-name="${name.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;")}"`;
					const cost = Buffer.byteLength(metadata);
					if (cost <= remaining && cost <= work) {
						remaining -= cost;
						work -= cost;
						text += metadata;
					}
				}
				edits.push({ start: sourceLocation.startOffset, end: sourceLocation.endOffset, text });
			}
		}
		const srcset = attr("srcset"), srcsetLocation = location.attrs?.srcset;
		if (srcset && srcsetLocation && !protectImages && (node.tagName === "img" || (node.tagName === "source" && "tagName" in node.parentNode! && node.parentNode.tagName === "picture"))) {
			try {
				// srcset strips line breaks; HTML treats them as descriptor separators.
				const candidates = parseSrcset(srcset.value.replace(/[\t\n\f\r]/g, " "), { strict: true });
				if (candidates.some((candidate) => candidate.width !== undefined) && candidates.some((candidate) => candidate.width === undefined)) throw new Error("mixed srcset descriptors");
				// The library is forgiving about unmatched input even in strict mode. Verify
				// that every character belongs to a candidate before rewriting any of it.
				let rest = srcset.value.trim();
				for (let index = 0; index < candidates.length; index++) {
					const candidate = candidates[index];
					if (!rest.startsWith(candidate.url)) throw new Error("unparsed srcset");
					rest = rest.slice(candidate.url.length);
					const descriptor = candidate.width !== undefined ? "w" : candidate.density !== undefined ? "x" : "";
					if (descriptor) {
						const match = /^[\t\n\f\r ]+([^\t\n\f\r ,]+)/.exec(rest);
						if (!match || !match[1].endsWith(descriptor) || Number(match[1].slice(0, -1)) !== (candidate.width ?? candidate.density)) throw new Error("unparsed descriptor");
						rest = rest.slice(match[0].length);
					}
					const separator = index + 1 < candidates.length ? /^[\t\n\f\r ]*,[\t\n\f\r ]*/ : /^[\t\n\f\r ]*$/;
					const match = separator.exec(rest);
					if (!match) throw new Error("unparsed separator");
					rest = rest.slice(match[0].length);
				}
				if (rest || candidates.length === 0) throw new Error("unparsed srcset");
				const checkpoint = remaining;
				let changed = false;
				const rewritten = [];
				for (const candidate of candidates) {
					const uri = await image(file, candidate.url);
					changed ||= Boolean(uri);
					rewritten.push({ ...candidate, url: uri ?? candidate.url });
				}
				if (changed) {
					const value = stringifySrcset(rewritten, { strict: true });
					const safe = value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");
					const cost = Math.max(0, Buffer.byteLength(safe) - Buffer.byteLength(value)) + 16 * candidates.length;
					if (cost > remaining || cost > work) remaining = checkpoint;
					else {
						remaining -= cost; work -= cost;
						edits.push({ start: srcsetLocation.startOffset, end: srcsetLocation.endOffset, text: `srcset="${safe}"` });
					}
				}
			} catch { /* Leave malformed or unsupported srcset untouched. */ }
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
