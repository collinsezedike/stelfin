// Parse a Soroban contract's spec (contractspecv0 custom section) from its WASM,
// and use it to name a contract call's arguments.
//
// A Soroban SDK contract embeds its interface in a `contractspecv0` custom
// section of the built WASM: function names, and for each function, the name
// and type of every argument. When a call page knows that spec for the exact
// WASM hash a call is pinned to, each argument can be shown as
// "name: type = value" instead of just "value".
//
// Naming an argument is not interpreting it. The page still says what it says
// today: that a third-party call is shown value by value, and not understood.
//
// This module is deliberately conservative. The contractspec format is
// XDR: entries with 4-byte discriminators, length-prefixed strings, and nested
// type descriptors. Anything this parser cannot fully and confidently read
// yields an empty result, and the caller falls back to today's rendering:
// "arg 0", "arg 1", ... with the scval-rendered value. A mis-parsed name shown
// to a signer would be worse than no name at all.

(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.StelfinContractSpec = factory();
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  // A reader over the bytes of a WASM module, bounds-checked at every step.
  // Every read method returns null once the input is exhausted or malformed,
  // and callers treat null as "cannot parse".
  function Reader(bytes) {
    this.bytes = new Uint8Array(bytes);
    this.pos = 0;
  }

  Reader.prototype.u32 = function () {
    if (this.pos + 4 > this.bytes.length) return null;
    const b = this.bytes;
    const v = (b[this.pos] << 24) | (b[this.pos + 1] << 16) | (b[this.pos + 2] << 8) | b[this.pos + 3];
    this.pos += 4;
    return v >>> 0;
  };

  Reader.prototype.bytesN = function (n) {
    if (this.pos + n > this.bytes.length) return null;
    const out = this.bytes.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  };

  // XDR string: a 4-byte length, then that many bytes, padded to a 4-byte
  // boundary.
  Reader.prototype.xdrString = function () {
    const len = this.u32();
    if (len === null || len < 0 || len > 1 << 16) return null;
    const raw = this.bytesN(len);
    if (raw === null) return null;
    const pad = (4 - (len % 4)) % 4;
    if (this.bytesN(pad) === null) return null;
    return new TextDecoder("utf-8", { fatal: false }).decode(raw);
  };

  Reader.prototype.atEnd = function () {
    return this.pos >= this.bytes.length;
  };

  // Find the `contractspecv0` custom section in a WASM module.
  //
  // A WASM file starts with an 8-byte magic and version header, then a
  // sequence of sections. Each section is a 1-byte id, a LEB128 length, and
  // that many bytes of content. A custom section (id 0) starts with a
  // LEB128-encoded name length, the name bytes, then arbitrary content.
  // The Soroban SDK names its spec section "contractspecv0".
  function findContractSpecSection(wasmBytes) {
    if (!wasmBytes || wasmBytes.length < 8) return null;
    const b = wasmBytes instanceof Uint8Array ? wasmBytes : new Uint8Array(wasmBytes);
    // Magic: 0asm 0x01 (version 1).
    if (b[0] !== 0x00 || b[1] !== 0x61 || b[2] !== 0x73 || b[3] !== 0x6d) return null;

    let pos = 8;
    while (pos < b.length) {
      const sectionId = b[pos];
      pos += 1;
      // LEB128 length
      let len = 0;
      let shift = 0;
      while (pos < b.length) {
        const byte = b[pos];
        pos += 1;
        len |= (byte & 0x7f) << shift;
        shift += 7;
        if ((byte & 0x80) === 0) break;
      }
      const contentStart = pos;
      const contentEnd = pos + len;
      if (contentEnd > b.length) return null;
      if (sectionId === 0) {
        // Custom section: name is LEB128 length + bytes.
        let nameLen = 0;
        let nShift = 0;
        let nPos = contentStart;
        while (nPos < b.length) {
          const byte = b[nPos];
          nPos += 1;
          nameLen |= (byte & 0x7f) << nShift;
          nShift += 7;
          if ((byte & 0x80) === 0) break;
        }
        const name = new TextDecoder("utf-8", { fatal: false }).decode(
          b.subarray(nPos, nPos + nameLen)
        );
        if (name === "contractspecv0") {
          return b.subarray(nPos + nameLen, contentEnd);
        }
      }
      pos = contentEnd;
    }
    return null;
  }

  // SCSpecType discriminators, from the canonical Stellar XDR:
  // stellar-xdr/stellar/Stellar-contract-spec.x
  // Simple (leaf) type tags 1-20, with gaps at 15 and 18 (undefined).
  // Complex type tags: 1000=option, 1001=result, 1002=vec, 1004=map,
  // 1005=tuple, 1006=bytes_n, 2000=UDT.
  const SPEC_TYPE_NAMES = {
    1: "bool", 2: "void", 3: "error", 4: "u32", 5: "i32",
    6: "u64", 7: "i64", 8: "timestamp", 9: "duration",
    10: "u128", 11: "i128", 14: "bytes", 16: "string", 17: "symbol",
    19: "address", 20: "muxed_address",
  };

  // Read one SCSpecType. Returns its rendered name, or null when malformed.
  // A type is a 4-byte discriminator followed by type-specific fields.
  // The complex ones (map, option, vector, tuple, bytes_n, result, UDT) carry
  // nested type descriptors; those are read recursively so the offset stays
  // correct, but rendered by their compound prefix (e.g. "option<...>").
  function readSpecType(reader) {
    const tag = reader.u32();
    if (tag === null) return null;
    switch (tag) {
      case 1: { // bool
        return "bool";
      }
      case 2: { // void
        return "void";
      }
      case 3: { // error
        return "error";
      }
      case 4: { // u32
        return "u32";
      }
      case 5: { // i32
        return "i32";
      }
      case 6: { // u64
        return "u64";
      }
      case 7: { // i64
        return "i64";
      }
      case 8: { // timepoint / timestamp
        return "timestamp";
      }
      case 9: { // duration
        return "duration";
      }
      case 10: { // u128
        return "u128";
      }
      case 11: { // i128
        return "i128";
      }
      case 14: { // bytes
        return "bytes";
      }
      case 16: { // string
        return "string";
      }
      case 17: { // symbol
        return "symbol";
      }
      case 19: { // address
        return "address";
      }
      case 20: { // muxed_address
        return "muxed_address";
      }
      case 1000: { // option: one inner value type -> "inner?"
        const key = readSpecType(reader);
        if (key === null) return null;
        return key + "?";
      }
      case 1001: { // result: ok type, error type -> "result<ok, error>"
        const ok = readSpecType(reader);
        const err = readSpecType(reader);
        if (ok === null || err === null) return null;
        return "result<" + ok + ", " + err + ">";
      }
      case 1002: { // vec: element type -> "vec<inner>"
        const inner = readSpecType(reader);
        if (inner === null) return null;
        return "vec<" + inner + ">";
      }
      case 1004: { // map: key type, value type -> "map<key, value>"
        const key = readSpecType(reader);
        const value = readSpecType(reader);
        if (key === null || value === null) return null;
        return "map<" + key + ", " + value + ">";
      }
      case 1005: { // tuple: fixed-size array of inner types -> "(inner1, inner2, ...)"
        const n = reader.u32();
        if (n === null) return null;
        const parts = [];
        for (let i = 0; i < n; i++) {
          const inner = readSpecType(reader);
          if (inner === null) return null;
          parts.push(inner);
        }
        return "(" + parts.join(", ") + ")";
      }
      case 1006: { // bytes_n: a fixed length
        const n = reader.u32();
        if (n === null) return null;
        return "bytes<" + n + ">";
      }
      case 2000: { // UDT: a named type. SCSpecTypeUDT carries only a name.
        const name = reader.xdrString();
        if (name === null) return null;
        return name;
      }
      default: {
        // Unknown tag. Cannot safely skip: its byte layout is unknown, so
        // parsing stops here and the whole spec is treated as unreadable.
        // (The SPEC_TYPE_NAMES lookup is intentionally absent here; if we
        // allowed unknown simple tags through, a mis-parsed name could be
        // shown to a signer, which is worse than falling back to arg numbers.)
        return null;
      }
    }
  }

  // Read one SCSpecFunctionV0: name, doc, inputs, outputs.
  // Returns { name, inputs: [{name, type}] } or null.
  function readSpecFunction(reader) {
    const doc = reader.xdrString();
    const name = reader.xdrString();
    if (doc === null || name === null) return null;

    const inputCount = reader.u32();
    if (inputCount === null || inputCount > 256) return null;
    const inputs = [];
    for (let i = 0; i < inputCount; i++) {
      const inputDoc = reader.xdrString();
      const inputName = reader.xdrString();
      if (inputDoc === null || inputName === null) return null;
      const inputType = readSpecType(reader);
      if (inputType === null) return null;
      inputs.push({ name: inputName, type: inputType });
    }

    const outputCount = reader.u32();
    if (outputCount === null || outputCount > 256) return null;
    for (let i = 0; i < outputCount; i++) {
      if (readSpecType(reader) === null) return null;
    }

    return { name, inputs };
  }

  // parseSpec turns the bytes of a `contractspecv0` section into a map:
  // { functionName: [{ name, type }, ...] }.
  //
  // Returns an empty map when anything at all is off: a truncated section, an
  // unknown type tag, a misaligned length. An empty map means "no names
  // available", which the caller turns into today's rendering.
  function parseSpec(sectionBytes) {
    const out = {};
    if (!sectionBytes || sectionBytes.length === 0) return out;
    const reader = new Reader(sectionBytes);

    while (!reader.atEnd()) {
      const entryKind = reader.u32();
      if (entryKind === null) return {};
      // SCSpecEntryKind: 0 = function, 1 = struct, 2 = union, 3 = enum,
      // 4 = error, 5 = event. Only function entries carry argument names, and
      // only those are parsed; the others cannot be safely skipped without
      // their full layouts, so an unknown kind ends parsing entirely.
      if (entryKind === 0) {
        const fn = readSpecFunction(reader);
        if (fn === null) return {};
        out[fn.name] = fn.inputs;
      } else {
        // A non-function entry this parser cannot skip over. Reading the
        // spec any further would misattribute bytes to the next entry.
        return {};
      }
    }
    return out;
  }

  // parseWasm finds the contractspecv0 section in WASM bytes and parses it.
  // Returns the same map as parseSpec, and the same empty map on failure.
  function parseWasm(wasmBytes) {
    const section = findContractSpecSection(wasmBytes);
    if (!section) return {};
    return parseSpec(section);
  }

  return {
    parseWasm,
    parseSpec,
    findContractSpecSection,
  };
});