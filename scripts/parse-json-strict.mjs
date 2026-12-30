/**
 * JSON.parse keeps the last duplicate object key. This parser rejects them.
 * @param {string} text
 * @returns {unknown}
 */
export function parseJsonNoDuplicateKeys(text) {
  const parser = new Parser(text);
  const value = parser.parseValue();
  parser.skipWs();
  if (!parser.eof()) {
    throw new Error(`trailing data at index ${parser.i}`);
  }
  return value;
}

class Parser {
  /** @param {string} text */
  constructor(text) {
    this.text = text;
    this.i = 0;
  }

  eof() {
    return this.i >= this.text.length;
  }

  skipWs() {
    while (this.i < this.text.length) {
      const c = this.text[this.i];
      if (c === " " || c === "\t" || c === "\n" || c === "\r") this.i += 1;
      else break;
    }
  }

  parseValue() {
    this.skipWs();
    if (this.eof()) throw new Error("unexpected end of JSON");
    const c = this.text[this.i];
    if (c === "{") return this.parseObject();
    if (c === "[") return this.parseArray();
    if (c === '"') return this.parseString();
    if (c === "t") return this.parseLiteral("true", true);
    if (c === "f") return this.parseLiteral("false", false);
    if (c === "n") return this.parseLiteral("null", null);
    if (c === "-" || (c >= "0" && c <= "9")) return this.parseNumber();
    throw new Error(`unexpected character ${JSON.stringify(c)} at index ${this.i}`);
  }

  parseObject() {
    this.i += 1; // {
    this.skipWs();
    /** @type {Record<string, unknown>} */
    const obj = {};
    const seen = new Set();
    if (this.text[this.i] === "}") {
      this.i += 1;
      return obj;
    }
    while (true) {
      this.skipWs();
      if (this.text[this.i] !== '"') {
        throw new Error(`expected object key at index ${this.i}`);
      }
      const key = this.parseString();
      if (seen.has(key)) {
        throw new Error(`duplicate key ${JSON.stringify(key)}`);
      }
      seen.add(key);
      this.skipWs();
      if (this.text[this.i] !== ":") {
        throw new Error(`expected ':' at index ${this.i}`);
      }
      this.i += 1;
      obj[key] = this.parseValue();
      this.skipWs();
      const c = this.text[this.i];
      if (c === ",") {
        this.i += 1;
        continue;
      }
      if (c === "}") {
        this.i += 1;
        return obj;
      }
      throw new Error(`expected ',' or '}' at index ${this.i}`);
    }
  }

  parseArray() {
    this.i += 1; // [
    this.skipWs();
    /** @type {unknown[]} */
    const arr = [];
    if (this.text[this.i] === "]") {
      this.i += 1;
      return arr;
    }
    while (true) {
      arr.push(this.parseValue());
      this.skipWs();
      const c = this.text[this.i];
      if (c === ",") {
        this.i += 1;
        continue;
      }
      if (c === "]") {
        this.i += 1;
        return arr;
      }
      throw new Error(`expected ',' or ']' at index ${this.i}`);
    }
  }

  parseString() {
    this.i += 1; // opening quote
    let out = "";
    while (this.i < this.text.length) {
      const c = this.text[this.i];
      this.i += 1;
      if (c === '"') return out;
      if (c === "\\") {
        if (this.eof()) throw new Error("unterminated escape");
        const e = this.text[this.i];
        this.i += 1;
        if (e === '"' || e === "\\" || e === "/") out += e;
        else if (e === "b") out += "\b";
        else if (e === "f") out += "\f";
        else if (e === "n") out += "\n";
        else if (e === "r") out += "\r";
        else if (e === "t") out += "\t";
        else if (e === "u") {
          const hex = this.text.slice(this.i, this.i + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
            throw new Error(`invalid unicode escape at index ${this.i}`);
          }
          out += String.fromCharCode(Number.parseInt(hex, 16));
          this.i += 4;
        } else {
          throw new Error(`invalid escape \\${e}`);
        }
        continue;
      }
      if (c.charCodeAt(0) < 0x20) {
        throw new Error("unescaped control character in string");
      }
      out += c;
    }
    throw new Error("unterminated string");
  }

  parseNumber() {
    const start = this.i;
    if (this.text[this.i] === "-") this.i += 1;
    if (this.text[this.i] === "0") {
      this.i += 1;
    } else if (this.text[this.i] >= "1" && this.text[this.i] <= "9") {
      this.i += 1;
      while (this.text[this.i] >= "0" && this.text[this.i] <= "9") this.i += 1;
    } else {
      throw new Error(`invalid number at index ${start}`);
    }
    if (this.text[this.i] === ".") {
      this.i += 1;
      if (!(this.text[this.i] >= "0" && this.text[this.i] <= "9")) {
        throw new Error(`invalid number at index ${start}`);
      }
      while (this.text[this.i] >= "0" && this.text[this.i] <= "9") this.i += 1;
    }
    if (this.text[this.i] === "e" || this.text[this.i] === "E") {
      this.i += 1;
      if (this.text[this.i] === "+" || this.text[this.i] === "-") this.i += 1;
      if (!(this.text[this.i] >= "0" && this.text[this.i] <= "9")) {
        throw new Error(`invalid number at index ${start}`);
      }
      while (this.text[this.i] >= "0" && this.text[this.i] <= "9") this.i += 1;
    }
    const raw = this.text.slice(start, this.i);
    const n = Number(raw);
    if (!Number.isFinite(n)) throw new Error(`invalid number ${raw}`);
    return n;
  }

  /**
   * @param {string} lit
   * @param {unknown} value
   */
  parseLiteral(lit, value) {
    if (this.text.slice(this.i, this.i + lit.length) !== lit) {
      throw new Error(`invalid literal at index ${this.i}`);
    }
    this.i += lit.length;
    return value;
  }
}
