// Dependency-free KiCad reader shared by the check and the npm CLI. Keep bus analysis in netlist.ts.
/** @typedef {import("./netlist").Sx} Sx */

/** A small S-expression reader: lists, quoted strings with backslash escapes, bare atoms.
 * @param {string} text
 * @returns {Sx[]}
 */
export function parseSexpr(text) {
  /** @type {Sx[]} */
  const root = [];
  const stack = [root];
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    if (c === "(") {
      /** @type {Sx[]} */
      const list = [];
      stack[stack.length - 1].push(list);
      stack.push(list);
      i++;
    } else if (c === ")") {
      if (stack.length === 1) throw new Error(`unbalanced ")" at offset ${i}`);
      stack.pop();
      i++;
    } else if (c === '"') {
      let out = "";
      i++;
      while (i < n && text[i] !== '"') {
        if (text[i] === "\\" && i + 1 < n) {
          const next = text[i + 1];
          out += next === "n" ? "\n" : next === "t" ? "\t" : next;
          i += 2;
        } else out += text[i++];
      }
      if (i >= n) throw new Error("unterminated string");
      i++;
      stack[stack.length - 1].push(out);
    } else if (/\s/.test(c)) {
      i++;
    } else {
      let j = i;
      while (j < n && !/[\s()"]/.test(text[j])) j++;
      stack[stack.length - 1].push(text.slice(i, j));
      i = j;
    }
  }
  if (stack.length !== 1) throw new Error("unbalanced parentheses: the file ends inside a list");
  return root;
}

/** @param {Sx} value @param {string} head @returns {value is Sx[]} */
const hasHead = (value, head) => Array.isArray(value) && value[0] === head;
/** @param {Sx[]} list @param {string} head @returns {Sx[][]} */
const children = (list, head) => list.filter((item) => hasHead(item, head));
/** @param {Sx[]} list @param {string} head @returns {Sx[] | undefined} */
const child = (list, head) => children(list, head)[0];
/** @param {Sx[] | undefined} list @param {number} index */
const atom = (list, index = 1) => typeof list?.[index] === "string" ? list[index] : "";

/** KiCad 10 writes the pin function as "<name>_<pin number>"; older versions write the name.
 * @param {string} pinfunction
 * @param {string} pin
 */
function pinName(pinfunction, pin) {
  const suffix = `_${pin}`;
  return pinfunction.endsWith(suffix) && pinfunction.length > suffix.length ? pinfunction.slice(0, -suffix.length) : pinfunction;
}

/** @param {string} text @returns {import("./netlist").Netlist} */
export function parseNetlist(text) {
  if (text.length > 4_000_000) throw new Error("the netlist is larger than 4 MB");
  const top = parseSexpr(text).find((item) => hasHead(item, "export"));
  if (!top) throw new Error('not a KiCad netlist: no (export ...) list. Write one with "kicad-cli sch export netlist".');
  const design = child(top, "design");
  /** @type {Map<string, import("./netlist").Component>} */
  const components = new Map();
  for (const comp of children(child(top, "components") ?? [], "comp")) {
    const ref = atom(child(comp, "ref"));
    if (!ref) continue;
    /** @type {Record<string, string>} */
    const fields = {};
    for (const field of children(child(comp, "fields") ?? [], "field")) {
      const name = atom(child(field, "name"));
      const value = field.find((item, index) => index > 0 && typeof item === "string");
      if (name && typeof value === "string") fields[name] = value;
    }
    for (const property of children(comp, "property")) {
      const name = atom(child(property, "name"));
      if (name && !name.startsWith("ki_") && !(name in fields)) fields[name] = atom(child(property, "value"));
    }
    const lib = child(comp, "libsource");
    components.set(ref, {
      ref,
      value: atom(child(comp, "value")),
      footprint: atom(child(comp, "footprint")),
      part: atom(lib && child(lib, "part")),
      lib: atom(lib && child(lib, "lib")),
      description: atom(lib && child(lib, "description")),
      fields,
    });
  }
  const nets = children(child(top, "nets") ?? [], "net").map((net) => ({
    name: atom(child(net, "name")),
    nodes: children(net, "node").map((node) => {
      const pin = atom(child(node, "pin"));
      return { ref: atom(child(node, "ref")), pin, name: pinName(atom(child(node, "pinfunction")), pin), type: atom(child(node, "pintype")) };
    }),
  }));
  if (!components.size || !nets.length) throw new Error("the netlist has no components or no nets");
  return { source: atom(design && child(design, "source")), tool: atom(design && child(design, "tool")), components, nets };
}
