// Failed tests from the JUnit XML reports a run uploaded as artifacts, for the runners whose
// annotations and logs failing-tests.ts doesn't read (Maven, Gradle, .NET, PHPUnit and others).
// Pure, so it's tested without GitHub.

import { inflateRawSync } from "node:zlib";

/**
 * Artifacts read as test reports, by name. Others are never downloaded: an artifact can hold
 * anything.
 */
export const REPORT_ARTIFACT = /junit|surefire|test[-_. ]?(results?|reports?)/i;

// XML read from one artifact at most, unzipped, so a huge or hostile one can't exhaust the Worker.
const MAX_XML_BYTES = 8 * 1024 * 1024;

/**
 * The text of each XML file in an artifact's zip, up to MAX_XML_BYTES in all. A single file
 * uploaded unzipped (`archive: false`) is read as it is.
 */
export function xmlFiles(bytes: Uint8Array, name: string): string[] {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (data.length < 22 || data.readUInt32LE(0) !== 0x04034b50)
    return /\.xml$/i.test(name) && data.length <= MAX_XML_BYTES ? [data.toString()] : [];
  // The zip's central directory, found from the record at its end, has every file's size and
  // place, also for zips written as a stream.
  const end = data.lastIndexOf("PK\x05\x06");
  if (end < 0) return [];
  const files: string[] = [];
  let left = MAX_XML_BYTES;
  let at = data.readUInt32LE(end + 16);
  for (let n = data.readUInt16LE(end + 10); n > 0 && at + 46 <= data.length; n--) {
    const method = data.readUInt16LE(at + 10);
    const size = data.readUInt32LE(at + 20);
    const nameLength = data.readUInt16LE(at + 28);
    const header = data.readUInt32LE(at + 42);
    const path = data.toString("utf8", at + 46, at + 46 + nameLength);
    at += 46 + nameLength + data.readUInt16LE(at + 30) + data.readUInt16LE(at + 32);
    if (!/\.xml$/i.test(path) || (method !== 0 && method !== 8) || header + 30 > data.length)
      continue;
    const start = header + 30 + data.readUInt16LE(header + 26) + data.readUInt16LE(header + 28);
    const packed = data.subarray(start, start + size);
    try {
      const file = method ? inflateRawSync(packed, { maxOutputLength: left || 1 }) : packed;
      if (file.length > left) continue;
      left -= file.length;
      files.push(file.toString());
    } catch {
      // Damaged, or bigger than what's left.
    }
  }
  return files;
}

// A fork's pull request can upload any report, so reading one stays one pass over it, with no
// pattern that can backtrack over a whole file.
const TAG = /<(\/?)(testcase|failure|error)(?=[\s/>])/g;
const ATTRIBUTE = /\s([\w:.-]{1,100})\s{0,10}=\s{0,10}(?:"([^"]*)"|'([^']*)')/g;
// A longer testcase tag is left out, and longer values are cut: a comment shows far less of a name.
const MAX_TAG_CHARS = 16 * 1024;
const MAX_ATTRIBUTE_CHARS = 1_000;
const ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };

const decode = (text: string) =>
  text.replace(/&(#x[\da-f]+|#\d+|\w+);/gi, (all, entity: string) => {
    if (entity[0] !== "#") return ENTITIES[entity] ?? all;
    const code = Number(`0${entity.slice(1)}`);
    return code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });

/**
 * A test case's name as `file > classname.name`, with what the report gives. A path inside the
 * runner's checkout is cut to the repo's own.
 */
function testName(attributes: Record<string, string>) {
  const { name, classname, file } = attributes;
  if (!name) return null;
  const path = file?.replace(/\\/g, "/").replace(/^.*\/(?:work|builds)\/([^/]+)\/\1\//, "");
  const full =
    !classname || name === classname || name.startsWith(`${classname}.`)
      ? name
      : `${classname}.${name}`;
  return path && !full.startsWith(path) ? `${path} > ${full}` : full;
}

/** The report without its CDATA and comments: a test's own output can look like a report. */
function withoutText(xml: string) {
  const opening = /<!\[CDATA\[|<!--/g;
  let kept = "";
  let from = 0;
  for (let match = opening.exec(xml); match; match = opening.exec(xml)) {
    kept += xml.slice(from, match.index);
    const close = match[0] === "<!--" ? "-->" : "]]>";
    const end = xml.indexOf(close, opening.lastIndex);
    from = end < 0 ? xml.length : end + close.length;
    opening.lastIndex = from;
  }
  return kept + xml.slice(from);
}

/**
 * What's between a tag's name and its ">", or null when it doesn't end. A quoted value may hold ">",
 * and nothing in a tag holds "<".
 */
function tagBody(xml: string, from: number) {
  let quote = "";
  const end = Math.min(xml.length, from + MAX_TAG_CHARS);
  for (let i = from; i < end; i++) {
    const char = xml[i]!;
    if (char === "<") return null;
    if (quote) {
      if (char === quote) quote = "";
    } else if (char === '"' || char === "'") quote = char;
    else if (char === ">") return xml.slice(from, i);
  }
  return null;
}

function attributesOf(tag: string): Record<string, string> {
  return Object.fromEntries(
    [...tag.matchAll(ATTRIBUTE)].map((a) => [
      a[1]!,
      decode((a[2] ?? a[3] ?? "").slice(0, MAX_ATTRIBUTE_CHARS)),
    ]),
  );
}

/** The test cases a JUnit XML report marks as failed or errored, in its order. */
export function testsFromJUnit(xml: string): string[] {
  const names: string[] = [];
  const report = withoutText(xml);
  // The attributes of the test case being read, until it closes or is named.
  let open: string | null = null;
  for (const match of report.matchAll(TAG)) {
    const [found, closing, tag] = match;
    if (tag === "testcase") {
      const body = closing ? null : tagBody(report, match.index + found.length);
      open = body === null || body.endsWith("/") ? null : body;
    } else if (!closing && open !== null) {
      const name = testName(attributesOf(open));
      if (name) names.push(name);
      open = null;
    }
  }
  return names;
}
