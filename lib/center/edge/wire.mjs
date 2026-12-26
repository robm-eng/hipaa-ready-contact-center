// The real @telnyx/edge-runtime wire, shared by the hosted actors, the local
// actor stand-in and the actor test harness. Encode/decode are copied from
// @telnyx/edge-runtime 0.16.2 (see edge-codec.mjs); its validateEncodable
// rejects any object that appears twice in one value as a "circular reference".
import { encode, decode, CodecError, EDGE_RUNTIME_VERSION } from "./edge-codec.mjs";

export { encode, decode, CodecError, EDGE_RUNTIME_VERSION };

export const SAME_AS_RESULT = "same-as-answer-result";

// One value through both ends of the real codec: validate, encode, then decode
// a fresh copy. Throws CodecError with the platform's exact error text.
export function wireValue(value) {
  return decode(encode(value));
}

export function wireArgs(args) {
  return wireValue(Array.from(args ?? []));
}

function isPlainObject(value) {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function leafCopy(value) {
  if (value instanceof Date) return new Date(value.getTime());
  if (value instanceof RegExp) return new RegExp(value.source, value.flags);
  if (value instanceof ArrayBuffer) return value.slice(0);
  if (ArrayBuffer.isView(value)) {
    if (typeof Buffer !== "undefined" && Buffer.isBuffer(value)) return Buffer.from(value);
    const bytes = value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
    if (value instanceof DataView) return new DataView(bytes);
    return new value.constructor(bytes);
  }
  return value;
}

// Answer values must contain no shared object references (the edge codec
// rejects an object seen twice anywhere in one value). Copy only what must be
// copied: unique subtrees keep their exact objects and are never deep-cloned;
// a duplicated node and everything under it is copied once per occurrence.
export function unshareAnswer(value) {
  if (value === null || typeof value !== "object") return value;

  const counts = new Map();
  const counted = new Set();

  function count(node) {
    if (node === null || typeof node !== "object") return;
    const prior = counts.get(node) ?? 0;
    counts.set(node, prior + 1);
    if (prior > 0 || counted.has(node)) return;
    counted.add(node);
    if (node instanceof Date || node instanceof RegExp || node instanceof ArrayBuffer) return;
    if (ArrayBuffer.isView(node)) return;
    if (node instanceof Map) {
      for (const [k, v] of node) {
        count(k);
        count(v);
      }
      return;
    }
    if (node instanceof Set) {
      for (const item of node) count(item);
      return;
    }
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) count(node[i]);
      return;
    }
    if (!isPlainObject(node)) return;
    for (const key of Object.keys(node)) count(node[key]);
  }
  count(value);

  const building = new Set();

  function build(node, mustCopy) {
    if (node === null || typeof node !== "object") return node;
    const shared = (counts.get(node) ?? 0) > 1;
    const copySelf = mustCopy || shared;
    if (node instanceof Date || node instanceof RegExp || node instanceof ArrayBuffer || ArrayBuffer.isView(node)) {
      return copySelf ? leafCopy(node) : node;
    }
    if (node instanceof Map) {
      if (building.has(node)) return node;
      building.add(node);
      let changed = copySelf;
      const out = copySelf ? new Map() : null;
      for (const [k, v] of node) {
        const nk = build(k, copySelf);
        const nv = build(v, copySelf);
        if (out) out.set(nk, nv);
        else if (nk !== k || nv !== v) changed = true;
      }
      building.delete(node);
      if (!copySelf && !changed) return node;
      if (!out) {
        const copy = new Map();
        for (const [k, v] of node) copy.set(build(k, false), build(v, false));
        return copy;
      }
      return out;
    }
    if (node instanceof Set) {
      if (building.has(node)) return node;
      building.add(node);
      let changed = copySelf;
      const out = copySelf ? new Set() : null;
      for (const item of node) {
        const next = build(item, copySelf);
        if (out) out.add(next);
        else if (next !== item) changed = true;
      }
      building.delete(node);
      if (!copySelf && !changed) return node;
      if (!out) {
        const copy = new Set();
        for (const item of node) copy.add(build(item, false));
        return copy;
      }
      return out;
    }
    if (Array.isArray(node)) {
      if (building.has(node)) return node;
      building.add(node);
      let changed = copySelf;
      const items = new Array(node.length);
      for (let i = 0; i < node.length; i += 1) {
        const next = build(node[i], copySelf);
        items[i] = next;
        if (next !== node[i]) changed = true;
      }
      building.delete(node);
      if (!copySelf && !changed) return node;
      return items;
    }
    if (!isPlainObject(node)) return node;
    if (building.has(node)) return node;
    building.add(node);
    let changed = copySelf;
    const keys = Object.keys(node);
    const out = {};
    for (const key of keys) {
      const next = build(node[key], copySelf);
      out[key] = next;
      if (next !== node[key]) changed = true;
    }
    building.delete(node);
    if (!copySelf && !changed) return node;
    if (Object.getPrototypeOf(node) === null) {
      const nullProto = Object.create(null);
      for (const key of keys) nullProto[key] = out[key];
      return nullProto;
    }
    return out;
  }

  return build(value, false);
}

// /press already carries result at the top and in decision.stateResult. Send
// the value once and mark the decision copy as "same as answer.result".
export function shapePressAnswer(answer) {
  if (!answer || typeof answer !== "object" || Array.isArray(answer)) return answer;
  const decision = answer.decision;
  if (!decision || typeof decision !== "object" || Array.isArray(decision)) return answer;
  if (decision.stateResult === null || decision.stateResult === undefined) return answer;
  if (decision.stateResult !== answer.result) return answer;
  return { ...answer, decision: { ...decision, stateResult: SAME_AS_RESULT } };
}

// The single actor border: shape a press answer without its duplicate result
// copy, then make every remaining shared object unique without deep-cloning
// unique subtrees. Hosted actor classes and the local stand-in both call this.
export function actorAnswer(value) {
  return unshareAnswer(shapePressAnswer(value));
}

// SQL bind values and result rows cross the same JSON/SuperJSON wire. Wrap a
// SqlDatabase-shaped binding so every value is validated and cloned like the
// platform does, without changing its synchronous statement API.
const WIRED_SQL = Symbol.for("cc.edge.wiredSql");

export function wireSqlBinding(db) {
  if (!db || typeof db !== "object" || db[WIRED_SQL] === true) return db;
  const originals = new Map();
  const wrappers = new WeakMap();

  function wrapStatement(statement) {
    if (!statement || typeof statement !== "object") return statement;
    const known = wrappers.get(statement);
    if (known) return known;
    const wrapper = new Proxy(statement, {
      get(target, prop, receiver) {
        if (prop === "bind" && typeof target.bind === "function") {
          return (...values) => {
            const wired = values.map((value) => wireValue(value));
            const next = target.bind(...wired);
            if (next === target) return wrapper;
            return wrapStatement(next);
          };
        }
        if (
          (prop === "all" || prop === "run" || prop === "first") &&
          typeof target[prop] === "function"
        ) {
          return (...args) =>
            Promise.resolve(target[prop](...args)).then((result) => wireValue(result));
        }
        return Reflect.get(target, prop, target);
      },
    });
    originals.set(wrapper, statement);
    wrappers.set(statement, wrapper);
    return wrapper;
  }

  function original(statement) {
    if (!statement || typeof statement !== "object") return statement;
    // Map wrappers back to their original statement for batch().
    return originals.get(statement) ?? statement;
  }

  return new Proxy(db, {
    get(target, prop) {
      if (prop === WIRED_SQL) return true;
      if (prop === "prepare" && typeof target.prepare === "function") {
        return (text) => {
          const statement = target.prepare(text);
          if (statement && typeof statement.then === "function") {
            return statement.then((value) => wrapStatement(value));
          }
          return wrapStatement(statement);
        };
      }
      if (prop === "batch" && typeof target.batch === "function") {
        return (list = []) => {
          const inputs = Array.isArray(list) ? list.map((s) => original(s)) : list;
          return Promise.resolve(target.batch(inputs)).then((result) => wireValue(result));
        };
      }
      if (prop === "exec" && typeof target.exec === "function") {
        return (text) => target.exec(text);
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
    set(target, prop, value) {
      return Reflect.set(target, prop, value, target);
    },
  });
}
