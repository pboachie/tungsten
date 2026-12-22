// SPDX-License-Identifier: Apache-2.0
package io.github.pboachie.tungsten.runtime;

import java.io.ByteArrayOutputStream;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.function.UnaryOperator;

/** Parameter serialization, request bodies and headers. */
final class Serialize {
    private Serialize() {}

    /** A name and a value. */
    record Pair(String k, String v) {}

    /** A value that cannot be encoded: VALIDATION_FAILED. */
    static final class Problem extends Exception {
        private static final long serialVersionUID = 1L;
        final String parameter;
        final String expected;
        final transient Object value;

        Problem(String parameter, String expected, Object value) {
            super(expected, null, false, false);
            this.parameter = parameter;
            this.expected = expected;
            this.value = value;
        }
    }

    /** String(value) for a scalar, JSON text for anything else. */
    static String scalar(Object v) {
        if (v instanceof String) {
            return (String) v;
        }
        if (Json.isNumber(v)) {
            return Json.numberText(v);
        }
        if (v instanceof Boolean) {
            return v.toString();
        }
        return Json.write(v);
    }

    private static List<String> encodedItems(List<?> items) {
        List<String> out = new ArrayList<>();
        for (Object v : items) {
            if (v != null) {
                out.add(Text.encodeComponent(scalar(v)));
            }
        }
        return out;
    }

    private static List<Pair> encodedPairs(JsonObject o) {
        List<Pair> out = new ArrayList<>();
        for (String k : o.keys()) {
            Object v = o.get(k);
            if (v != null) {
                out.add(new Pair(Text.encodeComponent(k), Text.encodeComponent(scalar(v))));
            }
        }
        return out;
    }

    private static List<String> flat(List<Pair> pairs) {
        List<String> out = new ArrayList<>();
        for (Pair p : pairs) {
            out.add(p.k);
            out.add(p.v);
        }
        return out;
    }

    private static List<String> joined(List<Pair> pairs) {
        List<String> out = new ArrayList<>();
        for (Pair p : pairs) {
            out.add(p.k + "=" + p.v);
        }
        return out;
    }

    /** One path parameter value, percent-encoded. */
    static String pathParam(OperationDescriptor.Param p, Object v) {
        String name = Text.encodeComponent(p.wire());
        String style = "label".equals(p.style()) || "matrix".equals(p.style()) ? p.style() : "simple";
        if (v instanceof List<?>) {
            List<String> items = encodedItems((List<?>) v);
            if (style.equals("label")) {
                return "." + String.join(p.explode() ? "." : ",", items);
            }
            if (style.equals("matrix") && p.explode()) {
                StringBuilder b = new StringBuilder();
                for (String i : items) {
                    b.append(';').append(name).append('=').append(i);
                }
                return b.toString();
            }
            if (style.equals("matrix")) {
                return ";" + name + "=" + String.join(",", items);
            }
            return String.join(",", items);
        }
        if (v instanceof JsonObject) {
            List<Pair> pairs = encodedPairs((JsonObject) v);
            List<String> exploded = joined(pairs);
            List<String> flat = flat(pairs);
            if (style.equals("label") && p.explode()) {
                return "." + String.join(".", exploded);
            }
            if (style.equals("label")) {
                return "." + String.join(",", flat);
            }
            if (style.equals("matrix") && p.explode()) {
                StringBuilder b = new StringBuilder();
                for (String e : exploded) {
                    b.append(';').append(e);
                }
                return b.toString();
            }
            if (style.equals("matrix")) {
                return ";" + name + "=" + String.join(",", flat);
            }
            return String.join(",", p.explode() ? exploded : flat);
        }
        String val = Text.encodeComponent(scalar(v));
        if (style.equals("label")) {
            return "." + val;
        }
        if (style.equals("matrix")) {
            return ";" + name + "=" + val;
        }
        return val;
    }

    private static void deepObjectPairs(String prefix, Object v, List<String> out, int depth) {
        if (depth > 16 || v == null) {
            return;
        }
        if (v instanceof List<?>) {
            for (Object item : (List<?>) v) {
                deepObjectPairs(prefix, item, out, depth + 1);
            }
        } else if (v instanceof JsonObject) {
            JsonObject o = (JsonObject) v;
            for (String k : o.keys()) {
                if (o.get(k) != null) {
                    deepObjectPairs(prefix + "[" + Text.encodeComponent(k) + "]", o.get(k), out, depth + 1);
                }
            }
        } else {
            out.add(prefix + "=" + Text.encodeComponent(scalar(v)));
        }
    }

    /** The query parts (name=value, encoded) of one parameter. */
    static List<String> queryParam(OperationDescriptor.Param p, Object v) {
        List<String> out = new ArrayList<>();
        if (v == null) {
            return out;
        }
        String name = Text.encodeComponent(p.wire());
        String delimiter = ",";
        if ("space_delimited".equals(p.style())) {
            delimiter = "%20";
        } else if ("pipe_delimited".equals(p.style())) {
            delimiter = "|";
        }
        if (v instanceof JsonObject && "deep_object".equals(p.style())) {
            deepObjectPairs(name, v, out, 0);
            return out;
        }
        if (v instanceof List<?>) {
            List<String> items = encodedItems((List<?>) v);
            if (items.isEmpty()) {
                return out;
            }
            if (p.explode() || "deep_object".equals(p.style())) {
                for (String item : items) {
                    out.add(name + "=" + item);
                }
                return out;
            }
            out.add(name + "=" + String.join(delimiter, items));
            return out;
        }
        if (v instanceof JsonObject) {
            List<Pair> pairs = encodedPairs((JsonObject) v);
            if (p.explode()) {
                return joined(pairs);
            }
            out.add(name + "=" + String.join(delimiter, flat(pairs)));
            return out;
        }
        out.add(name + "=" + Text.encodeComponent(scalar(v)));
        return out;
    }

    /** A header parameter (simple style, not encoded). */
    static String headerParam(OperationDescriptor.Param p, Object v) {
        List<String> parts = new ArrayList<>();
        if (v instanceof List<?>) {
            for (Object item : (List<?>) v) {
                if (item != null) {
                    parts.add(scalar(item));
                }
            }
            return String.join(",", parts);
        }
        if (v instanceof JsonObject) {
            JsonObject o = (JsonObject) v;
            for (String k : o.keys()) {
                Object item = o.get(k);
                if (item == null) {
                    continue;
                }
                if (p.explode()) {
                    parts.add(k + "=" + scalar(item));
                } else {
                    parts.add(k);
                    parts.add(scalar(item));
                }
            }
            return String.join(",", parts);
        }
        return scalar(v);
    }

    /** Whether {@code c} is an RFC 6265 cookie-octet. */
    private static boolean cookieOctet(int c) {
        return c == 0x21 || (c >= 0x23 && c <= 0x2B) || (c >= 0x2D && c <= 0x3A)
                || (c >= 0x3C && c <= 0x5B) || (c >= 0x5D && c <= 0x7E);
    }

    /** A cookie style value as written; only characters a cookie cannot carry are percent-encoded. */
    private static String cookieText(String text) {
        StringBuilder out = new StringBuilder();
        text.codePoints().forEach(c -> {
            if (cookieOctet(c)) {
                out.appendCodePoint(c);
            } else {
                out.append(Text.encodeComponent(new String(Character.toChars(c))));
            }
        });
        return out.toString();
    }

    /** OpenAPI 3.2 cookie style: n=v, n=v1,v2 or exploded n=v1; n=v2 and k=v; k2=v2. */
    private static String cookieStyle(OperationDescriptor.Param p, Object v) {
        if (v instanceof List<?>) {
            List<String> items = new ArrayList<>();
            for (Object item : (List<?>) v) {
                if (item != null) {
                    items.add(cookieText(scalar(item)));
                }
            }
            if (p.explode() && !items.isEmpty()) {
                List<String> parts = new ArrayList<>();
                for (String item : items) {
                    parts.add(p.wire() + "=" + item);
                }
                return String.join("; ", parts);
            }
            return p.wire() + "=" + String.join(",", items);
        }
        if (v instanceof JsonObject) {
            JsonObject o = (JsonObject) v;
            List<Pair> pairs = new ArrayList<>();
            for (String k : o.keys()) {
                Object item = o.get(k);
                if (item != null) {
                    pairs.add(new Pair(cookieText(k), cookieText(scalar(item))));
                }
            }
            if (p.explode() && !pairs.isEmpty()) {
                List<String> parts = new ArrayList<>();
                for (Pair kv : pairs) {
                    parts.add(kv.k() + "=" + kv.v());
                }
                return String.join("; ", parts);
            }
            return p.wire() + "=" + String.join(",", flat(pairs));
        }
        return p.wire() + "=" + cookieText(scalar(v));
    }

    /** name=value of a cookie parameter (form style, values encoded; or cookie style). */
    static String cookieParam(OperationDescriptor.Param p, Object v) {
        if ("cookie".equals(p.style())) {
            return cookieStyle(p, v);
        }
        if (v instanceof List<?>) {
            return p.wire() + "=" + String.join(",", encodedItems((List<?>) v));
        }
        if (v instanceof JsonObject) {
            return p.wire() + "=" + String.join(",", flat(encodedPairs((JsonObject) v)));
        }
        return p.wire() + "=" + Text.encodeComponent(scalar(v));
    }

    // ------------------------------------------------------------ bodies

    /** One part of a multipart body. */
    record Part(String name, String kind, String text, byte[] data, String filename, String contentType,
            List<OperationDescriptor.PartHeader> headers) {}

    /** What goes on the wire: nothing, bytes, or multipart parts. */
    static final class Payload {
        static final Payload EMPTY = new Payload(true, null, null);
        final boolean empty;
        final byte[] bytes;
        final List<Part> parts;

        Payload(boolean empty, byte[] bytes, List<Part> parts) {
            this.empty = empty;
            this.bytes = bytes;
            this.parts = parts;
        }

        static Payload of(byte[] bytes) {
            return new Payload(false, bytes, null);
        }
    }

    /** An encoded body with its display form and the bytes it is hashed by. */
    record Encoded(Payload payload, String contentType, Object display, byte[] hashed) {}

    /**
     * The body before encoding: merged fields picked from the arguments (under their wire
     * names), or args[arg]; wrapped in the rpc envelope when the operation has one. Absent
     * values are {@link Json#ABSENT}.
     */
    static Object bodyValue(OperationDescriptor op, JsonObject args, java.util.Set<String> paramNames) {
        Object value = Json.ABSENT;
        OperationDescriptor.Body b = op.body();
        if (b != null) {
            if (b.arg() != null) {
                if (args.has(b.arg())) {
                    value = args.get(b.arg());
                }
            } else {
                JsonObject picked = new JsonObject();
                for (OperationDescriptor.MergedField f : b.fields()) {
                    if (args.has(f.arg())) {
                        picked.set(f.wire(), args.get(f.arg()));
                    }
                }
                if (!picked.isEmpty() || b.required() || op.rpc() != null) {
                    value = picked;
                }
            }
        }
        OperationDescriptor.Rpc rpc = op.rpc();
        if (rpc == null) {
            return value;
        }
        Object params;
        if (b == null) {
            JsonObject o = new JsonObject();
            for (String k : args.keys()) {
                if (!paramNames.contains(k)) {
                    o.set(k, args.get(k));
                }
            }
            params = o;
        } else if (value != Json.ABSENT) {
            params = value;
        } else {
            params = new JsonObject();
        }
        JsonObject envelope = new JsonObject();
        if (rpc.constants() != null) {
            for (String k : rpc.constants().keys()) {
                envelope.set(k, rpc.constants().get(k));
            }
        }
        envelope.set(rpc.field(), rpc.value());
        envelope.set(rpc.paramsField(), params);
        return envelope;
    }

    private static List<Pair> formPairs(Object v) throws Problem {
        if (!(v instanceof JsonObject)) {
            throw new Problem("body", "an object of form fields", v);
        }
        JsonObject o = (JsonObject) v;
        List<Pair> out = new ArrayList<>();
        for (String k : o.keys()) {
            Object item = o.get(k);
            if (item == null) {
                continue;
            }
            if (item instanceof List<?>) {
                for (Object x : (List<?>) item) {
                    if (x != null) {
                        out.add(new Pair(k, scalar(x)));
                    }
                }
            } else {
                out.add(new Pair(k, scalar(item)));
            }
        }
        return out;
    }

    /** The form fields that are sent, still structured, so that redaction reaches values inside objects and arrays. */
    private static JsonObject sentForm(JsonObject o) {
        JsonObject fields = new JsonObject();
        for (String k : o.keys()) {
            Object item = o.get(k);
            if (item instanceof List<?> list) {
                List<Object> kept = new ArrayList<>(list);
                kept.removeIf(java.util.Objects::isNull);
                item = kept.isEmpty() ? null : kept;
            }
            if (item != null) {
                fields.set(k, item);
            }
        }
        return fields;
    }

    /** Redacted form fields as shown: each value as text, a repeated key as an array of every value sent. */
    private static Object shownForm(Object redacted) {
        return shownFields(redacted, Serialize::scalar, true);
    }

    /** Redacted multipart fields as shown: objects as they are, other values as text. */
    private static Object shownParts(Object redacted) {
        return shownFields(redacted, x -> x instanceof JsonObject ? x : scalar(x), false);
    }

    private static Object shownFields(Object redacted, UnaryOperator<Object> show, boolean unwrap) {
        if (!(redacted instanceof JsonObject o)) {
            return redacted;
        }
        JsonObject out = new JsonObject();
        for (String k : o.keys()) {
            if (o.get(k) instanceof List<?> list) {
                List<Object> items = new ArrayList<>();
                for (Object x : list) {
                    items.add(show.apply(x));
                }
                out.set(k, unwrap && items.size() == 1 ? items.get(0) : items);
            } else {
                out.set(k, show.apply(o.get(k)));
            }
        }
        return out;
    }

    static String binaryDisplay(int n, String media) {
        return media == null || media.isEmpty() ? "<" + n + " bytes>" : "<" + n + " bytes of " + media + ">";
    }

    /** Encodes the value per the body descriptor; value is {@link Json#ABSENT} without a body. */
    static Encoded encode(OperationDescriptor.Body d, Object v, UnaryOperator<Object> redact) throws Problem {
        if (v == Json.ABSENT) {
            return new Encoded(Payload.EMPTY, null, null, null);
        }
        String encoding = d == null ? "json" : d.encoding();
        String media = d == null ? "application/json" : d.mediaType();
        switch (encoding) {
            case "form": {
                List<Pair> pairs = formPairs(v);
                List<String> parts = new ArrayList<>();
                for (Pair p : pairs) {
                    parts.add(Text.encodeFormComponent(p.k) + "=" + Text.encodeFormComponent(p.v));
                }
                byte[] text = Text.utf8(String.join("&", parts));
                return new Encoded(Payload.of(text), media, shownForm(redact.apply(sentForm((JsonObject) v))), text);
            }
            case "multipart": {
                if (!(v instanceof JsonObject)) {
                    throw new Problem("body", "an object of multipart fields", v);
                }
                JsonObject o = (JsonObject) v;
                List<Part> parts = new ArrayList<>();
                JsonObject display = new JsonObject();
                for (String k : o.keys()) {
                    Object item = o.get(k);
                    if (item == null) {
                        continue;
                    }
                    List<Object> list = new ArrayList<>();
                    boolean isArray = item instanceof List<?>;
                    if (isArray) {
                        for (Object x : (List<?>) item) {
                            if (x != null) {
                                list.add(x);
                            }
                        }
                    } else {
                        list.add(item);
                    }
                    List<Object> shown = new ArrayList<>();
                    String declared = d.partContentTypes().get(k);
                    boolean declaredJson = declared != null && Classify.isJsonMedia(
                            declared.split(";", 2)[0].trim().toLowerCase(java.util.Locale.ROOT));
                    List<OperationDescriptor.PartHeader> headers = partHeaders(d, k, v);
                    for (Object x : list) {
                        Binary bin = Binary.of(x);
                        if (bin != null) {
                            if (bin.contentType() != null && !Text.validMediaType(bin.contentType())) {
                                throw new Problem("body", "multipart file content types that are valid media types", v);
                            }
                            String own = bin.contentType() != null ? bin.contentType() : declared;
                            shown.add(binaryDisplay(bin.length(), own));
                            parts.add(new Part(k, "file", null, bin.data(),
                                    bin.filename() != null ? bin.filename() : k,
                                    own != null ? own : "application/octet-stream", headers));
                        } else if (x instanceof JsonObject) {
                            parts.add(new Part(k, "json", Json.write(x), null, null,
                                    declaredJson ? declared : "application/json", headers));
                            shown.add(x);
                        } else if (declared != null) {
                            parts.add(new Part(k, "typed", declaredJson ? Json.write(x) : scalar(x), null, null,
                                    declared, headers));
                            shown.add(x);
                        } else {
                            parts.add(new Part(k, "text", scalar(x), null, null, null, headers));
                            shown.add(x);
                        }
                    }
                    if (isArray) {
                        display.set(k, shown);
                    } else {
                        display.set(k, shown.isEmpty() ? null : shown.get(0));
                    }
                }
                return new Encoded(new Payload(false, null, parts), null, shownParts(redact.apply(display)),
                        Text.utf8(Json.canonical(v)));
            }
            case "bytes": {
                byte[] data;
                if (v instanceof String) {
                    data = Text.utf8((String) v);
                } else {
                    Binary bin = Binary.of(v);
                    if (bin == null) {
                        throw new Problem("body", "binary data (a Binary value)", v);
                    }
                    data = bin.data();
                }
                return new Encoded(Payload.of(data), media, binaryDisplay(data.length, media), data);
            }
            case "text": {
                if (!(v instanceof String || Json.isNumber(v) || v instanceof Boolean)) {
                    throw new Problem("body", "a string", v);
                }
                String text = scalar(v);
                return new Encoded(Payload.of(Text.utf8(text)), media, text, Text.utf8(text));
            }
            default: {
                String text = Json.write(v);
                Object raw;
                try {
                    raw = Json.parse(text);
                } catch (Json.JsonException e) {
                    throw new Problem("body", "a JSON-serializable value", v);
                }
                return new Encoded(Payload.of(Text.utf8(text)), media, redact.apply(raw),
                        Text.utf8(Json.canonical(raw)));
            }
        }
    }

    /**
     * The declared headers of one multipart field's parts. Content-Disposition and Content-Type are
     * the part's own and never come from here.
     */
    private static List<OperationDescriptor.PartHeader> partHeaders(OperationDescriptor.Body d, String field, Object v)
            throws Problem {
        List<OperationDescriptor.PartHeader> out = new ArrayList<>();
        for (OperationDescriptor.PartHeader h : d.partHeaders().getOrDefault(field, List.of())) {
            if (h.name().equalsIgnoreCase("content-disposition") || h.name().equalsIgnoreCase("content-type")) {
                continue;
            }
            if (!Text.validHeaderName(h.name()) || !Text.validHeaderValue(h.value())) {
                throw new Problem("body", "multipart part headers with valid names and values", v);
            }
            out.add(h);
        }
        return out;
    }

    /** A multipart body and its content type. */
    static Map.Entry<byte[], String> multipart(List<Part> parts) {
        String boundary = "tungsten-" + Text.hex(Text.randomBytes(12));
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        for (Part p : parts) {
            StringBuilder head = new StringBuilder();
            head.append("--").append(boundary).append("\r\n");
            switch (p.kind()) {
                case "file":
                    head.append("Content-Disposition: form-data; name=\"").append(escapeQuotes(p.name()))
                            .append("\"; filename=\"").append(escapeQuotes(p.filename())).append("\"\r\n");
                    head.append("Content-Type: ").append(p.contentType()).append("\r\n");
                    break;
                case "json":
                case "typed":
                    head.append("Content-Disposition: form-data; name=\"").append(escapeQuotes(p.name())).append("\"\r\n");
                    head.append("Content-Type: ").append(p.contentType()).append("\r\n");
                    break;
                default:
                    head.append("Content-Disposition: form-data; name=\"").append(escapeQuotes(p.name())).append("\"\r\n");
            }
            for (OperationDescriptor.PartHeader h : p.headers()) {
                head.append(h.name()).append(": ").append(h.value()).append("\r\n");
            }
            head.append("\r\n");
            out.writeBytes(Text.utf8(head.toString()));
            out.writeBytes(p.kind().equals("file") ? p.data() : Text.utf8(p.text()));
            out.writeBytes(Text.utf8("\r\n"));
        }
        out.writeBytes(Text.utf8("--" + boundary + "--\r\n"));
        return Map.entry(out.toByteArray(), "multipart/form-data; boundary=" + boundary);
    }

    private static String escapeQuotes(String s) {
        return s.replace("\\", "\\\\").replace("\"", "\\\"").replace("\r", "%0D").replace("\n", "%0A");
    }

    // ----------------------------------------------------------- headers

    /** A header with whether its value is a secret. */
    record Header(String name, String value, boolean secret) {}

    /** A case-insensitive header collection that remembers which values are secrets. */
    static final class Headers {
        final List<Header> entries = new ArrayList<>();

        void set(String name, String value, boolean secret) {
            for (int i = 0; i < entries.size(); i++) {
                if (entries.get(i).name().equalsIgnoreCase(name)) {
                    entries.set(i, new Header(name, value, secret));
                    return;
                }
            }
            entries.add(new Header(name, value, secret));
        }

        String get(String name) {
            for (Header h : entries) {
                if (h.name().equalsIgnoreCase(name)) {
                    return h.value();
                }
            }
            return null;
        }

        Map<String, String> toMap(boolean redact) {
            Map<String, String> out = new LinkedHashMap<>();
            for (Header h : entries) {
                out.put(h.name(), redact && h.secret() ? Text.REDACTED : h.value());
            }
            return out;
        }

        List<String> secrets() {
            List<String> out = new ArrayList<>();
            for (Header h : entries) {
                if (h.secret()) {
                    out.add(h.value());
                }
            }
            return out;
        }
    }
}
