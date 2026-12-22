// SPDX-License-Identifier: Apache-2.0
/**
 * Parameter serialization (OpenAPI 3 `style`/`explode` for path, query,
 * header and cookie parameters) and request body encoding.
 */
import type { BodyDescriptor, OperationDescriptor, ParamDescriptor } from "./types.js";
import { UploadSource } from "./upload.js";
import { binarySize, bytesToBase64, canonicalJson, isBinary, isBlob, isNamedBinary, isRecord, REDACTED, utf8 } from "./util.js";
import { isJsonMedia } from "./classify.js";

/** Problem found while serializing an argument; becomes VALIDATION_FAILED. */
export class SerializationError extends Error {
  constructor(
    readonly parameter: string,
    readonly expected: string,
    readonly value: unknown,
  ) {
    super(`${parameter}: expected ${expected}`);
  }
}

function scalar(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value);
  if (value instanceof Date) return value.toISOString();
  return JSON.stringify(value) ?? "";
}

function enc(text: string): string {
  return encodeURIComponent(text);
}

function entries(value: Record<string, unknown>): Array<[string, unknown]> {
  return Object.entries(value).filter(([, v]) => v !== undefined && v !== null);
}

function present(value: unknown): boolean {
  return value !== undefined && value !== null;
}

/** One path parameter value, already percent-encoded (`simple`, `label`, `matrix`). */
export function serializePathParam(p: ParamDescriptor, value: unknown): string {
  const name = enc(p.wire);
  const style = p.style === "label" || p.style === "matrix" ? p.style : "simple";
  if (Array.isArray(value)) {
    const items = value.filter(present).map((v) => enc(scalar(v)));
    if (style === "label") return `.${items.join(p.explode ? "." : ",")}`;
    if (style === "matrix") return p.explode ? items.map((i) => `;${name}=${i}`).join("") : `;${name}=${items.join(",")}`;
    return items.join(",");
  }
  if (isRecord(value) && !(value instanceof Date)) {
    const pairs = entries(value).map(([k, v]) => [enc(k), enc(scalar(v))] as const);
    const exploded = pairs.map(([k, v]) => `${k}=${v}`);
    const flat = pairs.flat();
    if (style === "label") return p.explode ? `.${exploded.join(".")}` : `.${flat.join(",")}`;
    if (style === "matrix") return p.explode ? exploded.map((e) => `;${e}`).join("") : `;${name}=${flat.join(",")}`;
    return p.explode ? exploded.join(",") : flat.join(",");
  }
  const v = enc(scalar(value));
  if (style === "label") return `.${v}`;
  if (style === "matrix") return `;${name}=${v}`;
  return v;
}

function deepObjectPairs(prefix: string, value: unknown, out: string[], depth: number): void {
  if (depth > 16 || !present(value)) return;
  if (Array.isArray(value)) {
    for (const item of value) deepObjectPairs(prefix, item, out, depth + 1);
  } else if (isRecord(value) && !(value instanceof Date)) {
    for (const [k, v] of entries(value)) deepObjectPairs(`${prefix}[${enc(k)}]`, v, out, depth + 1);
  } else {
    out.push(`${prefix}=${enc(scalar(value))}`);
  }
}

/** Query string parts (`name=value`, encoded) for one query parameter. */
export function serializeQueryParam(p: ParamDescriptor, value: unknown): string[] {
  if (!present(value)) return [];
  const name = enc(p.wire);
  const delimiter = p.style === "space_delimited" ? "%20" : p.style === "pipe_delimited" ? "|" : ",";
  if (p.style === "deep_object" && isRecord(value) && !(value instanceof Date)) {
    const out: string[] = [];
    deepObjectPairs(name, value, out, 0);
    return out;
  }
  if (Array.isArray(value)) {
    const items = value.filter(present).map((v) => enc(scalar(v)));
    if (items.length === 0) return [];
    if (p.explode || p.style === "deep_object") return items.map((i) => `${name}=${i}`);
    return [`${name}=${items.join(delimiter)}`];
  }
  if (isRecord(value) && !(value instanceof Date)) {
    const pairs = entries(value).map(([k, v]) => [enc(k), enc(scalar(v))] as const);
    if (p.explode) return pairs.map(([k, v]) => `${k}=${v}`);
    return [`${name}=${pairs.flat().join(delimiter)}`];
  }
  return [`${name}=${enc(scalar(value))}`];
}

/** Header value for one header parameter (`simple` style, not encoded). */
export function serializeHeaderParam(p: ParamDescriptor, value: unknown): string {
  if (Array.isArray(value)) return value.filter(present).map(scalar).join(",");
  if (isRecord(value) && !(value instanceof Date)) {
    const pairs = entries(value).map(([k, v]) => [k, scalar(v)] as const);
    return p.explode ? pairs.map(([k, v]) => `${k}=${v}`).join(",") : pairs.flat().join(",");
  }
  return scalar(value);
}

/** RFC 6265 `cookie-octet`s. */
const COOKIE_OCTET = /^[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]$/;

/** A `cookie` style value as written; only characters a cookie cannot carry are percent-encoded. */
function cookieText(text: string): string {
  let out = "";
  for (const ch of text) out += COOKIE_OCTET.test(ch) ? ch : enc(ch);
  return out;
}

/** OpenAPI 3.2 `cookie` style: `n=v`, `n=v1,v2` or exploded `n=v1; n=v2` and `k=v; k2=v2`. */
function serializeCookieStyle(p: ParamDescriptor, value: unknown): string {
  if (Array.isArray(value)) {
    const items = value.filter(present).map((v) => cookieText(scalar(v)));
    if (p.explode && items.length > 0) return items.map((i) => `${p.wire}=${i}`).join("; ");
    return `${p.wire}=${items.join(",")}`;
  }
  if (isRecord(value) && !(value instanceof Date)) {
    const pairs = entries(value).map(([k, v]) => [cookieText(k), cookieText(scalar(v))] as const);
    if (p.explode && pairs.length > 0) return pairs.map(([k, v]) => `${k}=${v}`).join("; ");
    return `${p.wire}=${pairs.flat().join(",")}`;
  }
  return `${p.wire}=${cookieText(scalar(value))}`;
}

/** `name=value` for one cookie parameter (`form` style, values encoded; or `cookie` style). */
export function serializeCookieParam(p: ParamDescriptor, value: unknown): string {
  if (p.style === "cookie") return serializeCookieStyle(p, value);
  if (Array.isArray(value)) return `${p.wire}=${value.filter(present).map((v) => enc(scalar(v))).join(",")}`;
  if (isRecord(value) && !(value instanceof Date)) {
    return `${p.wire}=${entries(value)
      .flatMap(([k, v]) => [enc(k), enc(scalar(v))])
      .join(",")}`;
  }
  return `${p.wire}=${enc(scalar(value))}`;
}

/** An encoded request body. */
export interface EncodedBody {
  /** What fetch sends; null for no body. */
  body: BodyInit | null;
  /** Content-Type to set, or null (multipart: fetch sets the boundary). */
  contentType: string | null;
  /** JSON-friendly rendering for previews (binary summarised), redacted. */
  display: unknown;
  /** The same rendering before redaction (never shown). */
  raw: unknown;
  /** Bytes or text whose SHA-256 is the `content_hash` key. */
  hashMaterial: string | Uint8Array | null;
  /** A streamed body: `body` is then null and each attempt reads the source. */
  upload?: UploadSource;
}

/** The path of an {@link UploadSource} inside `value`, or null. */
function uploadPath(value: unknown, path: string, seen = new Set<object>()): string | null {
  if (value instanceof UploadSource) return path;
  if (value === null || typeof value !== "object" || isBinary(value) || value instanceof Date || seen.has(value)) return null;
  seen.add(value);
  for (const [k, v] of Object.entries(value)) {
    const found = uploadPath(v, Array.isArray(value) ? `${path}[${k}]` : `${path}.${k}`, seen);
    if (found !== null) return found;
  }
  return null;
}

const NO_BODY: EncodedBody = { body: null, contentType: null, display: null, raw: null, hashMaterial: null };

/** The body value before encoding: merged fields picked from the args, or
 * the whole `args[arg]`; wrapped in the rpc envelope when the operation
 * has one. `undefined` means no body. */
export function bodyValue(op: OperationDescriptor, args: Record<string, unknown>, paramNames: ReadonlySet<string>): unknown {
  let value: unknown;
  const body = op.body;
  if (body) {
    if (body.shape.kind === "merged") {
      const picked: Record<string, unknown> = Object.create(null);
      for (const field of body.shape.fields) {
        if (args[field] !== undefined) picked[field] = args[field];
      }
      value = Object.keys(picked).length > 0 || body.required || op.rpc ? picked : undefined;
    } else {
      value = args[body.shape.arg];
    }
  }
  if (op.rpc) {
    let params = value;
    if (!body) {
      const rest: Record<string, unknown> = Object.create(null);
      for (const [k, v] of Object.entries(args)) {
        if (!paramNames.has(k) && v !== undefined) rest[k] = v;
      }
      params = rest;
    }
    const envelope: Record<string, unknown> = { ...(op.rpc.constants ?? {}) };
    envelope[op.rpc.field] = op.rpc.value;
    envelope[op.rpc.paramsField] = params ?? {};
    return envelope;
  }
  return value;
}

function formPairs(value: unknown, parameter: string): Array<[string, string]> {
  if (!isRecord(value)) throw new SerializationError(parameter, "an object of form fields", value);
  const out: Array<[string, string]> = [];
  for (const [k, v] of entries(value)) {
    if (Array.isArray(v)) {
      for (const item of v) if (present(item)) out.push([k, scalar(item)]);
    } else {
      out.push([k, scalar(v)]);
    }
  }
  return out;
}

/** The JSON-like value whose text form fields carry: objects and arrays as
 * their parsed JSON, so that redaction can reach inside them. */
function structured(value: unknown): unknown {
  const text = scalar(value);
  return typeof value === "object" && !(value instanceof Date) && text !== "" ? (JSON.parse(text) as unknown) : text;
}

/** A form body before it is written, each field as the array of its values. */
function formValues(value: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = Object.create(null);
  for (const [k, v] of entries(value)) {
    const items = (Array.isArray(v) ? v.filter(present) : [v]).map(structured);
    if (items.length > 0) out[k] = items;
  }
  return out;
}

/** The rendering of {@link formValues} (redacted or not) as sent: each value
 * as its text, a repeated field as an array in sent order. */
function formDisplay(values: unknown): unknown {
  if (!isRecord(values)) return values;
  return Object.fromEntries(Object.entries(values).map(([k, v]) => {
    const items = Array.isArray(v) ? v.map(scalar) : v;
    return [k, Array.isArray(items) && items.length === 1 ? items[0] : items];
  }));
}

function toBlob(value: Uint8Array | ArrayBuffer | Blob, type: string): Blob {
  if (isBlob(value)) return type !== "" && value.type !== type ? value.slice(0, value.size, type) : value;
  const bytes = value instanceof ArrayBuffer ? new Uint8Array(value) : value;
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  return new Blob([copy], type ? { type } : {});
}

function binaryDisplay(value: Uint8Array | ArrayBuffer | Blob, mediaType: string): string {
  return `<${binarySize(value)} bytes${mediaType ? ` of ${mediaType}` : ""}>`;
}

/** One multipart part before it is written: a file (with `filename`), a
 * typed text part (a Blob without one) or a plain text field. */
interface FormPart {
  name: string;
  value: Blob | string;
  filename?: string;
  headers: ReadonlyArray<{ name: string; value: string }>;
}

function quotePart(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

/** A multipart/form-data body with each part's declared headers. */
function multipartBlob(parts: FormPart[], boundary: string): Blob {
  const chunks: BlobPart[] = [];
  for (const part of parts) {
    let head = `--${boundary}\r\nContent-Disposition: form-data; name="${quotePart(part.name)}"`;
    if (part.filename !== undefined) head += `; filename="${quotePart(part.filename)}"`;
    head += "\r\n";
    if (typeof part.value !== "string") head += `Content-Type: ${part.value.type || "application/octet-stream"}\r\n`;
    for (const header of part.headers) head += `${header.name}: ${header.value}\r\n`;
    chunks.push(`${head}\r\n`, part.value, "\r\n");
  }
  chunks.push(`--${boundary}--\r\n`);
  return new Blob(chunks);
}

/** The hash material of one multipart value: a file is its content, name and
 * type, as `{"$file": {"bytes", "name", "type"}}`, or `{"$bytes"}` without a
 * name and type. The part's fallback name (its field) is not part of it. */
async function fileMaterial(value: unknown): Promise<unknown> {
  if (Array.isArray(value)) return Promise.all(value.map(fileMaterial));
  const named = isNamedBinary(value);
  if (!named && !isBinary(value)) return value;
  const { data, filename, contentType } = named ? value : { data: value, filename: undefined, contentType: undefined };
  const bytes = isBlob(data) ? new Uint8Array(await data.arrayBuffer()) : data instanceof ArrayBuffer ? new Uint8Array(data) : data;
  const name = filename ?? (typeof File !== "undefined" && data instanceof File ? data.name : null);
  const type = contentType || (isBlob(data) && data.type) || null;
  return name === null && type === null ? bytes : { $file: { bytes: bytesToBase64(bytes), name, type } };
}

/** The material of a multipart body, for `content_hash` keys. */
async function multipartMaterial(value: Record<string, unknown>): Promise<string> {
  const out: Record<string, unknown> = Object.create(null);
  for (const [key, field] of Object.entries(value)) out[key] = await fileMaterial(field);
  return canonicalJson(out);
}

/** Encode `value` per the body descriptor. Throws `SerializationError` for
 * values the encoding cannot carry. With `hashed` false a multipart body has
 * no `hashMaterial`, so its files are not read for one. */
export async function encodeBody(
  descriptor: BodyDescriptor | null,
  value: unknown,
  redactDisplay: (display: unknown) => unknown,
  hashed = true,
): Promise<EncodedBody> {
  if (value === undefined) return NO_BODY;
  const encoding = descriptor?.encoding ?? "json";
  const mediaType = descriptor?.mediaType ?? "application/json";
  const parameter = "body";
  const nested = encoding === "bytes" && value instanceof UploadSource ? null : uploadPath(value, parameter);
  if (nested !== null) {
    throw new SerializationError(nested, "bytes, a Blob or a File: an UploadSource can only be the whole body of a binary request", "<upload>");
  }
  switch (encoding) {
    case "json": {
      let text: string | undefined;
      try {
        text = JSON.stringify(value);
      } catch {
        throw new SerializationError(parameter, "a JSON-serializable value", value);
      }
      if (text === undefined) throw new SerializationError(parameter, "a JSON-serializable value", value);
      const raw = JSON.parse(text) as unknown;
      return {
        body: text,
        contentType: mediaType,
        display: redactDisplay(raw),
        raw,
        hashMaterial: canonicalJson(JSON.parse(text) as unknown),
      };
    }
    case "form": {
      const text = new URLSearchParams(formPairs(value, parameter)).toString();
      // Redacted before objects become text, which would hide their fields from redaction.
      const values = formValues(value as Record<string, unknown>);
      return {
        body: text,
        contentType: mediaType,
        display: formDisplay(redactDisplay(values)),
        raw: formDisplay(values),
        hashMaterial: text,
      };
    }
    case "multipart": {
      if (!isRecord(value)) throw new SerializationError(parameter, "an object of multipart fields", value);
      const parts: FormPart[] = [];
      const display: Record<string, unknown> = Object.create(null);
      for (const [k, v] of entries(value)) {
        const items = Array.isArray(v) ? v.filter(present) : [v];
        const shown: unknown[] = [];
        const declaredPart = descriptor?.parts?.find((part) => part.name === k);
        const declared = declaredPart?.contentType;
        const declaredJson = declared !== undefined && isJsonMedia(declared.split(";")[0]!.trim().toLowerCase());
        const headers = declaredPart?.headers ?? [];
        for (const item of items) {
          if (isBinary(item) || isNamedBinary(item)) {
            const { data, filename, contentType } = isNamedBinary(item) ? item : { data: item, filename: undefined, contentType: undefined };
            if (contentType !== undefined && contentType !== "" && !validMediaType(contentType)) {
              throw new SerializationError(`${parameter}.${k}`, "a media type such as type/subtype or type/subtype; charset=utf-8", "<invalid media type>");
            }
            const own = contentType !== undefined && contentType !== "" ? contentType : isBlob(data) && data.type !== "" ? data.type : undefined;
            const blob = toBlob(data, own ?? declared ?? "");
            const name = filename ?? (typeof File !== "undefined" && data instanceof File ? data.name : k);
            parts.push({ name: k, value: blob, filename: name, headers });
            shown.push(binaryDisplay(data, blob.type));
          } else if (isRecord(item) && !(item instanceof Date)) {
            parts.push({ name: k, value: new Blob([JSON.stringify(item)], { type: declaredJson ? declared : "application/json" }), headers });
            shown.push(item);
          } else if (declared !== undefined) {
            parts.push({ name: k, value: new Blob([declaredJson ? JSON.stringify(item) : scalar(item)], { type: declared }), headers });
            shown.push(structured(item));
          } else {
            parts.push({ name: k, value: scalar(item), headers });
            shown.push(structured(item));
          }
        }
        display[k] = Array.isArray(v) ? shown : shown[0];
      }
      const hashMaterial = hashed ? await multipartMaterial(value) : null;
      if (parts.some((part) => part.headers.length > 0)) {
        // FormData cannot carry part headers: write the body.
        const boundary = `tungsten-${Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, "0")).join("")}`;
        return { body: multipartBlob(parts, boundary), contentType: `multipart/form-data; boundary=${boundary}`, display: redactDisplay(display), raw: display, hashMaterial };
      }
      const form = new FormData();
      for (const part of parts) {
        if (typeof part.value === "string") form.append(part.name, part.value);
        else if (part.filename !== undefined) form.append(part.name, part.value, part.filename);
        else form.append(part.name, part.value);
      }
      return { body: form, contentType: null, display: redactDisplay(display), raw: display, hashMaterial };
    }
    case "bytes": {
      if (value instanceof UploadSource) {
        const shown = `<upload of ${value.length === null ? "unknown length" : `${value.length} bytes`}${mediaType ? ` of ${mediaType}` : ""}>`;
        return { body: null, contentType: mediaType, display: shown, raw: shown, hashMaterial: null, upload: value };
      }
      let bytes: Uint8Array | Blob;
      if (value instanceof Uint8Array) bytes = value;
      else if (value instanceof ArrayBuffer) bytes = new Uint8Array(value);
      else if (isBlob(value)) bytes = value;
      else if (typeof value === "string") bytes = utf8(value);
      else throw new SerializationError(parameter, "binary data (Uint8Array, ArrayBuffer or Blob)", value);
      const material = isBlob(bytes) ? new Uint8Array(await bytes.arrayBuffer()) : bytes;
      return {
        body: toBlob(material, mediaType),
        contentType: mediaType,
        display: binaryDisplay(material, mediaType),
        raw: binaryDisplay(material, mediaType),
        hashMaterial: material,
      };
    }
    case "text": {
      if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
        throw new SerializationError(parameter, "a string", value);
      }
      const text = String(value);
      return { body: text, contentType: mediaType, display: text, raw: text, hashMaterial: text };
    }
  }
}

/** Header names and values that `fetch` accepts, checked before sending. */
const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const HEADER_VALUE = /^[\t\x20-\x7e\x80-\xff]*$/;

const MEDIA_TOKEN = "[!#$%&'*+\\-.^_`|~0-9A-Za-z]+";
const MEDIA_TYPE = new RegExp(
  `^${MEDIA_TOKEN}/${MEDIA_TOKEN}(?:[ \\t]*;[ \\t]*${MEDIA_TOKEN}=(?:${MEDIA_TOKEN}|"(?:[\\t\\x20\\x21\\x23-\\x5b\\x5d-\\x7e]|\\\\[\\t\\x20-\\x7e])*"))*$`,
);

/** Whether `value` is a media type of visible ASCII: `type/subtype` with
 * optional `;name=value` parameters (no line breaks or control characters). */
export function validMediaType(value: string): boolean {
  return MEDIA_TYPE.test(value);
}

export function validHeaderName(name: string): boolean {
  return TOKEN.test(name);
}

export function validHeaderValue(value: string): boolean {
  return HEADER_VALUE.test(value);
}

interface HeaderEntry {
  name: string;
  value: string;
  secret: boolean;
  /** Set once the name and value passed the header check; a new value resets it. */
  checked: boolean;
}

/** Case-insensitive header collection that remembers which values are
 * secrets, so previews and middleware see them redacted. */
export class HeaderBag {
  readonly #entries = new Map<string, HeaderEntry>();

  set(name: string, value: string, secret = false): void {
    this.#entries.set(name.toLowerCase(), { name, value, secret, checked: false });
  }

  get(name: string): string | undefined {
    return this.#entries.get(name.toLowerCase())?.value;
  }

  has(name: string): boolean {
    return this.#entries.has(name.toLowerCase());
  }

  isSecret(name: string): boolean {
    return this.#entries.get(name.toLowerCase())?.secret ?? false;
  }

  /** The headers in insertion order, as set. */
  entries(): IterableIterator<HeaderEntry> {
    return this.#entries.values();
  }

  /** Plain record; secret values replaced by `<redacted>` when `redact`. */
  toRecord(redact: boolean): Record<string, string> {
    const out: Record<string, string> = {};
    for (const { name, value, secret } of this.#entries.values()) {
      const shown = redact && secret ? REDACTED : value;
      // A header named __proto__ must become an own property, not the prototype.
      if (name === "__proto__") Object.defineProperty(out, name, { value: shown, enumerable: true, configurable: true, writable: true });
      else out[name] = shown;
    }
    return out;
  }

  /** Secret values, for scrubbing diagnostics. */
  secrets(): string[] {
    return [...this.#entries.values()].filter((e) => e.secret).map((e) => e.value);
  }
}
