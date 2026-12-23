// Unit tests for web/static/contractspec.js.
//
// Run with: node web/static/contractspec.test.js

const assert = require("node:assert/strict");
const { parseWasm, parseSpec } = require("./contractspec.js");

function xdrString(len, str) {
  const s = Buffer.from(str, "utf-8");
  const buf = Buffer.alloc(4 + s.length + (4 - (s.length % 4)) % 4);
  buf.writeUInt32BE(len, 0);
  s.copy(buf, 4);
  return buf;
}

function wasmWithSpecSection(sectionBytes) {
  // WASM header (magic + version 1)
  const header = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
  const id = Buffer.from([0x00]); // custom section
  // LEB128 length of content (name + actual section bytes)
  const name = Buffer.from("contractspecv0", "utf-8");
  let nameLen = 0;
  let x = name.length;
  const nameBytes = [];
  while (true) {
    let b = x & 0x7f;
    x >>= 7;
    if (x !== 0) b |= 0x80;
    nameBytes.push(b);
    if ((b & 0x80) === 0) break;
  }
  const content = Buffer.concat([Buffer.from(nameBytes), name, sectionBytes]);
  const contentLenBytes = [];
  let len = content.length;
  while (true) {
    let b = len & 0x7f;
    len >>= 7;
    if (len !== 0) b |= 0x80;
    contentLenBytes.push(b);
    if ((b & 0x80) === 0) break;
  }
  return Buffer.concat([header, Buffer.from([0x00]), Buffer.from(contentLenBytes), content]);
}

function main() {
  // Empty input -> empty map, never throws.
  assert.deepStrictEqual(parseWasm(Buffer.from("")), {}, "empty wasm");
  assert.deepStrictEqual(parseWasm(new Uint8Array([])), {}, "empty typed array");
  assert.deepStrictEqual(parseSpec(Buffer.from("")), {}, "empty section");
  assert.deepStrictEqual(parseSpec(undefined), {}, "undefined section");
  assert.deepStrictEqual(parseSpec(null), {}, "null section");

  // Non-WASM bytes -> empty map.
  assert.deepStrictEqual(parseWasm(Buffer.from("not wasm")), {}, "not wasm");

  // Header with no sections -> empty map, never throws.
  const bare = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
  assert.deepStrictEqual(parseWasm(bare), {}, "bare wasm header");

  // A contractspecv0 section containing ONE function entry:
  //   entryKind = 0 (function)
  //   xdrString(doc) = ""
  //   xdrString(name) = "policy"
  //   u32(inputCount) = 1
  //     xdrString(doc) = "", xdrString(name) = "amount"
  //     u32(tag)=11 (i128)       <- SCSpecType::i128
  //   u32(outputCount) = 0
  //
  const section = Buffer.concat([
    Buffer.from([0x00, 0x00, 0x00, 0x00]), // entryKind = 0
    xdrString(0, ""),                       // doc
    xdrString(6, "policy"),                 // name
    Buffer.from([0x00, 0x00, 0x00, 0x01]), // inputCount = 1
    xdrString(0, ""),                       // input doc
    xdrString(6, "amount"),                 // input name
    Buffer.from([0x00, 0x00, 0x00, 0x0b]), // type tag = i128
    Buffer.from([0x00, 0x00, 0x00, 0x00]), // outputCount = 0
  ]);

  const result = parseWasm(wasmWithSpecSection(section));
  assert.ok(Object.hasOwn(result, "policy"), "policy function present");
  assert.strictEqual(result.policy.length, 1, "policy has one input");
  assert.strictEqual(result.policy[0].name, "amount", "input named amount");
  assert.strictEqual(result.policy[0].type, "i128", "input typed i128");

  // A truncated section -> empty map (conservative).
  assert.deepStrictEqual(parseSpec(Buffer.from([0x00, 0x00])), {}, "truncated entry kind");

  // Unknown type tag -> empty map.
  const badType = Buffer.concat([
    Buffer.from([0x00, 0x00, 0x00, 0x00]), // entryKind = 0
    xdrString(0, ""), xdrString(6, "policy"),
    Buffer.from([0x00, 0x00, 0x00, 0x01]),
    xdrString(0, ""), xdrString(6, "amount"),
    Buffer.from([0x00, 0x00, 0x00, 0xff]), // unknown tag
    Buffer.from([0x00, 0x00, 0x00, 0x00]),
  ]);
  assert.deepStrictEqual(parseSpec(badType), {}, "unknown type tag");

  console.log("All contractspec tests passed.");
}

main();
