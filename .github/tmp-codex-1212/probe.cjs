var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __esm = (fn, res, err) => function __init() {
  if (err) throw err[0];
  try {
    return fn && (res = (0, fn[__getOwnPropNames(fn)[0]])(fn = 0)), res;
  } catch (e) {
    throw err = [e], e;
  }
};
var __commonJS = (cb, mod) => function __require() {
  try {
    return mod || (0, cb[__getOwnPropNames(cb)[0]])((mod = { exports: {} }).exports, mod), mod.exports;
  } catch (e) {
    throw mod = 0, e;
  }
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));

// node_modules/@iarna/toml/lib/parser.js
var require_parser = __commonJS({
  "node_modules/@iarna/toml/lib/parser.js"(exports2, module2) {
    "use strict";
    var ParserEND = 1114112;
    var ParserError = class _ParserError extends Error {
      /* istanbul ignore next */
      constructor(msg, filename, linenumber) {
        super("[ParserError] " + msg, filename, linenumber);
        this.name = "ParserError";
        this.code = "ParserError";
        if (Error.captureStackTrace) Error.captureStackTrace(this, _ParserError);
      }
    };
    var State = class {
      constructor(parser) {
        this.parser = parser;
        this.buf = "";
        this.returned = null;
        this.result = null;
        this.resultTable = null;
        this.resultArr = null;
      }
    };
    var Parser = class {
      constructor() {
        this.pos = 0;
        this.col = 0;
        this.line = 0;
        this.obj = {};
        this.ctx = this.obj;
        this.stack = [];
        this._buf = "";
        this.char = null;
        this.ii = 0;
        this.state = new State(this.parseStart);
      }
      parse(str) {
        if (str.length === 0 || str.length == null) return;
        this._buf = String(str);
        this.ii = -1;
        this.char = -1;
        let getNext;
        while (getNext === false || this.nextChar()) {
          getNext = this.runOne();
        }
        this._buf = null;
      }
      nextChar() {
        if (this.char === 10) {
          ++this.line;
          this.col = -1;
        }
        ++this.ii;
        this.char = this._buf.codePointAt(this.ii);
        ++this.pos;
        ++this.col;
        return this.haveBuffer();
      }
      haveBuffer() {
        return this.ii < this._buf.length;
      }
      runOne() {
        return this.state.parser.call(this, this.state.returned);
      }
      finish() {
        this.char = ParserEND;
        let last;
        do {
          last = this.state.parser;
          this.runOne();
        } while (this.state.parser !== last);
        this.ctx = null;
        this.state = null;
        this._buf = null;
        return this.obj;
      }
      next(fn) {
        if (typeof fn !== "function") throw new ParserError("Tried to set state to non-existent state: " + JSON.stringify(fn));
        this.state.parser = fn;
      }
      goto(fn) {
        this.next(fn);
        return this.runOne();
      }
      call(fn, returnWith) {
        if (returnWith) this.next(returnWith);
        this.stack.push(this.state);
        this.state = new State(fn);
      }
      callNow(fn, returnWith) {
        this.call(fn, returnWith);
        return this.runOne();
      }
      return(value) {
        if (this.stack.length === 0) throw this.error(new ParserError("Stack underflow"));
        if (value === void 0) value = this.state.buf;
        this.state = this.stack.pop();
        this.state.returned = value;
      }
      returnNow(value) {
        this.return(value);
        return this.runOne();
      }
      consume() {
        if (this.char === ParserEND) throw this.error(new ParserError("Unexpected end-of-buffer"));
        this.state.buf += this._buf[this.ii];
      }
      error(err) {
        err.line = this.line;
        err.col = this.col;
        err.pos = this.pos;
        return err;
      }
      /* istanbul ignore next */
      parseStart() {
        throw new ParserError("Must declare a parseStart method");
      }
    };
    Parser.END = ParserEND;
    Parser.Error = ParserError;
    module2.exports = Parser;
  }
});

// node_modules/@iarna/toml/lib/create-datetime.js
var require_create_datetime = __commonJS({
  "node_modules/@iarna/toml/lib/create-datetime.js"(exports2, module2) {
    "use strict";
    module2.exports = (value) => {
      const date = new Date(value);
      if (isNaN(date)) {
        throw new TypeError("Invalid Datetime");
      } else {
        return date;
      }
    };
  }
});

// node_modules/@iarna/toml/lib/format-num.js
var require_format_num = __commonJS({
  "node_modules/@iarna/toml/lib/format-num.js"(exports2, module2) {
    "use strict";
    module2.exports = (d, num) => {
      num = String(num);
      while (num.length < d) num = "0" + num;
      return num;
    };
  }
});

// node_modules/@iarna/toml/lib/create-datetime-float.js
var require_create_datetime_float = __commonJS({
  "node_modules/@iarna/toml/lib/create-datetime-float.js"(exports2, module2) {
    "use strict";
    var f = require_format_num();
    var FloatingDateTime = class extends Date {
      constructor(value) {
        super(value + "Z");
        this.isFloating = true;
      }
      toISOString() {
        const date = `${this.getUTCFullYear()}-${f(2, this.getUTCMonth() + 1)}-${f(2, this.getUTCDate())}`;
        const time = `${f(2, this.getUTCHours())}:${f(2, this.getUTCMinutes())}:${f(2, this.getUTCSeconds())}.${f(3, this.getUTCMilliseconds())}`;
        return `${date}T${time}`;
      }
    };
    module2.exports = (value) => {
      const date = new FloatingDateTime(value);
      if (isNaN(date)) {
        throw new TypeError("Invalid Datetime");
      } else {
        return date;
      }
    };
  }
});

// node_modules/@iarna/toml/lib/create-date.js
var require_create_date = __commonJS({
  "node_modules/@iarna/toml/lib/create-date.js"(exports2, module2) {
    "use strict";
    var f = require_format_num();
    var DateTime = global.Date;
    var Date2 = class extends DateTime {
      constructor(value) {
        super(value);
        this.isDate = true;
      }
      toISOString() {
        return `${this.getUTCFullYear()}-${f(2, this.getUTCMonth() + 1)}-${f(2, this.getUTCDate())}`;
      }
    };
    module2.exports = (value) => {
      const date = new Date2(value);
      if (isNaN(date)) {
        throw new TypeError("Invalid Datetime");
      } else {
        return date;
      }
    };
  }
});

// node_modules/@iarna/toml/lib/create-time.js
var require_create_time = __commonJS({
  "node_modules/@iarna/toml/lib/create-time.js"(exports2, module2) {
    "use strict";
    var f = require_format_num();
    var Time = class extends Date {
      constructor(value) {
        super(`0000-01-01T${value}Z`);
        this.isTime = true;
      }
      toISOString() {
        return `${f(2, this.getUTCHours())}:${f(2, this.getUTCMinutes())}:${f(2, this.getUTCSeconds())}.${f(3, this.getUTCMilliseconds())}`;
      }
    };
    module2.exports = (value) => {
      const date = new Time(value);
      if (isNaN(date)) {
        throw new TypeError("Invalid Datetime");
      } else {
        return date;
      }
    };
  }
});

// node_modules/@iarna/toml/lib/toml-parser.js
var require_toml_parser = __commonJS({
  "node_modules/@iarna/toml/lib/toml-parser.js"(exports, module) {
    "use strict";
    module.exports = makeParserClass(require_parser());
    module.exports.makeParserClass = makeParserClass;
    var TomlError = class _TomlError extends Error {
      constructor(msg) {
        super(msg);
        this.name = "TomlError";
        if (Error.captureStackTrace) Error.captureStackTrace(this, _TomlError);
        this.fromTOML = true;
        this.wrapped = null;
      }
    };
    TomlError.wrap = (err) => {
      const terr = new TomlError(err.message);
      terr.code = err.code;
      terr.wrapped = err;
      return terr;
    };
    module.exports.TomlError = TomlError;
    var createDateTime = require_create_datetime();
    var createDateTimeFloat = require_create_datetime_float();
    var createDate = require_create_date();
    var createTime = require_create_time();
    var CTRL_I = 9;
    var CTRL_J = 10;
    var CTRL_M = 13;
    var CTRL_CHAR_BOUNDARY = 31;
    var CHAR_SP = 32;
    var CHAR_QUOT = 34;
    var CHAR_NUM = 35;
    var CHAR_APOS = 39;
    var CHAR_PLUS = 43;
    var CHAR_COMMA = 44;
    var CHAR_HYPHEN = 45;
    var CHAR_PERIOD = 46;
    var CHAR_0 = 48;
    var CHAR_1 = 49;
    var CHAR_7 = 55;
    var CHAR_9 = 57;
    var CHAR_COLON = 58;
    var CHAR_EQUALS = 61;
    var CHAR_A = 65;
    var CHAR_E = 69;
    var CHAR_F = 70;
    var CHAR_T = 84;
    var CHAR_U = 85;
    var CHAR_Z = 90;
    var CHAR_LOWBAR = 95;
    var CHAR_a = 97;
    var CHAR_b = 98;
    var CHAR_e = 101;
    var CHAR_f = 102;
    var CHAR_i = 105;
    var CHAR_l = 108;
    var CHAR_n = 110;
    var CHAR_o = 111;
    var CHAR_r = 114;
    var CHAR_s = 115;
    var CHAR_t = 116;
    var CHAR_u = 117;
    var CHAR_x = 120;
    var CHAR_z = 122;
    var CHAR_LCUB = 123;
    var CHAR_RCUB = 125;
    var CHAR_LSQB = 91;
    var CHAR_BSOL = 92;
    var CHAR_RSQB = 93;
    var CHAR_DEL = 127;
    var SURROGATE_FIRST = 55296;
    var SURROGATE_LAST = 57343;
    var escapes = {
      [CHAR_b]: "\b",
      [CHAR_t]: "	",
      [CHAR_n]: "\n",
      [CHAR_f]: "\f",
      [CHAR_r]: "\r",
      [CHAR_QUOT]: '"',
      [CHAR_BSOL]: "\\"
    };
    function isDigit(cp) {
      return cp >= CHAR_0 && cp <= CHAR_9;
    }
    function isHexit(cp) {
      return cp >= CHAR_A && cp <= CHAR_F || cp >= CHAR_a && cp <= CHAR_f || cp >= CHAR_0 && cp <= CHAR_9;
    }
    function isBit(cp) {
      return cp === CHAR_1 || cp === CHAR_0;
    }
    function isOctit(cp) {
      return cp >= CHAR_0 && cp <= CHAR_7;
    }
    function isAlphaNumQuoteHyphen(cp) {
      return cp >= CHAR_A && cp <= CHAR_Z || cp >= CHAR_a && cp <= CHAR_z || cp >= CHAR_0 && cp <= CHAR_9 || cp === CHAR_APOS || cp === CHAR_QUOT || cp === CHAR_LOWBAR || cp === CHAR_HYPHEN;
    }
    function isAlphaNumHyphen(cp) {
      return cp >= CHAR_A && cp <= CHAR_Z || cp >= CHAR_a && cp <= CHAR_z || cp >= CHAR_0 && cp <= CHAR_9 || cp === CHAR_LOWBAR || cp === CHAR_HYPHEN;
    }
    var _type = /* @__PURE__ */ Symbol("type");
    var _declared = /* @__PURE__ */ Symbol("declared");
    var hasOwnProperty = Object.prototype.hasOwnProperty;
    var defineProperty = Object.defineProperty;
    var descriptor = { configurable: true, enumerable: true, writable: true, value: void 0 };
    function hasKey(obj, key) {
      if (hasOwnProperty.call(obj, key)) return true;
      if (key === "__proto__") defineProperty(obj, "__proto__", descriptor);
      return false;
    }
    var INLINE_TABLE = /* @__PURE__ */ Symbol("inline-table");
    function InlineTable() {
      return Object.defineProperties({}, {
        [_type]: { value: INLINE_TABLE }
      });
    }
    function isInlineTable(obj) {
      if (obj === null || typeof obj !== "object") return false;
      return obj[_type] === INLINE_TABLE;
    }
    var TABLE = /* @__PURE__ */ Symbol("table");
    function Table() {
      return Object.defineProperties({}, {
        [_type]: { value: TABLE },
        [_declared]: { value: false, writable: true }
      });
    }
    function isTable(obj) {
      if (obj === null || typeof obj !== "object") return false;
      return obj[_type] === TABLE;
    }
    var _contentType = /* @__PURE__ */ Symbol("content-type");
    var INLINE_LIST = /* @__PURE__ */ Symbol("inline-list");
    function InlineList(type) {
      return Object.defineProperties([], {
        [_type]: { value: INLINE_LIST },
        [_contentType]: { value: type }
      });
    }
    function isInlineList(obj) {
      if (obj === null || typeof obj !== "object") return false;
      return obj[_type] === INLINE_LIST;
    }
    var LIST = /* @__PURE__ */ Symbol("list");
    function List() {
      return Object.defineProperties([], {
        [_type]: { value: LIST }
      });
    }
    function isList(obj) {
      if (obj === null || typeof obj !== "object") return false;
      return obj[_type] === LIST;
    }
    var _custom;
    try {
      const utilInspect = eval("require('util').inspect");
      _custom = utilInspect.custom;
    } catch (_) {
    }
    var _inspect = _custom || "inspect";
    var BoxedBigInt = class {
      constructor(value) {
        try {
          this.value = global.BigInt.asIntN(64, value);
        } catch (_) {
          this.value = null;
        }
        Object.defineProperty(this, _type, { value: INTEGER });
      }
      isNaN() {
        return this.value === null;
      }
      /* istanbul ignore next */
      toString() {
        return String(this.value);
      }
      /* istanbul ignore next */
      [_inspect]() {
        return `[BigInt: ${this.toString()}]}`;
      }
      valueOf() {
        return this.value;
      }
    };
    var INTEGER = /* @__PURE__ */ Symbol("integer");
    function Integer(value) {
      let num = Number(value);
      if (Object.is(num, -0)) num = 0;
      if (global.BigInt && !Number.isSafeInteger(num)) {
        return new BoxedBigInt(value);
      } else {
        return Object.defineProperties(new Number(num), {
          isNaN: { value: function() {
            return isNaN(this);
          } },
          [_type]: { value: INTEGER },
          [_inspect]: { value: () => `[Integer: ${value}]` }
        });
      }
    }
    function isInteger(obj) {
      if (obj === null || typeof obj !== "object") return false;
      return obj[_type] === INTEGER;
    }
    var FLOAT = /* @__PURE__ */ Symbol("float");
    function Float(value) {
      return Object.defineProperties(new Number(value), {
        [_type]: { value: FLOAT },
        [_inspect]: { value: () => `[Float: ${value}]` }
      });
    }
    function isFloat(obj) {
      if (obj === null || typeof obj !== "object") return false;
      return obj[_type] === FLOAT;
    }
    function tomlType(value) {
      const type = typeof value;
      if (type === "object") {
        if (value === null) return "null";
        if (value instanceof Date) return "datetime";
        if (_type in value) {
          switch (value[_type]) {
            case INLINE_TABLE:
              return "inline-table";
            case INLINE_LIST:
              return "inline-list";
            /* istanbul ignore next */
            case TABLE:
              return "table";
            /* istanbul ignore next */
            case LIST:
              return "list";
            case FLOAT:
              return "float";
            case INTEGER:
              return "integer";
          }
        }
      }
      return type;
    }
    function makeParserClass(Parser) {
      class TOMLParser extends Parser {
        constructor() {
          super();
          this.ctx = this.obj = Table();
        }
        /* MATCH HELPER */
        atEndOfWord() {
          return this.char === CHAR_NUM || this.char === CTRL_I || this.char === CHAR_SP || this.atEndOfLine();
        }
        atEndOfLine() {
          return this.char === Parser.END || this.char === CTRL_J || this.char === CTRL_M;
        }
        parseStart() {
          if (this.char === Parser.END) {
            return null;
          } else if (this.char === CHAR_LSQB) {
            return this.call(this.parseTableOrList);
          } else if (this.char === CHAR_NUM) {
            return this.call(this.parseComment);
          } else if (this.char === CTRL_J || this.char === CHAR_SP || this.char === CTRL_I || this.char === CTRL_M) {
            return null;
          } else if (isAlphaNumQuoteHyphen(this.char)) {
            return this.callNow(this.parseAssignStatement);
          } else {
            throw this.error(new TomlError(`Unknown character "${this.char}"`));
          }
        }
        // HELPER, this strips any whitespace and comments to the end of the line
        // then RETURNS. Last state in a production.
        parseWhitespaceToEOL() {
          if (this.char === CHAR_SP || this.char === CTRL_I || this.char === CTRL_M) {
            return null;
          } else if (this.char === CHAR_NUM) {
            return this.goto(this.parseComment);
          } else if (this.char === Parser.END || this.char === CTRL_J) {
            return this.return();
          } else {
            throw this.error(new TomlError("Unexpected character, expected only whitespace or comments till end of line"));
          }
        }
        /* ASSIGNMENT: key = value */
        parseAssignStatement() {
          return this.callNow(this.parseAssign, this.recordAssignStatement);
        }
        recordAssignStatement(kv) {
          let target = this.ctx;
          let finalKey = kv.key.pop();
          for (let kw of kv.key) {
            if (hasKey(target, kw) && (!isTable(target[kw]) || target[kw][_declared])) {
              throw this.error(new TomlError("Can't redefine existing key"));
            }
            target = target[kw] = target[kw] || Table();
          }
          if (hasKey(target, finalKey)) {
            throw this.error(new TomlError("Can't redefine existing key"));
          }
          if (isInteger(kv.value) || isFloat(kv.value)) {
            target[finalKey] = kv.value.valueOf();
          } else {
            target[finalKey] = kv.value;
          }
          return this.goto(this.parseWhitespaceToEOL);
        }
        /* ASSSIGNMENT expression, key = value possibly inside an inline table */
        parseAssign() {
          return this.callNow(this.parseKeyword, this.recordAssignKeyword);
        }
        recordAssignKeyword(key) {
          if (this.state.resultTable) {
            this.state.resultTable.push(key);
          } else {
            this.state.resultTable = [key];
          }
          return this.goto(this.parseAssignKeywordPreDot);
        }
        parseAssignKeywordPreDot() {
          if (this.char === CHAR_PERIOD) {
            return this.next(this.parseAssignKeywordPostDot);
          } else if (this.char !== CHAR_SP && this.char !== CTRL_I) {
            return this.goto(this.parseAssignEqual);
          }
        }
        parseAssignKeywordPostDot() {
          if (this.char !== CHAR_SP && this.char !== CTRL_I) {
            return this.callNow(this.parseKeyword, this.recordAssignKeyword);
          }
        }
        parseAssignEqual() {
          if (this.char === CHAR_EQUALS) {
            return this.next(this.parseAssignPreValue);
          } else {
            throw this.error(new TomlError('Invalid character, expected "="'));
          }
        }
        parseAssignPreValue() {
          if (this.char === CHAR_SP || this.char === CTRL_I) {
            return null;
          } else {
            return this.callNow(this.parseValue, this.recordAssignValue);
          }
        }
        recordAssignValue(value) {
          return this.returnNow({ key: this.state.resultTable, value });
        }
        /* COMMENTS: #...eol */
        parseComment() {
          do {
            if (this.char === Parser.END || this.char === CTRL_J) {
              return this.return();
            }
          } while (this.nextChar());
        }
        /* TABLES AND LISTS, [foo] and [[foo]] */
        parseTableOrList() {
          if (this.char === CHAR_LSQB) {
            this.next(this.parseList);
          } else {
            return this.goto(this.parseTable);
          }
        }
        /* TABLE [foo.bar.baz] */
        parseTable() {
          this.ctx = this.obj;
          return this.goto(this.parseTableNext);
        }
        parseTableNext() {
          if (this.char === CHAR_SP || this.char === CTRL_I) {
            return null;
          } else {
            return this.callNow(this.parseKeyword, this.parseTableMore);
          }
        }
        parseTableMore(keyword) {
          if (this.char === CHAR_SP || this.char === CTRL_I) {
            return null;
          } else if (this.char === CHAR_RSQB) {
            if (hasKey(this.ctx, keyword) && (!isTable(this.ctx[keyword]) || this.ctx[keyword][_declared])) {
              throw this.error(new TomlError("Can't redefine existing key"));
            } else {
              this.ctx = this.ctx[keyword] = this.ctx[keyword] || Table();
              this.ctx[_declared] = true;
            }
            return this.next(this.parseWhitespaceToEOL);
          } else if (this.char === CHAR_PERIOD) {
            if (!hasKey(this.ctx, keyword)) {
              this.ctx = this.ctx[keyword] = Table();
            } else if (isTable(this.ctx[keyword])) {
              this.ctx = this.ctx[keyword];
            } else if (isList(this.ctx[keyword])) {
              this.ctx = this.ctx[keyword][this.ctx[keyword].length - 1];
            } else {
              throw this.error(new TomlError("Can't redefine existing key"));
            }
            return this.next(this.parseTableNext);
          } else {
            throw this.error(new TomlError("Unexpected character, expected whitespace, . or ]"));
          }
        }
        /* LIST [[a.b.c]] */
        parseList() {
          this.ctx = this.obj;
          return this.goto(this.parseListNext);
        }
        parseListNext() {
          if (this.char === CHAR_SP || this.char === CTRL_I) {
            return null;
          } else {
            return this.callNow(this.parseKeyword, this.parseListMore);
          }
        }
        parseListMore(keyword) {
          if (this.char === CHAR_SP || this.char === CTRL_I) {
            return null;
          } else if (this.char === CHAR_RSQB) {
            if (!hasKey(this.ctx, keyword)) {
              this.ctx[keyword] = List();
            }
            if (isInlineList(this.ctx[keyword])) {
              throw this.error(new TomlError("Can't extend an inline array"));
            } else if (isList(this.ctx[keyword])) {
              const next = Table();
              this.ctx[keyword].push(next);
              this.ctx = next;
            } else {
              throw this.error(new TomlError("Can't redefine an existing key"));
            }
            return this.next(this.parseListEnd);
          } else if (this.char === CHAR_PERIOD) {
            if (!hasKey(this.ctx, keyword)) {
              this.ctx = this.ctx[keyword] = Table();
            } else if (isInlineList(this.ctx[keyword])) {
              throw this.error(new TomlError("Can't extend an inline array"));
            } else if (isInlineTable(this.ctx[keyword])) {
              throw this.error(new TomlError("Can't extend an inline table"));
            } else if (isList(this.ctx[keyword])) {
              this.ctx = this.ctx[keyword][this.ctx[keyword].length - 1];
            } else if (isTable(this.ctx[keyword])) {
              this.ctx = this.ctx[keyword];
            } else {
              throw this.error(new TomlError("Can't redefine an existing key"));
            }
            return this.next(this.parseListNext);
          } else {
            throw this.error(new TomlError("Unexpected character, expected whitespace, . or ]"));
          }
        }
        parseListEnd(keyword) {
          if (this.char === CHAR_RSQB) {
            return this.next(this.parseWhitespaceToEOL);
          } else {
            throw this.error(new TomlError("Unexpected character, expected whitespace, . or ]"));
          }
        }
        /* VALUE string, number, boolean, inline list, inline object */
        parseValue() {
          if (this.char === Parser.END) {
            throw this.error(new TomlError("Key without value"));
          } else if (this.char === CHAR_QUOT) {
            return this.next(this.parseDoubleString);
          }
          if (this.char === CHAR_APOS) {
            return this.next(this.parseSingleString);
          } else if (this.char === CHAR_HYPHEN || this.char === CHAR_PLUS) {
            return this.goto(this.parseNumberSign);
          } else if (this.char === CHAR_i) {
            return this.next(this.parseInf);
          } else if (this.char === CHAR_n) {
            return this.next(this.parseNan);
          } else if (isDigit(this.char)) {
            return this.goto(this.parseNumberOrDateTime);
          } else if (this.char === CHAR_t || this.char === CHAR_f) {
            return this.goto(this.parseBoolean);
          } else if (this.char === CHAR_LSQB) {
            return this.call(this.parseInlineList, this.recordValue);
          } else if (this.char === CHAR_LCUB) {
            return this.call(this.parseInlineTable, this.recordValue);
          } else {
            throw this.error(new TomlError("Unexpected character, expecting string, number, datetime, boolean, inline array or inline table"));
          }
        }
        recordValue(value) {
          return this.returnNow(value);
        }
        parseInf() {
          if (this.char === CHAR_n) {
            return this.next(this.parseInf2);
          } else {
            throw this.error(new TomlError('Unexpected character, expected "inf", "+inf" or "-inf"'));
          }
        }
        parseInf2() {
          if (this.char === CHAR_f) {
            if (this.state.buf === "-") {
              return this.return(-Infinity);
            } else {
              return this.return(Infinity);
            }
          } else {
            throw this.error(new TomlError('Unexpected character, expected "inf", "+inf" or "-inf"'));
          }
        }
        parseNan() {
          if (this.char === CHAR_a) {
            return this.next(this.parseNan2);
          } else {
            throw this.error(new TomlError('Unexpected character, expected "nan"'));
          }
        }
        parseNan2() {
          if (this.char === CHAR_n) {
            return this.return(NaN);
          } else {
            throw this.error(new TomlError('Unexpected character, expected "nan"'));
          }
        }
        /* KEYS, barewords or basic, literal, or dotted */
        parseKeyword() {
          if (this.char === CHAR_QUOT) {
            return this.next(this.parseBasicString);
          } else if (this.char === CHAR_APOS) {
            return this.next(this.parseLiteralString);
          } else {
            return this.goto(this.parseBareKey);
          }
        }
        /* KEYS: barewords */
        parseBareKey() {
          do {
            if (this.char === Parser.END) {
              throw this.error(new TomlError("Key ended without value"));
            } else if (isAlphaNumHyphen(this.char)) {
              this.consume();
            } else if (this.state.buf.length === 0) {
              throw this.error(new TomlError("Empty bare keys are not allowed"));
            } else {
              return this.returnNow();
            }
          } while (this.nextChar());
        }
        /* STRINGS, single quoted (literal) */
        parseSingleString() {
          if (this.char === CHAR_APOS) {
            return this.next(this.parseLiteralMultiStringMaybe);
          } else {
            return this.goto(this.parseLiteralString);
          }
        }
        parseLiteralString() {
          do {
            if (this.char === CHAR_APOS) {
              return this.return();
            } else if (this.atEndOfLine()) {
              throw this.error(new TomlError("Unterminated string"));
            } else if (this.char === CHAR_DEL || this.char <= CTRL_CHAR_BOUNDARY && this.char !== CTRL_I) {
              throw this.errorControlCharInString();
            } else {
              this.consume();
            }
          } while (this.nextChar());
        }
        parseLiteralMultiStringMaybe() {
          if (this.char === CHAR_APOS) {
            return this.next(this.parseLiteralMultiString);
          } else {
            return this.returnNow();
          }
        }
        parseLiteralMultiString() {
          if (this.char === CTRL_M) {
            return null;
          } else if (this.char === CTRL_J) {
            return this.next(this.parseLiteralMultiStringContent);
          } else {
            return this.goto(this.parseLiteralMultiStringContent);
          }
        }
        parseLiteralMultiStringContent() {
          do {
            if (this.char === CHAR_APOS) {
              return this.next(this.parseLiteralMultiEnd);
            } else if (this.char === Parser.END) {
              throw this.error(new TomlError("Unterminated multi-line string"));
            } else if (this.char === CHAR_DEL || this.char <= CTRL_CHAR_BOUNDARY && this.char !== CTRL_I && this.char !== CTRL_J && this.char !== CTRL_M) {
              throw this.errorControlCharInString();
            } else {
              this.consume();
            }
          } while (this.nextChar());
        }
        parseLiteralMultiEnd() {
          if (this.char === CHAR_APOS) {
            return this.next(this.parseLiteralMultiEnd2);
          } else {
            this.state.buf += "'";
            return this.goto(this.parseLiteralMultiStringContent);
          }
        }
        parseLiteralMultiEnd2() {
          if (this.char === CHAR_APOS) {
            return this.return();
          } else {
            this.state.buf += "''";
            return this.goto(this.parseLiteralMultiStringContent);
          }
        }
        /* STRINGS double quoted */
        parseDoubleString() {
          if (this.char === CHAR_QUOT) {
            return this.next(this.parseMultiStringMaybe);
          } else {
            return this.goto(this.parseBasicString);
          }
        }
        parseBasicString() {
          do {
            if (this.char === CHAR_BSOL) {
              return this.call(this.parseEscape, this.recordEscapeReplacement);
            } else if (this.char === CHAR_QUOT) {
              return this.return();
            } else if (this.atEndOfLine()) {
              throw this.error(new TomlError("Unterminated string"));
            } else if (this.char === CHAR_DEL || this.char <= CTRL_CHAR_BOUNDARY && this.char !== CTRL_I) {
              throw this.errorControlCharInString();
            } else {
              this.consume();
            }
          } while (this.nextChar());
        }
        recordEscapeReplacement(replacement) {
          this.state.buf += replacement;
          return this.goto(this.parseBasicString);
        }
        parseMultiStringMaybe() {
          if (this.char === CHAR_QUOT) {
            return this.next(this.parseMultiString);
          } else {
            return this.returnNow();
          }
        }
        parseMultiString() {
          if (this.char === CTRL_M) {
            return null;
          } else if (this.char === CTRL_J) {
            return this.next(this.parseMultiStringContent);
          } else {
            return this.goto(this.parseMultiStringContent);
          }
        }
        parseMultiStringContent() {
          do {
            if (this.char === CHAR_BSOL) {
              return this.call(this.parseMultiEscape, this.recordMultiEscapeReplacement);
            } else if (this.char === CHAR_QUOT) {
              return this.next(this.parseMultiEnd);
            } else if (this.char === Parser.END) {
              throw this.error(new TomlError("Unterminated multi-line string"));
            } else if (this.char === CHAR_DEL || this.char <= CTRL_CHAR_BOUNDARY && this.char !== CTRL_I && this.char !== CTRL_J && this.char !== CTRL_M) {
              throw this.errorControlCharInString();
            } else {
              this.consume();
            }
          } while (this.nextChar());
        }
        errorControlCharInString() {
          let displayCode = "\\u00";
          if (this.char < 16) {
            displayCode += "0";
          }
          displayCode += this.char.toString(16);
          return this.error(new TomlError(`Control characters (codes < 0x1f and 0x7f) are not allowed in strings, use ${displayCode} instead`));
        }
        recordMultiEscapeReplacement(replacement) {
          this.state.buf += replacement;
          return this.goto(this.parseMultiStringContent);
        }
        parseMultiEnd() {
          if (this.char === CHAR_QUOT) {
            return this.next(this.parseMultiEnd2);
          } else {
            this.state.buf += '"';
            return this.goto(this.parseMultiStringContent);
          }
        }
        parseMultiEnd2() {
          if (this.char === CHAR_QUOT) {
            return this.return();
          } else {
            this.state.buf += '""';
            return this.goto(this.parseMultiStringContent);
          }
        }
        parseMultiEscape() {
          if (this.char === CTRL_M || this.char === CTRL_J) {
            return this.next(this.parseMultiTrim);
          } else if (this.char === CHAR_SP || this.char === CTRL_I) {
            return this.next(this.parsePreMultiTrim);
          } else {
            return this.goto(this.parseEscape);
          }
        }
        parsePreMultiTrim() {
          if (this.char === CHAR_SP || this.char === CTRL_I) {
            return null;
          } else if (this.char === CTRL_M || this.char === CTRL_J) {
            return this.next(this.parseMultiTrim);
          } else {
            throw this.error(new TomlError("Can't escape whitespace"));
          }
        }
        parseMultiTrim() {
          if (this.char === CTRL_J || this.char === CHAR_SP || this.char === CTRL_I || this.char === CTRL_M) {
            return null;
          } else {
            return this.returnNow();
          }
        }
        parseEscape() {
          if (this.char in escapes) {
            return this.return(escapes[this.char]);
          } else if (this.char === CHAR_u) {
            return this.call(this.parseSmallUnicode, this.parseUnicodeReturn);
          } else if (this.char === CHAR_U) {
            return this.call(this.parseLargeUnicode, this.parseUnicodeReturn);
          } else {
            throw this.error(new TomlError("Unknown escape character: " + this.char));
          }
        }
        parseUnicodeReturn(char) {
          try {
            const codePoint = parseInt(char, 16);
            if (codePoint >= SURROGATE_FIRST && codePoint <= SURROGATE_LAST) {
              throw this.error(new TomlError("Invalid unicode, character in range 0xD800 - 0xDFFF is reserved"));
            }
            return this.returnNow(String.fromCodePoint(codePoint));
          } catch (err) {
            throw this.error(TomlError.wrap(err));
          }
        }
        parseSmallUnicode() {
          if (!isHexit(this.char)) {
            throw this.error(new TomlError("Invalid character in unicode sequence, expected hex"));
          } else {
            this.consume();
            if (this.state.buf.length >= 4) return this.return();
          }
        }
        parseLargeUnicode() {
          if (!isHexit(this.char)) {
            throw this.error(new TomlError("Invalid character in unicode sequence, expected hex"));
          } else {
            this.consume();
            if (this.state.buf.length >= 8) return this.return();
          }
        }
        /* NUMBERS */
        parseNumberSign() {
          this.consume();
          return this.next(this.parseMaybeSignedInfOrNan);
        }
        parseMaybeSignedInfOrNan() {
          if (this.char === CHAR_i) {
            return this.next(this.parseInf);
          } else if (this.char === CHAR_n) {
            return this.next(this.parseNan);
          } else {
            return this.callNow(this.parseNoUnder, this.parseNumberIntegerStart);
          }
        }
        parseNumberIntegerStart() {
          if (this.char === CHAR_0) {
            this.consume();
            return this.next(this.parseNumberIntegerExponentOrDecimal);
          } else {
            return this.goto(this.parseNumberInteger);
          }
        }
        parseNumberIntegerExponentOrDecimal() {
          if (this.char === CHAR_PERIOD) {
            this.consume();
            return this.call(this.parseNoUnder, this.parseNumberFloat);
          } else if (this.char === CHAR_E || this.char === CHAR_e) {
            this.consume();
            return this.next(this.parseNumberExponentSign);
          } else {
            return this.returnNow(Integer(this.state.buf));
          }
        }
        parseNumberInteger() {
          if (isDigit(this.char)) {
            this.consume();
          } else if (this.char === CHAR_LOWBAR) {
            return this.call(this.parseNoUnder);
          } else if (this.char === CHAR_E || this.char === CHAR_e) {
            this.consume();
            return this.next(this.parseNumberExponentSign);
          } else if (this.char === CHAR_PERIOD) {
            this.consume();
            return this.call(this.parseNoUnder, this.parseNumberFloat);
          } else {
            const result = Integer(this.state.buf);
            if (result.isNaN()) {
              throw this.error(new TomlError("Invalid number"));
            } else {
              return this.returnNow(result);
            }
          }
        }
        parseNoUnder() {
          if (this.char === CHAR_LOWBAR || this.char === CHAR_PERIOD || this.char === CHAR_E || this.char === CHAR_e) {
            throw this.error(new TomlError("Unexpected character, expected digit"));
          } else if (this.atEndOfWord()) {
            throw this.error(new TomlError("Incomplete number"));
          }
          return this.returnNow();
        }
        parseNoUnderHexOctBinLiteral() {
          if (this.char === CHAR_LOWBAR || this.char === CHAR_PERIOD) {
            throw this.error(new TomlError("Unexpected character, expected digit"));
          } else if (this.atEndOfWord()) {
            throw this.error(new TomlError("Incomplete number"));
          }
          return this.returnNow();
        }
        parseNumberFloat() {
          if (this.char === CHAR_LOWBAR) {
            return this.call(this.parseNoUnder, this.parseNumberFloat);
          } else if (isDigit(this.char)) {
            this.consume();
          } else if (this.char === CHAR_E || this.char === CHAR_e) {
            this.consume();
            return this.next(this.parseNumberExponentSign);
          } else {
            return this.returnNow(Float(this.state.buf));
          }
        }
        parseNumberExponentSign() {
          if (isDigit(this.char)) {
            return this.goto(this.parseNumberExponent);
          } else if (this.char === CHAR_HYPHEN || this.char === CHAR_PLUS) {
            this.consume();
            this.call(this.parseNoUnder, this.parseNumberExponent);
          } else {
            throw this.error(new TomlError("Unexpected character, expected -, + or digit"));
          }
        }
        parseNumberExponent() {
          if (isDigit(this.char)) {
            this.consume();
          } else if (this.char === CHAR_LOWBAR) {
            return this.call(this.parseNoUnder);
          } else {
            return this.returnNow(Float(this.state.buf));
          }
        }
        /* NUMBERS or DATETIMES  */
        parseNumberOrDateTime() {
          if (this.char === CHAR_0) {
            this.consume();
            return this.next(this.parseNumberBaseOrDateTime);
          } else {
            return this.goto(this.parseNumberOrDateTimeOnly);
          }
        }
        parseNumberOrDateTimeOnly() {
          if (this.char === CHAR_LOWBAR) {
            return this.call(this.parseNoUnder, this.parseNumberInteger);
          } else if (isDigit(this.char)) {
            this.consume();
            if (this.state.buf.length > 4) this.next(this.parseNumberInteger);
          } else if (this.char === CHAR_E || this.char === CHAR_e) {
            this.consume();
            return this.next(this.parseNumberExponentSign);
          } else if (this.char === CHAR_PERIOD) {
            this.consume();
            return this.call(this.parseNoUnder, this.parseNumberFloat);
          } else if (this.char === CHAR_HYPHEN) {
            return this.goto(this.parseDateTime);
          } else if (this.char === CHAR_COLON) {
            return this.goto(this.parseOnlyTimeHour);
          } else {
            return this.returnNow(Integer(this.state.buf));
          }
        }
        parseDateTimeOnly() {
          if (this.state.buf.length < 4) {
            if (isDigit(this.char)) {
              return this.consume();
            } else if (this.char === CHAR_COLON) {
              return this.goto(this.parseOnlyTimeHour);
            } else {
              throw this.error(new TomlError("Expected digit while parsing year part of a date"));
            }
          } else {
            if (this.char === CHAR_HYPHEN) {
              return this.goto(this.parseDateTime);
            } else {
              throw this.error(new TomlError("Expected hyphen (-) while parsing year part of date"));
            }
          }
        }
        parseNumberBaseOrDateTime() {
          if (this.char === CHAR_b) {
            this.consume();
            return this.call(this.parseNoUnderHexOctBinLiteral, this.parseIntegerBin);
          } else if (this.char === CHAR_o) {
            this.consume();
            return this.call(this.parseNoUnderHexOctBinLiteral, this.parseIntegerOct);
          } else if (this.char === CHAR_x) {
            this.consume();
            return this.call(this.parseNoUnderHexOctBinLiteral, this.parseIntegerHex);
          } else if (this.char === CHAR_PERIOD) {
            return this.goto(this.parseNumberInteger);
          } else if (isDigit(this.char)) {
            return this.goto(this.parseDateTimeOnly);
          } else {
            return this.returnNow(Integer(this.state.buf));
          }
        }
        parseIntegerHex() {
          if (isHexit(this.char)) {
            this.consume();
          } else if (this.char === CHAR_LOWBAR) {
            return this.call(this.parseNoUnderHexOctBinLiteral);
          } else {
            const result = Integer(this.state.buf);
            if (result.isNaN()) {
              throw this.error(new TomlError("Invalid number"));
            } else {
              return this.returnNow(result);
            }
          }
        }
        parseIntegerOct() {
          if (isOctit(this.char)) {
            this.consume();
          } else if (this.char === CHAR_LOWBAR) {
            return this.call(this.parseNoUnderHexOctBinLiteral);
          } else {
            const result = Integer(this.state.buf);
            if (result.isNaN()) {
              throw this.error(new TomlError("Invalid number"));
            } else {
              return this.returnNow(result);
            }
          }
        }
        parseIntegerBin() {
          if (isBit(this.char)) {
            this.consume();
          } else if (this.char === CHAR_LOWBAR) {
            return this.call(this.parseNoUnderHexOctBinLiteral);
          } else {
            const result = Integer(this.state.buf);
            if (result.isNaN()) {
              throw this.error(new TomlError("Invalid number"));
            } else {
              return this.returnNow(result);
            }
          }
        }
        /* DATETIME */
        parseDateTime() {
          if (this.state.buf.length < 4) {
            throw this.error(new TomlError("Years less than 1000 must be zero padded to four characters"));
          }
          this.state.result = this.state.buf;
          this.state.buf = "";
          return this.next(this.parseDateMonth);
        }
        parseDateMonth() {
          if (this.char === CHAR_HYPHEN) {
            if (this.state.buf.length < 2) {
              throw this.error(new TomlError("Months less than 10 must be zero padded to two characters"));
            }
            this.state.result += "-" + this.state.buf;
            this.state.buf = "";
            return this.next(this.parseDateDay);
          } else if (isDigit(this.char)) {
            this.consume();
          } else {
            throw this.error(new TomlError("Incomplete datetime"));
          }
        }
        parseDateDay() {
          if (this.char === CHAR_T || this.char === CHAR_SP) {
            if (this.state.buf.length < 2) {
              throw this.error(new TomlError("Days less than 10 must be zero padded to two characters"));
            }
            this.state.result += "-" + this.state.buf;
            this.state.buf = "";
            return this.next(this.parseStartTimeHour);
          } else if (this.atEndOfWord()) {
            return this.returnNow(createDate(this.state.result + "-" + this.state.buf));
          } else if (isDigit(this.char)) {
            this.consume();
          } else {
            throw this.error(new TomlError("Incomplete datetime"));
          }
        }
        parseStartTimeHour() {
          if (this.atEndOfWord()) {
            return this.returnNow(createDate(this.state.result));
          } else {
            return this.goto(this.parseTimeHour);
          }
        }
        parseTimeHour() {
          if (this.char === CHAR_COLON) {
            if (this.state.buf.length < 2) {
              throw this.error(new TomlError("Hours less than 10 must be zero padded to two characters"));
            }
            this.state.result += "T" + this.state.buf;
            this.state.buf = "";
            return this.next(this.parseTimeMin);
          } else if (isDigit(this.char)) {
            this.consume();
          } else {
            throw this.error(new TomlError("Incomplete datetime"));
          }
        }
        parseTimeMin() {
          if (this.state.buf.length < 2 && isDigit(this.char)) {
            this.consume();
          } else if (this.state.buf.length === 2 && this.char === CHAR_COLON) {
            this.state.result += ":" + this.state.buf;
            this.state.buf = "";
            return this.next(this.parseTimeSec);
          } else {
            throw this.error(new TomlError("Incomplete datetime"));
          }
        }
        parseTimeSec() {
          if (isDigit(this.char)) {
            this.consume();
            if (this.state.buf.length === 2) {
              this.state.result += ":" + this.state.buf;
              this.state.buf = "";
              return this.next(this.parseTimeZoneOrFraction);
            }
          } else {
            throw this.error(new TomlError("Incomplete datetime"));
          }
        }
        parseOnlyTimeHour() {
          if (this.char === CHAR_COLON) {
            if (this.state.buf.length < 2) {
              throw this.error(new TomlError("Hours less than 10 must be zero padded to two characters"));
            }
            this.state.result = this.state.buf;
            this.state.buf = "";
            return this.next(this.parseOnlyTimeMin);
          } else {
            throw this.error(new TomlError("Incomplete time"));
          }
        }
        parseOnlyTimeMin() {
          if (this.state.buf.length < 2 && isDigit(this.char)) {
            this.consume();
          } else if (this.state.buf.length === 2 && this.char === CHAR_COLON) {
            this.state.result += ":" + this.state.buf;
            this.state.buf = "";
            return this.next(this.parseOnlyTimeSec);
          } else {
            throw this.error(new TomlError("Incomplete time"));
          }
        }
        parseOnlyTimeSec() {
          if (isDigit(this.char)) {
            this.consume();
            if (this.state.buf.length === 2) {
              return this.next(this.parseOnlyTimeFractionMaybe);
            }
          } else {
            throw this.error(new TomlError("Incomplete time"));
          }
        }
        parseOnlyTimeFractionMaybe() {
          this.state.result += ":" + this.state.buf;
          if (this.char === CHAR_PERIOD) {
            this.state.buf = "";
            this.next(this.parseOnlyTimeFraction);
          } else {
            return this.return(createTime(this.state.result));
          }
        }
        parseOnlyTimeFraction() {
          if (isDigit(this.char)) {
            this.consume();
          } else if (this.atEndOfWord()) {
            if (this.state.buf.length === 0) throw this.error(new TomlError("Expected digit in milliseconds"));
            return this.returnNow(createTime(this.state.result + "." + this.state.buf));
          } else {
            throw this.error(new TomlError("Unexpected character in datetime, expected period (.), minus (-), plus (+) or Z"));
          }
        }
        parseTimeZoneOrFraction() {
          if (this.char === CHAR_PERIOD) {
            this.consume();
            this.next(this.parseDateTimeFraction);
          } else if (this.char === CHAR_HYPHEN || this.char === CHAR_PLUS) {
            this.consume();
            this.next(this.parseTimeZoneHour);
          } else if (this.char === CHAR_Z) {
            this.consume();
            return this.return(createDateTime(this.state.result + this.state.buf));
          } else if (this.atEndOfWord()) {
            return this.returnNow(createDateTimeFloat(this.state.result + this.state.buf));
          } else {
            throw this.error(new TomlError("Unexpected character in datetime, expected period (.), minus (-), plus (+) or Z"));
          }
        }
        parseDateTimeFraction() {
          if (isDigit(this.char)) {
            this.consume();
          } else if (this.state.buf.length === 1) {
            throw this.error(new TomlError("Expected digit in milliseconds"));
          } else if (this.char === CHAR_HYPHEN || this.char === CHAR_PLUS) {
            this.consume();
            this.next(this.parseTimeZoneHour);
          } else if (this.char === CHAR_Z) {
            this.consume();
            return this.return(createDateTime(this.state.result + this.state.buf));
          } else if (this.atEndOfWord()) {
            return this.returnNow(createDateTimeFloat(this.state.result + this.state.buf));
          } else {
            throw this.error(new TomlError("Unexpected character in datetime, expected period (.), minus (-), plus (+) or Z"));
          }
        }
        parseTimeZoneHour() {
          if (isDigit(this.char)) {
            this.consume();
            if (/\d\d$/.test(this.state.buf)) return this.next(this.parseTimeZoneSep);
          } else {
            throw this.error(new TomlError("Unexpected character in datetime, expected digit"));
          }
        }
        parseTimeZoneSep() {
          if (this.char === CHAR_COLON) {
            this.consume();
            this.next(this.parseTimeZoneMin);
          } else {
            throw this.error(new TomlError("Unexpected character in datetime, expected colon"));
          }
        }
        parseTimeZoneMin() {
          if (isDigit(this.char)) {
            this.consume();
            if (/\d\d$/.test(this.state.buf)) return this.return(createDateTime(this.state.result + this.state.buf));
          } else {
            throw this.error(new TomlError("Unexpected character in datetime, expected digit"));
          }
        }
        /* BOOLEAN */
        parseBoolean() {
          if (this.char === CHAR_t) {
            this.consume();
            return this.next(this.parseTrue_r);
          } else if (this.char === CHAR_f) {
            this.consume();
            return this.next(this.parseFalse_a);
          }
        }
        parseTrue_r() {
          if (this.char === CHAR_r) {
            this.consume();
            return this.next(this.parseTrue_u);
          } else {
            throw this.error(new TomlError("Invalid boolean, expected true or false"));
          }
        }
        parseTrue_u() {
          if (this.char === CHAR_u) {
            this.consume();
            return this.next(this.parseTrue_e);
          } else {
            throw this.error(new TomlError("Invalid boolean, expected true or false"));
          }
        }
        parseTrue_e() {
          if (this.char === CHAR_e) {
            return this.return(true);
          } else {
            throw this.error(new TomlError("Invalid boolean, expected true or false"));
          }
        }
        parseFalse_a() {
          if (this.char === CHAR_a) {
            this.consume();
            return this.next(this.parseFalse_l);
          } else {
            throw this.error(new TomlError("Invalid boolean, expected true or false"));
          }
        }
        parseFalse_l() {
          if (this.char === CHAR_l) {
            this.consume();
            return this.next(this.parseFalse_s);
          } else {
            throw this.error(new TomlError("Invalid boolean, expected true or false"));
          }
        }
        parseFalse_s() {
          if (this.char === CHAR_s) {
            this.consume();
            return this.next(this.parseFalse_e);
          } else {
            throw this.error(new TomlError("Invalid boolean, expected true or false"));
          }
        }
        parseFalse_e() {
          if (this.char === CHAR_e) {
            return this.return(false);
          } else {
            throw this.error(new TomlError("Invalid boolean, expected true or false"));
          }
        }
        /* INLINE LISTS */
        parseInlineList() {
          if (this.char === CHAR_SP || this.char === CTRL_I || this.char === CTRL_M || this.char === CTRL_J) {
            return null;
          } else if (this.char === Parser.END) {
            throw this.error(new TomlError("Unterminated inline array"));
          } else if (this.char === CHAR_NUM) {
            return this.call(this.parseComment);
          } else if (this.char === CHAR_RSQB) {
            return this.return(this.state.resultArr || InlineList());
          } else {
            return this.callNow(this.parseValue, this.recordInlineListValue);
          }
        }
        recordInlineListValue(value) {
          if (this.state.resultArr) {
            const listType = this.state.resultArr[_contentType];
            const valueType = tomlType(value);
            if (listType !== valueType) {
              throw this.error(new TomlError(`Inline lists must be a single type, not a mix of ${listType} and ${valueType}`));
            }
          } else {
            this.state.resultArr = InlineList(tomlType(value));
          }
          if (isFloat(value) || isInteger(value)) {
            this.state.resultArr.push(value.valueOf());
          } else {
            this.state.resultArr.push(value);
          }
          return this.goto(this.parseInlineListNext);
        }
        parseInlineListNext() {
          if (this.char === CHAR_SP || this.char === CTRL_I || this.char === CTRL_M || this.char === CTRL_J) {
            return null;
          } else if (this.char === CHAR_NUM) {
            return this.call(this.parseComment);
          } else if (this.char === CHAR_COMMA) {
            return this.next(this.parseInlineList);
          } else if (this.char === CHAR_RSQB) {
            return this.goto(this.parseInlineList);
          } else {
            throw this.error(new TomlError("Invalid character, expected whitespace, comma (,) or close bracket (])"));
          }
        }
        /* INLINE TABLE */
        parseInlineTable() {
          if (this.char === CHAR_SP || this.char === CTRL_I) {
            return null;
          } else if (this.char === Parser.END || this.char === CHAR_NUM || this.char === CTRL_J || this.char === CTRL_M) {
            throw this.error(new TomlError("Unterminated inline array"));
          } else if (this.char === CHAR_RCUB) {
            return this.return(this.state.resultTable || InlineTable());
          } else {
            if (!this.state.resultTable) this.state.resultTable = InlineTable();
            return this.callNow(this.parseAssign, this.recordInlineTableValue);
          }
        }
        recordInlineTableValue(kv) {
          let target = this.state.resultTable;
          let finalKey = kv.key.pop();
          for (let kw of kv.key) {
            if (hasKey(target, kw) && (!isTable(target[kw]) || target[kw][_declared])) {
              throw this.error(new TomlError("Can't redefine existing key"));
            }
            target = target[kw] = target[kw] || Table();
          }
          if (hasKey(target, finalKey)) {
            throw this.error(new TomlError("Can't redefine existing key"));
          }
          if (isInteger(kv.value) || isFloat(kv.value)) {
            target[finalKey] = kv.value.valueOf();
          } else {
            target[finalKey] = kv.value;
          }
          return this.goto(this.parseInlineTableNext);
        }
        parseInlineTableNext() {
          if (this.char === CHAR_SP || this.char === CTRL_I) {
            return null;
          } else if (this.char === Parser.END || this.char === CHAR_NUM || this.char === CTRL_J || this.char === CTRL_M) {
            throw this.error(new TomlError("Unterminated inline array"));
          } else if (this.char === CHAR_COMMA) {
            return this.next(this.parseInlineTable);
          } else if (this.char === CHAR_RCUB) {
            return this.goto(this.parseInlineTable);
          } else {
            throw this.error(new TomlError("Invalid character, expected whitespace, comma (,) or close bracket (])"));
          }
        }
      }
      return TOMLParser;
    }
  }
});

// node_modules/@iarna/toml/parse-pretty-error.js
var require_parse_pretty_error = __commonJS({
  "node_modules/@iarna/toml/parse-pretty-error.js"(exports2, module2) {
    "use strict";
    module2.exports = prettyError;
    function prettyError(err, buf) {
      if (err.pos == null || err.line == null) return err;
      let msg = err.message;
      msg += ` at row ${err.line + 1}, col ${err.col + 1}, pos ${err.pos}:
`;
      if (buf && buf.split) {
        const lines = buf.split(/\n/);
        const lineNumWidth = String(Math.min(lines.length, err.line + 3)).length;
        let linePadding = " ";
        while (linePadding.length < lineNumWidth) linePadding += " ";
        for (let ii = Math.max(0, err.line - 1); ii < Math.min(lines.length, err.line + 2); ++ii) {
          let lineNum = String(ii + 1);
          if (lineNum.length < lineNumWidth) lineNum = " " + lineNum;
          if (err.line === ii) {
            msg += lineNum + "> " + lines[ii] + "\n";
            msg += linePadding + "  ";
            for (let hh = 0; hh < err.col; ++hh) {
              msg += " ";
            }
            msg += "^\n";
          } else {
            msg += lineNum + ": " + lines[ii] + "\n";
          }
        }
      }
      err.message = msg + "\n";
      return err;
    }
  }
});

// node_modules/@iarna/toml/parse-string.js
var require_parse_string = __commonJS({
  "node_modules/@iarna/toml/parse-string.js"(exports2, module2) {
    "use strict";
    module2.exports = parseString;
    var TOMLParser = require_toml_parser();
    var prettyError = require_parse_pretty_error();
    function parseString(str) {
      if (global.Buffer && global.Buffer.isBuffer(str)) {
        str = str.toString("utf8");
      }
      const parser = new TOMLParser();
      try {
        parser.parse(str);
        return parser.finish();
      } catch (err) {
        throw prettyError(err, str);
      }
    }
  }
});

// node_modules/@iarna/toml/parse-async.js
var require_parse_async = __commonJS({
  "node_modules/@iarna/toml/parse-async.js"(exports2, module2) {
    "use strict";
    module2.exports = parseAsync;
    var TOMLParser = require_toml_parser();
    var prettyError = require_parse_pretty_error();
    function parseAsync(str, opts) {
      if (!opts) opts = {};
      const index = 0;
      const blocksize = opts.blocksize || 40960;
      const parser = new TOMLParser();
      return new Promise((resolve, reject) => {
        setImmediate(parseAsyncNext, index, blocksize, resolve, reject);
      });
      function parseAsyncNext(index2, blocksize2, resolve, reject) {
        if (index2 >= str.length) {
          try {
            return resolve(parser.finish());
          } catch (err) {
            return reject(prettyError(err, str));
          }
        }
        try {
          parser.parse(str.slice(index2, index2 + blocksize2));
          setImmediate(parseAsyncNext, index2 + blocksize2, blocksize2, resolve, reject);
        } catch (err) {
          reject(prettyError(err, str));
        }
      }
    }
  }
});

// node_modules/@iarna/toml/parse-stream.js
var require_parse_stream = __commonJS({
  "node_modules/@iarna/toml/parse-stream.js"(exports2, module2) {
    "use strict";
    module2.exports = parseStream;
    var stream = require("stream");
    var TOMLParser = require_toml_parser();
    function parseStream(stm) {
      if (stm) {
        return parseReadable(stm);
      } else {
        return parseTransform(stm);
      }
    }
    function parseReadable(stm) {
      const parser = new TOMLParser();
      stm.setEncoding("utf8");
      return new Promise((resolve, reject) => {
        let readable;
        let ended = false;
        let errored = false;
        function finish() {
          ended = true;
          if (readable) return;
          try {
            resolve(parser.finish());
          } catch (err) {
            reject(err);
          }
        }
        function error(err) {
          errored = true;
          reject(err);
        }
        stm.once("end", finish);
        stm.once("error", error);
        readNext();
        function readNext() {
          readable = true;
          let data;
          while ((data = stm.read()) !== null) {
            try {
              parser.parse(data);
            } catch (err) {
              return error(err);
            }
          }
          readable = false;
          if (ended) return finish();
          if (errored) return;
          stm.once("readable", readNext);
        }
      });
    }
    function parseTransform() {
      const parser = new TOMLParser();
      return new stream.Transform({
        objectMode: true,
        transform(chunk, encoding, cb) {
          try {
            parser.parse(chunk.toString(encoding));
          } catch (err) {
            this.emit("error", err);
          }
          cb();
        },
        flush(cb) {
          try {
            this.push(parser.finish());
          } catch (err) {
            this.emit("error", err);
          }
          cb();
        }
      });
    }
  }
});

// node_modules/@iarna/toml/parse.js
var require_parse = __commonJS({
  "node_modules/@iarna/toml/parse.js"(exports2, module2) {
    "use strict";
    module2.exports = require_parse_string();
    module2.exports.async = require_parse_async();
    module2.exports.stream = require_parse_stream();
    module2.exports.prettyError = require_parse_pretty_error();
  }
});

// node_modules/@iarna/toml/stringify.js
var require_stringify = __commonJS({
  "node_modules/@iarna/toml/stringify.js"(exports2, module2) {
    "use strict";
    module2.exports = stringify2;
    module2.exports.value = stringifyInline;
    function stringify2(obj) {
      if (obj === null) throw typeError("null");
      if (obj === void 0) throw typeError("undefined");
      if (typeof obj !== "object") throw typeError(typeof obj);
      if (typeof obj.toJSON === "function") obj = obj.toJSON();
      if (obj == null) return null;
      const type = tomlType2(obj);
      if (type !== "table") throw typeError(type);
      return stringifyObject("", "", obj);
    }
    function typeError(type) {
      return new Error("Can only stringify objects, not " + type);
    }
    function arrayOneTypeError() {
      return new Error("Array values can't have mixed types");
    }
    function getInlineKeys(obj) {
      return Object.keys(obj).filter((key) => isInline(obj[key]));
    }
    function getComplexKeys(obj) {
      return Object.keys(obj).filter((key) => !isInline(obj[key]));
    }
    function toJSON(obj) {
      let nobj = Array.isArray(obj) ? [] : Object.prototype.hasOwnProperty.call(obj, "__proto__") ? { ["__proto__"]: void 0 } : {};
      for (let prop of Object.keys(obj)) {
        if (obj[prop] && typeof obj[prop].toJSON === "function" && !("toISOString" in obj[prop])) {
          nobj[prop] = obj[prop].toJSON();
        } else {
          nobj[prop] = obj[prop];
        }
      }
      return nobj;
    }
    function stringifyObject(prefix, indent, obj) {
      obj = toJSON(obj);
      var inlineKeys;
      var complexKeys;
      inlineKeys = getInlineKeys(obj);
      complexKeys = getComplexKeys(obj);
      var result = [];
      var inlineIndent = indent || "";
      inlineKeys.forEach((key) => {
        var type = tomlType2(obj[key]);
        if (type !== "undefined" && type !== "null") {
          result.push(inlineIndent + stringifyKey(key) + " = " + stringifyAnyInline(obj[key], true));
        }
      });
      if (result.length > 0) result.push("");
      var complexIndent = prefix && inlineKeys.length > 0 ? indent + "  " : "";
      complexKeys.forEach((key) => {
        result.push(stringifyComplex(prefix, complexIndent, key, obj[key]));
      });
      return result.join("\n");
    }
    function isInline(value) {
      switch (tomlType2(value)) {
        case "undefined":
        case "null":
        case "integer":
        case "nan":
        case "float":
        case "boolean":
        case "string":
        case "datetime":
          return true;
        case "array":
          return value.length === 0 || tomlType2(value[0]) !== "table";
        case "table":
          return Object.keys(value).length === 0;
        /* istanbul ignore next */
        default:
          return false;
      }
    }
    function tomlType2(value) {
      if (value === void 0) {
        return "undefined";
      } else if (value === null) {
        return "null";
      } else if (typeof value === "bigint" || Number.isInteger(value) && !Object.is(value, -0)) {
        return "integer";
      } else if (typeof value === "number") {
        return "float";
      } else if (typeof value === "boolean") {
        return "boolean";
      } else if (typeof value === "string") {
        return "string";
      } else if ("toISOString" in value) {
        return isNaN(value) ? "undefined" : "datetime";
      } else if (Array.isArray(value)) {
        return "array";
      } else {
        return "table";
      }
    }
    function stringifyKey(key) {
      var keyStr = String(key);
      if (/^[-A-Za-z0-9_]+$/.test(keyStr)) {
        return keyStr;
      } else {
        return stringifyBasicString(keyStr);
      }
    }
    function stringifyBasicString(str) {
      return '"' + escapeString(str).replace(/"/g, '\\"') + '"';
    }
    function stringifyLiteralString(str) {
      return "'" + str + "'";
    }
    function numpad(num, str) {
      while (str.length < num) str = "0" + str;
      return str;
    }
    function escapeString(str) {
      return str.replace(/\\/g, "\\\\").replace(/[\b]/g, "\\b").replace(/\t/g, "\\t").replace(/\n/g, "\\n").replace(/\f/g, "\\f").replace(/\r/g, "\\r").replace(/([\u0000-\u001f\u007f])/, (c) => "\\u" + numpad(4, c.codePointAt(0).toString(16)));
    }
    function stringifyMultilineString(str) {
      let escaped = str.split(/\n/).map((str2) => {
        return escapeString(str2).replace(/"(?="")/g, '\\"');
      }).join("\n");
      if (escaped.slice(-1) === '"') escaped += "\\\n";
      return '"""\n' + escaped + '"""';
    }
    function stringifyAnyInline(value, multilineOk) {
      let type = tomlType2(value);
      if (type === "string") {
        if (multilineOk && /\n/.test(value)) {
          type = "string-multiline";
        } else if (!/[\b\t\n\f\r']/.test(value) && /"/.test(value)) {
          type = "string-literal";
        }
      }
      return stringifyInline(value, type);
    }
    function stringifyInline(value, type) {
      if (!type) type = tomlType2(value);
      switch (type) {
        case "string-multiline":
          return stringifyMultilineString(value);
        case "string":
          return stringifyBasicString(value);
        case "string-literal":
          return stringifyLiteralString(value);
        case "integer":
          return stringifyInteger(value);
        case "float":
          return stringifyFloat(value);
        case "boolean":
          return stringifyBoolean(value);
        case "datetime":
          return stringifyDatetime(value);
        case "array":
          return stringifyInlineArray(value.filter((_) => tomlType2(_) !== "null" && tomlType2(_) !== "undefined" && tomlType2(_) !== "nan"));
        case "table":
          return stringifyInlineTable(value);
        /* istanbul ignore next */
        default:
          throw typeError(type);
      }
    }
    function stringifyInteger(value) {
      return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, "_");
    }
    function stringifyFloat(value) {
      if (value === Infinity) {
        return "inf";
      } else if (value === -Infinity) {
        return "-inf";
      } else if (Object.is(value, NaN)) {
        return "nan";
      } else if (Object.is(value, -0)) {
        return "-0.0";
      }
      var chunks = String(value).split(".");
      var int = chunks[0];
      var dec = chunks[1] || 0;
      return stringifyInteger(int) + "." + dec;
    }
    function stringifyBoolean(value) {
      return String(value);
    }
    function stringifyDatetime(value) {
      return value.toISOString();
    }
    function isNumber(type) {
      return type === "float" || type === "integer";
    }
    function arrayType(values) {
      var contentType = tomlType2(values[0]);
      if (values.every((_) => tomlType2(_) === contentType)) return contentType;
      if (values.every((_) => isNumber(tomlType2(_)))) return "float";
      return "mixed";
    }
    function validateArray(values) {
      const type = arrayType(values);
      if (type === "mixed") {
        throw arrayOneTypeError();
      }
      return type;
    }
    function stringifyInlineArray(values) {
      values = toJSON(values);
      const type = validateArray(values);
      var result = "[";
      var stringified = values.map((_) => stringifyInline(_, type));
      if (stringified.join(", ").length > 60 || /\n/.test(stringified)) {
        result += "\n  " + stringified.join(",\n  ") + "\n";
      } else {
        result += " " + stringified.join(", ") + (stringified.length > 0 ? " " : "");
      }
      return result + "]";
    }
    function stringifyInlineTable(value) {
      value = toJSON(value);
      var result = [];
      Object.keys(value).forEach((key) => {
        result.push(stringifyKey(key) + " = " + stringifyAnyInline(value[key], false));
      });
      return "{ " + result.join(", ") + (result.length > 0 ? " " : "") + "}";
    }
    function stringifyComplex(prefix, indent, key, value) {
      var valueType = tomlType2(value);
      if (valueType === "array") {
        return stringifyArrayOfTables(prefix, indent, key, value);
      } else if (valueType === "table") {
        return stringifyComplexTable(prefix, indent, key, value);
      } else {
        throw typeError(valueType);
      }
    }
    function stringifyArrayOfTables(prefix, indent, key, values) {
      values = toJSON(values);
      validateArray(values);
      var firstValueType = tomlType2(values[0]);
      if (firstValueType !== "table") throw typeError(firstValueType);
      var fullKey = prefix + stringifyKey(key);
      var result = "";
      values.forEach((table) => {
        if (result.length > 0) result += "\n";
        result += indent + "[[" + fullKey + "]]\n";
        result += stringifyObject(fullKey + ".", indent, table);
      });
      return result;
    }
    function stringifyComplexTable(prefix, indent, key, value) {
      var fullKey = prefix + stringifyKey(key);
      var result = "";
      if (getInlineKeys(value).length > 0) {
        result += indent + "[" + fullKey + "]\n";
      }
      return result + stringifyObject(fullKey + ".", indent, value);
    }
  }
});

// node_modules/@iarna/toml/toml.js
var require_toml = __commonJS({
  "node_modules/@iarna/toml/toml.js"(exports2) {
    "use strict";
    exports2.parse = require_parse();
    exports2.stringify = require_stringify();
  }
});

// electron/darwin-path-trust.ts
function posixPathComponents(value) {
  const resolved = import_node_path.default.posix.resolve(value);
  const components = ["/"];
  let current = "";
  for (const name of resolved.split("/")) {
    if (!name) continue;
    current = `${current}/${name}`;
    components.push(current);
  }
  return components;
}
function isForeignWritableComponent(stats, effectiveUid) {
  if (stats.isSymbolicLink()) return true;
  if (stats.uid !== 0 && stats.uid !== effectiveUid) return true;
  const permissions = stats.mode & 4095;
  if ((permissions & 2) !== 0) return true;
  return (permissions & 16) !== 0 && !trustedDarwinWriteGids.has(stats.gid);
}
function isDarwinForeignWritablePath(filePath, probe = {}) {
  const lstatSync = probe.lstatSync ?? import_node_fs.default.lstatSync;
  const realpathSync = probe.realpathSync ?? import_node_fs.default.realpathSync;
  const effectiveUid = probe.geteuid?.() ?? process.geteuid?.() ?? -1;
  if (typeof filePath !== "string" || !filePath || filePath.includes("\0")) return true;
  if (!import_node_path.default.posix.isAbsolute(filePath)) return true;
  let resolved;
  try {
    resolved = realpathSync(filePath);
  } catch {
    return true;
  }
  if (typeof resolved !== "string" || !import_node_path.default.posix.isAbsolute(resolved)) return true;
  try {
    for (const component of posixPathComponents(resolved)) {
      if (isForeignWritableComponent(lstatSync(component), effectiveUid)) return true;
    }
  } catch {
    return true;
  }
  return false;
}
var import_node_fs, import_node_path, trustedDarwinWriteGids;
var init_darwin_path_trust = __esm({
  "electron/darwin-path-trust.ts"() {
    "use strict";
    import_node_fs = __toESM(require("node:fs"));
    import_node_path = __toESM(require("node:path"));
    trustedDarwinWriteGids = /* @__PURE__ */ new Set([0, 80]);
  }
});

// electron/linux-path-trust.ts
function parseId(value) {
  return value !== void 0 && /^\d{1,10}$/.test(value) ? Number(value) : null;
}
function parseLinuxAccountDatabase(groupText, passwdText) {
  const uidByName = /* @__PURE__ */ new Map();
  const primaryUidsByGid = /* @__PURE__ */ new Map();
  for (const line of passwdText.split("\n")) {
    if (!line.trim() || line.startsWith("#")) continue;
    if (line.startsWith("+") || line.startsWith("-")) return null;
    const fields = line.split(":");
    const uid = parseId(fields[2]);
    const gid = parseId(fields[3]);
    if (fields.length < 7 || !fields[0] || uid === null || gid === null) return null;
    if (!uidByName.has(fields[0])) uidByName.set(fields[0], uid);
    primaryUidsByGid.set(gid, [...primaryUidsByGid.get(gid) ?? [], uid]);
  }
  const memberNamesByGid = /* @__PURE__ */ new Map();
  for (const line of groupText.split("\n")) {
    if (!line.trim() || line.startsWith("#")) continue;
    if (line.startsWith("+") || line.startsWith("-")) return null;
    const fields = line.split(":");
    const gid = parseId(fields[2]);
    if (fields.length !== 4 || !fields[0] || gid === null) return null;
    const members = fields[3].trim() ? fields[3].trim().split(",").map((name) => name.trim()) : [];
    memberNamesByGid.set(gid, [...memberNamesByGid.get(gid) ?? [], ...members]);
  }
  return { uidByName, memberNamesByGid, primaryUidsByGid };
}
function linuxGroupHoldersAreTrusted(gid, effectiveUid, database) {
  if (!database) return false;
  const members = database.memberNamesByGid.get(gid);
  if (!members) return false;
  const trusted = (uid) => uid === 0 || uid === effectiveUid;
  if (!members.every((name) => trusted(database.uidByName.get(name)))) return false;
  return (database.primaryUidsByGid.get(gid) ?? []).every(trusted);
}
function isRootControlledComponent(stats) {
  return !stats.isSymbolicLink() && stats.uid === 0 && (stats.mode & 18) === 0;
}
function readRootOwnedAccountFile(filePath) {
  let descriptor2 = null;
  try {
    if (!isRootControlledComponent(import_node_fs2.default.lstatSync("/")) || !isRootControlledComponent(import_node_fs2.default.lstatSync("/etc"))) return null;
    descriptor2 = import_node_fs2.default.openSync(filePath, import_node_fs2.default.constants.O_RDONLY | (import_node_fs2.default.constants.O_NOFOLLOW ?? 0));
    const stats = import_node_fs2.default.fstatSync(descriptor2);
    if (!stats.isFile() || stats.uid !== 0 || (stats.mode & 18) !== 0 || stats.size > maximumAccountFileBytes) return null;
    const buffer = Buffer.alloc(stats.size);
    let offset = 0;
    while (offset < buffer.length) {
      const bytesRead = import_node_fs2.default.readSync(descriptor2, buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return offset === buffer.length ? buffer.toString("utf8") : null;
  } catch {
    return null;
  } finally {
    if (descriptor2 !== null) {
      try {
        import_node_fs2.default.closeSync(descriptor2);
      } catch {
      }
    }
  }
}
function hasDotSegment(filePath) {
  return filePath.split("/").some((segment) => segment === "." || segment === "..");
}
function isLinuxForeignWritablePath(filePath, probe = {}) {
  const lstatSync = probe.lstatSync ?? import_node_fs2.default.lstatSync;
  const realpathSync = probe.realpathSync ?? import_node_fs2.default.realpathSync;
  const readAccountFile = probe.readAccountFile ?? readRootOwnedAccountFile;
  const effectiveUid = probe.geteuid?.() ?? process.geteuid?.() ?? -1;
  if (typeof filePath !== "string" || !filePath || filePath.includes("\0")) return true;
  if (!import_node_path2.default.posix.isAbsolute(filePath) || hasDotSegment(filePath)) return true;
  let database;
  const groupIsTrusted = (gid) => {
    if (gid === 0) return true;
    if (database === void 0) {
      const groupText = readAccountFile("/etc/group");
      const passwdText = groupText === null ? null : readAccountFile("/etc/passwd");
      database = groupText === null || passwdText === null ? null : parseLinuxAccountDatabase(groupText, passwdText);
    }
    return linuxGroupHoldersAreTrusted(gid, effectiveUid, database);
  };
  const isForeignWritable = (stats, linkAllowed) => {
    if (stats.uid !== 0 && stats.uid !== effectiveUid) return true;
    if (stats.isSymbolicLink()) {
      return !linkAllowed;
    }
    const permissions = stats.mode & 4095;
    if ((permissions & 2) !== 0) return true;
    return (permissions & 16) !== 0 && !groupIsTrusted(stats.gid);
  };
  let resolved;
  try {
    resolved = realpathSync(filePath);
  } catch {
    return true;
  }
  if (typeof resolved !== "string" || !import_node_path2.default.posix.isAbsolute(resolved)) return true;
  try {
    for (const component of posixPathComponents(filePath)) {
      if (isForeignWritable(lstatSync(component), true)) return true;
    }
    if (resolved !== import_node_path2.default.posix.resolve(filePath)) {
      for (const component of posixPathComponents(resolved)) {
        if (isForeignWritable(lstatSync(component), false)) return true;
      }
    }
  } catch {
    return true;
  }
  return false;
}
var import_node_fs2, import_node_path2, maximumAccountFileBytes;
var init_linux_path_trust = __esm({
  "electron/linux-path-trust.ts"() {
    "use strict";
    import_node_fs2 = __toESM(require("node:fs"));
    import_node_path2 = __toESM(require("node:path"));
    init_darwin_path_trust();
    maximumAccountFileBytes = 4 * 1024 * 1024;
  }
});

// electron/awake-deadline.ts
var init_awake_deadline = __esm({
  "electron/awake-deadline.ts"() {
    "use strict";
  }
});

// electron/cli-exit-hint.ts
var init_cli_exit_hint = __esm({
  "electron/cli-exit-hint.ts"() {
    "use strict";
  }
});

// electron/powershell-module-imports.ts
function moduleNameLiteral(name) {
  if (!/^[A-Za-z][A-Za-z0-9.]*$/.test(name)) throw new Error(`PowerShell \u6A21\u5757\u540D\u65E0\u6548\uFF1A${name}`);
  return `'${name}'`;
}
function buildPowerShellModuleImportStatement(modules) {
  const ordered = [powerShellUtilityModule, ...modules.filter((name) => name !== powerShellUtilityModule)];
  return `Import-Module -Name ${ordered.map(moduleNameLiteral).join(", ")} -ErrorAction SilentlyContinue`;
}
var powerShellUtilityModule;
var init_powershell_module_imports = __esm({
  "electron/powershell-module-imports.ts"() {
    "use strict";
    powerShellUtilityModule = "Microsoft.PowerShell.Utility";
  }
});

// electron/windows-system-root.ts
function absoluteWindowsDirectory(value, label) {
  const candidate = value?.trim();
  if (!candidate || candidate.includes("\0") || !import_node_path7.default.win32.isAbsolute(candidate)) {
    throw new Error(`\u65E0\u6CD5\u89E3\u6790\u53EF\u4FE1\u7684 Windows ${label} \u76EE\u5F55`);
  }
  return import_node_path7.default.win32.normalize(candidate).replace(/[\\/]$/, "");
}
function systemRootFromObjectManager(realpathSystemRoot) {
  try {
    return realpathSystemRoot ? realpathSystemRoot(SYSTEM_ROOT_DEVICE_PATH) : import_node_fs8.default.realpathSync.native(SYSTEM_ROOT_DEVICE_PATH);
  } catch {
    throw new Error("\u65E0\u6CD5\u901A\u8FC7 Windows \u7CFB\u7EDF\u8BBE\u5907\u8DEF\u5F84\u89E3\u6790\u771F\u5B9E SystemRoot");
  }
}
function loadedSharedObjects() {
  try {
    const report = process.report.getReport();
    return Array.isArray(report.sharedObjects) ? report.sharedObjects.filter((entry) => typeof entry === "string") : [];
  } catch {
    return [];
  }
}
function deriveWindowsSystemRoot(options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") throw new Error("Windows \u771F\u5B9E\u7CFB\u7EDF\u76EE\u5F55\u89E3\u6790\u4EC5\u652F\u6301 Windows");
  const candidates = /* @__PURE__ */ new Map();
  for (const filePath of options.sharedObjects ?? loadedSharedObjects()) {
    if (!import_node_path7.default.win32.isAbsolute(filePath)) continue;
    const fileName = import_node_path7.default.win32.basename(filePath).toLowerCase();
    if (fileName !== "ntdll.dll" && fileName !== "kernel32.dll") continue;
    const system32 = import_node_path7.default.win32.dirname(filePath);
    if (import_node_path7.default.win32.basename(system32).toLowerCase() !== "system32") continue;
    const root = import_node_path7.default.win32.dirname(system32);
    const key = root.toLowerCase();
    const modules = candidates.get(key) ?? /* @__PURE__ */ new Set();
    modules.add(fileName);
    candidates.set(key, modules);
    if (modules.has("ntdll.dll") && modules.has("kernel32.dll")) return import_node_path7.default.win32.normalize(root);
  }
  throw new Error("\u65E0\u6CD5\u4ECE\u5DF2\u52A0\u8F7D\u7684 Windows \u6838\u5FC3\u6A21\u5757\u89E3\u6790\u771F\u5B9E\u7CFB\u7EDF\u76EE\u5F55");
}
function resolveWindowsSystemRoot(options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") throw new Error("Windows \u771F\u5B9E\u7CFB\u7EDF\u76EE\u5F55\u89E3\u6790\u4EC5\u652F\u6301 Windows");
  let systemRoot;
  try {
    systemRoot = deriveWindowsSystemRoot(options);
  } catch {
    systemRoot = systemRootFromObjectManager(options.realpathSystemRoot);
  }
  return absoluteWindowsDirectory(systemRoot, "SystemRoot");
}
function pathWithinWindowsRoot(candidate, root) {
  if (!import_node_path7.default.win32.isAbsolute(candidate) || !import_node_path7.default.win32.isAbsolute(root)) return false;
  const candidateKey = import_node_path7.default.win32.normalize(candidate).replace(/[\\/]+$/, "").toLowerCase();
  const rootKey = import_node_path7.default.win32.normalize(root).replace(/[\\/]+$/, "").toLowerCase();
  return candidateKey === rootKey || candidateKey.startsWith(`${rootKey}\\`);
}
var import_node_fs8, import_node_path7, SYSTEM_ROOT_DEVICE_PATH;
var init_windows_system_root = __esm({
  "electron/windows-system-root.ts"() {
    "use strict";
    import_node_fs8 = __toESM(require("node:fs"));
    import_node_path7 = __toESM(require("node:path"));
    SYSTEM_ROOT_DEVICE_PATH = "\\\\?\\GLOBALROOT\\SystemRoot";
  }
});

// electron/windows-machine-paths.ts
function createProgramFilesAclCache(ttlMs = programFilesAclCacheTtlMs) {
  const entries = /* @__PURE__ */ new Map();
  return {
    read(key, now) {
      const entry = entries.get(key);
      if (!entry) return null;
      const age = now - entry.checkedAt;
      if (age < 0 || age >= ttlMs) {
        entries.delete(key);
        return null;
      }
      return entry.trusted;
    },
    write(key, trusted, now) {
      entries.set(key, { trusted, checkedAt: now });
    }
  };
}
function parseKnownFolders(output) {
  const parsed = JSON.parse(output.trim());
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const record = parsed;
  return {
    programFiles: typeof record.programFiles === "string" ? record.programFiles : void 0,
    programFilesX86: typeof record.programFilesX86 === "string" ? record.programFilesX86 : void 0,
    programData: typeof record.programData === "string" ? record.programData : void 0
  };
}
function knownFoldersFromWindows(systemRoot) {
  const system32 = import_node_path8.default.win32.join(systemRoot, "System32");
  const powershell = import_node_path8.default.win32.join(system32, "WindowsPowerShell", "v1.0", "powershell.exe");
  if (!import_node_fs9.default.existsSync(powershell)) return {};
  const script = [
    "$ProgressPreference = 'SilentlyContinue'",
    "$OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "[pscustomobject]@{",
    "  programFiles = [Environment]::GetFolderPath([Environment+SpecialFolder]::ProgramFiles)",
    "  programFilesX86 = [Environment]::GetFolderPath([Environment+SpecialFolder]::ProgramFilesX86)",
    "  programData = [Environment]::GetFolderPath([Environment+SpecialFolder]::CommonApplicationData)",
    "} | ConvertTo-Json -Compress"
  ].join("\n");
  try {
    return parseKnownFolders((0, import_node_child_process.execFileSync)(powershell, [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(script, "utf16le").toString("base64")
    ], {
      encoding: "utf8",
      env: {
        SystemRoot: systemRoot,
        WINDIR: systemRoot,
        PATH: system32,
        PSModulePath: ""
      },
      windowsHide: true,
      timeout: 5e3,
      maxBuffer: 64 * 1024,
      stdio: ["ignore", "pipe", "ignore"]
    }));
  } catch {
    return {};
  }
}
function registryValue(systemRoot, key, name) {
  const executable = import_node_path8.default.win32.join(systemRoot, "System32", "reg.exe");
  try {
    const output = (0, import_node_child_process.execFileSync)(executable, ["query", key, "/v", name, "/reg:64"], {
      encoding: "utf8",
      env: {
        SystemRoot: systemRoot,
        WINDIR: systemRoot,
        PATH: import_node_path8.default.win32.join(systemRoot, "System32")
      },
      windowsHide: true,
      timeout: 5e3,
      maxBuffer: 64 * 1024
    });
    const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return output.match(new RegExp(
      `^\\s*${escapedName}\\s+REG_(?:EXPAND_)?SZ\\s+(.+?)\\s*$`,
      "im"
    ))?.[1] ?? null;
  } catch {
    return null;
  }
}
function validatedRegistryFolder(value) {
  const trimmed = value?.trim();
  if (!trimmed || trimmed.includes("\0") || /%[^%]+%/.test(trimmed) || !import_node_path8.default.win32.isAbsolute(trimmed)) {
    return void 0;
  }
  return trimmed;
}
function resolveWindowsKnownFolders(systemRoot, options = {}) {
  const readRegistryValue = options.readRegistryValue ?? registryValue;
  const currentVersion = "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion";
  const registry = {
    programFiles: validatedRegistryFolder(
      readRegistryValue(systemRoot, currentVersion, "ProgramFilesDir")
    ),
    programFilesX86: validatedRegistryFolder(
      readRegistryValue(systemRoot, currentVersion, "ProgramFilesDir (x86)")
    ),
    programData: validatedRegistryFolder(readRegistryValue(
      systemRoot,
      `${currentVersion}\\Explorer\\Shell Folders`,
      "Common AppData"
    ))
  };
  if (registry.programFiles && registry.programFilesX86 && registry.programData) return registry;
  const powershell = (options.resolveWithPowerShell ?? knownFoldersFromWindows)(systemRoot);
  return {
    programFiles: registry.programFiles ?? powershell.programFiles,
    programFilesX86: registry.programFilesX86 ?? powershell.programFilesX86,
    programData: registry.programData ?? powershell.programData
  };
}
function resolveWindowsMachinePaths(options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") throw new Error("Windows \u673A\u5668\u76EE\u5F55\u89E3\u6790\u4EC5\u652F\u6301 Windows");
  const useCache = options.platform === void 0 && options.sharedObjects === void 0 && options.resolveSystemRoot === void 0 && options.resolveKnownFolders === void 0;
  if (useCache && cachedMachinePaths) return cachedMachinePaths;
  const systemRoot = options.resolveSystemRoot ? absoluteWindowsDirectory(options.resolveSystemRoot(), "SystemRoot") : resolveWindowsSystemRoot(options);
  const systemDrive = import_node_path8.default.win32.parse(systemRoot).root;
  const knownFolders = (options.resolveKnownFolders ?? resolveWindowsKnownFolders)(systemRoot);
  const result = {
    systemRoot,
    system32: import_node_path8.default.win32.join(systemRoot, "System32"),
    programFiles: absoluteWindowsDirectory(
      knownFolders.programFiles ?? import_node_path8.default.win32.join(systemDrive, "Program Files"),
      "Program Files"
    ),
    programFilesX86: knownFolders.programFilesX86?.trim() ? absoluteWindowsDirectory(knownFolders.programFilesX86, "Program Files (x86)") : null,
    programData: absoluteWindowsDirectory(
      knownFolders.programData ?? import_node_path8.default.win32.join(systemDrive, "ProgramData"),
      "ProgramData"
    )
  };
  if (useCache) cachedMachinePaths = result;
  return result;
}
function stringArray(value) {
  if (!Array.isArray(value) || value.length > 256) return null;
  const result = value.filter((entry) => typeof entry === "string" && entry.length <= 256);
  return result.length === value.length ? result : null;
}
function validateWindowsMachineAclSnapshot(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const snapshot = value;
  const tokenSids = stringArray(snapshot.tokenSids);
  if (!tokenSids || tokenSids.length === 0 || tokenSids.some((sid) => !WINDOWS_SID_PATTERN.test(sid)) || !Array.isArray(snapshot.entries) || snapshot.entries.length === 0 || snapshot.entries.length > 256) {
    return false;
  }
  return snapshot.entries.every((value2) => {
    if (!value2 || typeof value2 !== "object" || Array.isArray(value2)) return false;
    const entry = value2;
    const allowWriteSids = stringArray(entry.allowWriteSids);
    return typeof entry.ownerSid === "string" && TRUSTED_WINDOWS_OWNER_SIDS.has(entry.ownerSid) && entry.reparsePoint === false && allowWriteSids !== null && allowWriteSids.every((sid) => WINDOWS_SID_PATTERN.test(sid) && TRUSTED_WINDOWS_OWNER_SIDS.has(sid));
  });
}
function buildProgramFilesAclProbe(candidate, root, machinePaths) {
  const powershell = import_node_path8.default.win32.join(
    machinePaths.system32,
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe"
  );
  const script = [
    buildPowerShellModuleImportStatement(windowsAclProbeModules),
    "$ErrorActionPreference = 'Stop'",
    "$target = [IO.Path]::GetFullPath($env:XINGMANG_TRUST_TARGET)",
    '$root = [IO.Path]::GetFullPath($env:XINGMANG_TRUST_ROOT).TrimEnd("\\")',
    "$identity = [Security.Principal.WindowsIdentity]::GetCurrent()",
    "$tokenSids = @($identity.User.Value) + @($identity.Groups | ForEach-Object { $_.Value })",
    "$writeMask = [long](2 -bor 4 -bor 16 -bor 64 -bor 256 -bor 65536 -bor 262144 -bor 524288)",
    "$entries = @()",
    "$current = $target",
    "while ($true) {",
    "  $item = Get-Item -LiteralPath $current -Force",
    "  $acl = Microsoft.PowerShell.Security\\Get-Acl -LiteralPath $item.FullName",
    "  try { $ownerSid = ([Security.Principal.NTAccount]$acl.Owner).Translate([Security.Principal.SecurityIdentifier]).Value } catch { $ownerSid = [string]$acl.Owner }",
    "  $writeSids = @()",
    "  foreach ($rule in @($acl.Access)) {",
    '    if ([string]$rule.AccessControlType -ne "Allow" -or (([long]$rule.FileSystemRights -band $writeMask) -eq 0)) { continue }',
    "    try { $writeSids += $rule.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value } catch { $writeSids += [string]$rule.IdentityReference }",
    "  }",
    "  $entries += [pscustomobject]@{ ownerSid = $ownerSid; reparsePoint = [bool]($item.Attributes -band [IO.FileAttributes]::ReparsePoint); allowWriteSids = @($writeSids) }",
    '  $normalized = [IO.Path]::GetFullPath($item.FullName).TrimEnd("\\")',
    "  if ([StringComparer]::OrdinalIgnoreCase.Equals($normalized, $root)) { break }",
    "  $parent = [IO.Directory]::GetParent($item.FullName)",
    '  if ($null -eq $parent) { throw "Program Files ACL path escaped its root" }',
    "  $current = $parent.FullName",
    "}",
    "[pscustomobject]@{ tokenSids = @($tokenSids); entries = @($entries) } | ConvertTo-Json -Compress -Depth 5"
  ].join("\n");
  return {
    file: powershell,
    args: [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(script, "utf16le").toString("base64")
    ],
    env: {
      SystemRoot: machinePaths.systemRoot,
      WINDIR: machinePaths.systemRoot,
      PATH: machinePaths.system32,
      PSModulePath: import_node_path8.default.win32.join(
        machinePaths.system32,
        "WindowsPowerShell",
        "v1.0",
        "Modules"
      ),
      XINGMANG_TRUST_TARGET: candidate,
      XINGMANG_TRUST_ROOT: root
    }
  };
}
function inspectProgramFilesAcl(candidate, root, machinePaths) {
  const probe = buildProgramFilesAclProbe(candidate, root, machinePaths);
  const output = (0, import_node_child_process.execFileSync)(probe.file, probe.args, {
    encoding: "utf8",
    env: probe.env,
    windowsHide: true,
    timeout: programFilesAclTimeoutMs,
    maxBuffer: programFilesAclMaxBytes,
    stdio: ["ignore", "pipe", "ignore"]
  });
  return JSON.parse(output.trim());
}
function programFilesAclTarget(candidate, root, realpath) {
  let realCandidate;
  let realRoot;
  try {
    realCandidate = realpath(candidate);
    realRoot = realpath(root);
  } catch {
    return null;
  }
  if (!pathWithinWindowsRoot(realCandidate, realRoot)) return null;
  const key = `${import_node_path8.default.win32.normalize(realRoot).toLowerCase()}\0${import_node_path8.default.win32.normalize(realCandidate).toLowerCase()}`;
  return { realCandidate, realRoot, key };
}
function trustedProgramFilesPath(candidate, root, machinePaths, options) {
  const target = programFilesAclTarget(candidate, root, options.realpath ?? import_node_fs9.default.realpathSync.native);
  if (!target) return false;
  const cache = options.aclCache ?? (options.inspectProgramFilesAcl ? null : programFilesAclCache);
  const cached = cache?.read(target.key, Date.now()) ?? null;
  if (cached !== null) return cached;
  let trusted = false;
  try {
    const snapshot = (options.inspectProgramFilesAcl ?? inspectProgramFilesAcl)(
      target.realCandidate,
      target.realRoot,
      machinePaths
    );
    trusted = validateWindowsMachineAclSnapshot(snapshot);
  } catch {
    trusted = false;
  }
  cache?.write(target.key, trusted, Date.now());
  return trusted;
}
function isTrustedWindowsMachinePath(candidate, machinePaths = resolveWindowsMachinePaths(), options = {}) {
  if (!import_node_path8.default.win32.isAbsolute(candidate) || candidate.includes("\0")) return false;
  const realpath = options.realpath ?? import_node_fs9.default.realpathSync.native;
  if (pathWithinWindowsRoot(candidate, machinePaths.system32)) {
    try {
      return pathWithinWindowsRoot(realpath(candidate), realpath(machinePaths.system32));
    } catch {
      return false;
    }
  }
  if (pathWithinWindowsRoot(candidate, machinePaths.programFiles)) {
    return trustedProgramFilesPath(candidate, machinePaths.programFiles, machinePaths, options);
  }
  if (machinePaths.programFilesX86 && pathWithinWindowsRoot(candidate, machinePaths.programFilesX86)) {
    return trustedProgramFilesPath(candidate, machinePaths.programFilesX86, machinePaths, options);
  }
  return false;
}
var import_node_child_process, import_node_fs9, import_node_path8, cachedMachinePaths, programFilesAclCacheTtlMs, programFilesAclCache, TRUSTED_WINDOWS_OWNER_SIDS, WINDOWS_SID_PATTERN, windowsAclProbeModules, programFilesAclTimeoutMs, programFilesAclMaxBytes;
var init_windows_machine_paths = __esm({
  "electron/windows-machine-paths.ts"() {
    "use strict";
    import_node_child_process = require("node:child_process");
    import_node_fs9 = __toESM(require("node:fs"));
    import_node_path8 = __toESM(require("node:path"));
    init_powershell_module_imports();
    init_windows_system_root();
    init_windows_system_root();
    cachedMachinePaths = null;
    programFilesAclCacheTtlMs = 5 * 6e4;
    programFilesAclCache = createProgramFilesAclCache();
    TRUSTED_WINDOWS_OWNER_SIDS = /* @__PURE__ */ new Set([
      "S-1-5-18",
      // LocalSystem
      "S-1-5-32-544",
      // BUILTIN\\Administrators
      // NT SERVICE\\TrustedInstaller
      "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464"
    ]);
    WINDOWS_SID_PATTERN = /^S-\d(?:-\d+)+$/;
    windowsAclProbeModules = [
      "Microsoft.PowerShell.Utility",
      "Microsoft.PowerShell.Management"
    ];
    programFilesAclTimeoutMs = 8e3;
    programFilesAclMaxBytes = 512 * 1024;
  }
});

// electron/managed-cli-paths.ts
function pathApi(platform) {
  return platform === "win32" ? import_node_path9.default.win32 : import_node_path9.default.posix;
}
function requireProgramData(_env, platform, machinePaths) {
  const programData = platform === "win32" ? (machinePaths ?? resolveWindowsMachinePaths()).programData : null;
  if (!programData || platform === "win32" && !import_node_path9.default.win32.isAbsolute(programData)) {
    throw new Error("\u672A\u627E\u5230\u53EF\u4FE1\u7684 Windows ProgramData \u76EE\u5F55");
  }
  return programData;
}
function managedProductRoot(env = process.env, platform = process.platform, machinePaths) {
  if (platform === "darwin") {
    const homeDirectory = env.HOME?.trim() || import_node_os.default.homedir();
    if (!homeDirectory || homeDirectory.includes("\0") || !import_node_path9.default.posix.isAbsolute(homeDirectory)) {
      throw new Error("\u672A\u627E\u5230\u6709\u6548\u7684 macOS \u7528\u6237\u76EE\u5F55");
    }
    return import_node_path9.default.posix.join(homeDirectory, "Library", "Application Support", PRODUCT_DIRECTORY);
  }
  if (platform !== "win32") return linuxProductRoot(env);
  return import_node_path9.default.win32.join(requireProgramData(env, platform, machinePaths), PRODUCT_DIRECTORY);
}
function linuxProductRoot(env) {
  const dataHome = env.XDG_DATA_HOME?.trim();
  if (dataHome && !dataHome.includes("\0") && import_node_path9.default.posix.isAbsolute(dataHome)) {
    return import_node_path9.default.posix.join(dataHome, PRODUCT_DIRECTORY);
  }
  const homeDirectory = env.HOME?.trim() || import_node_os.default.homedir();
  if (!homeDirectory || homeDirectory.includes("\0") || !import_node_path9.default.posix.isAbsolute(homeDirectory)) {
    throw new Error("\u672A\u627E\u5230\u6709\u6548\u7684\u7528\u6237\u4E3B\u76EE\u5F55");
  }
  return import_node_path9.default.posix.join(homeDirectory, ".local", "share", PRODUCT_DIRECTORY);
}
function managedCliRoot(env = process.env, platform = process.platform, machinePaths) {
  const root = managedProductRoot(env, platform, machinePaths);
  return pathApi(platform).join(root, CLI_DIRECTORY);
}
function managedNpmPrefix(env = process.env, platform = process.platform, machinePaths) {
  const root = managedCliRoot(env, platform, machinePaths);
  return pathApi(platform).join(root, NPM_PREFIX_DIRECTORY);
}
function managedNpmBinDirectory(env = process.env, platform = process.platform, machinePaths) {
  const prefix = managedNpmPrefix(env, platform, machinePaths);
  return platform === "win32" ? prefix : import_node_path9.default.posix.join(prefix, "bin");
}
function managedNodeRuntimeRoot(env = process.env, platform = process.platform, machinePaths) {
  const root = managedProductRoot(env, platform, machinePaths);
  return pathApi(platform).join(root, RUNTIME_DIRECTORY, NODE_RUNTIME_DIRECTORY);
}
function managedNodeRuntimeBinDirectory(env = process.env, platform = process.platform, machinePaths) {
  return pathApi(platform).join(managedNodeRuntimeRoot(env, platform, machinePaths), "bin");
}
var import_node_os, import_node_path9, PRODUCT_DIRECTORY, CLI_DIRECTORY, NPM_PREFIX_DIRECTORY, RUNTIME_DIRECTORY, NODE_RUNTIME_DIRECTORY;
var init_managed_cli_paths = __esm({
  "electron/managed-cli-paths.ts"() {
    "use strict";
    import_node_os = __toESM(require("node:os"));
    import_node_path9 = __toESM(require("node:path"));
    init_windows_machine_paths();
    PRODUCT_DIRECTORY = "XingMangAI";
    CLI_DIRECTORY = "Cli";
    NPM_PREFIX_DIRECTORY = "npm";
    RUNTIME_DIRECTORY = "Runtime";
    NODE_RUNTIME_DIRECTORY = "node";
  }
});

// electron/terminal-launcher-files.ts
var init_terminal_launcher_files = __esm({
  "electron/terminal-launcher-files.ts"() {
    "use strict";
  }
});

// electron/macos-platform.ts
var terminalLauncherCleanupDelayMs;
var init_macos_platform = __esm({
  "electron/macos-platform.ts"() {
    "use strict";
    init_cli_exit_hint();
    init_managed_cli_paths();
    init_terminal_launcher_files();
    init_terminal_launcher_files();
    terminalLauncherCleanupDelayMs = 5 * 6e4;
  }
});

// electron/linux-platform.ts
var init_linux_platform = __esm({
  "electron/linux-platform.ts"() {
    "use strict";
    init_managed_cli_paths();
  }
});

// electron/managed-path-trust.ts
function normalized(value) {
  return import_node_path10.default.win32.normalize(value).replace(/[\\/]+$/, "").toLowerCase();
}
function inside(candidate, root) {
  const candidateKey = normalized(candidate);
  const rootKey = normalized(root);
  return candidateKey === rootKey || candidateKey.startsWith(`${rootKey}\\`);
}
function isRegisteredTrustedManagedWindowsPath(candidate) {
  if (process.platform !== "win32" || !import_node_path10.default.win32.isAbsolute(candidate) || candidate.includes("\0")) return false;
  for (const root of trustedRoots) {
    if (!inside(candidate, root)) continue;
    try {
      const realRoot = import_node_fs10.default.realpathSync.native?.(root) ?? import_node_fs10.default.realpathSync(root);
      const realCandidate = import_node_fs10.default.realpathSync.native?.(candidate) ?? import_node_fs10.default.realpathSync(candidate);
      return inside(realCandidate, realRoot);
    } catch {
      let parent = import_node_path10.default.win32.dirname(candidate);
      while (inside(parent, root) && parent !== import_node_path10.default.win32.dirname(parent)) {
        try {
          const realRoot = import_node_fs10.default.realpathSync.native?.(root) ?? import_node_fs10.default.realpathSync(root);
          const realParent = import_node_fs10.default.realpathSync.native?.(parent) ?? import_node_fs10.default.realpathSync(parent);
          return inside(realParent, realRoot);
        } catch {
          parent = import_node_path10.default.win32.dirname(parent);
        }
      }
      return false;
    }
  }
  return false;
}
var import_node_fs10, import_node_path10, trustedRoots;
var init_managed_path_trust = __esm({
  "electron/managed-path-trust.ts"() {
    "use strict";
    import_node_fs10 = __toESM(require("node:fs"));
    import_node_path10 = __toESM(require("node:path"));
    trustedRoots = /* @__PURE__ */ new Set();
  }
});

// electron/redaction-patterns.ts
var CREDENTIAL_FLAG, CREDENTIAL_FLAG_ARGUMENT, CREDENTIAL_FLAG_ASSIGNMENT, CREDENTIAL_FLAG_IN_TEXT, SECRET_FIELD_NAME, DOUBLE_QUOTED_SECRET_FIELD, SINGLE_QUOTED_SECRET_FIELD, SECRET_FIELD;
var init_redaction_patterns = __esm({
  "electron/redaction-patterns.ts"() {
    "use strict";
    CREDENTIAL_FLAG = "--?(?:[A-Za-z0-9]+[_-])*(?:api[_-]?key|key|token|secret|password|passwd|auth)";
    CREDENTIAL_FLAG_ARGUMENT = new RegExp(`^${CREDENTIAL_FLAG}$`, "i");
    CREDENTIAL_FLAG_ASSIGNMENT = new RegExp(`^${CREDENTIAL_FLAG}=([\\s\\S]+)$`, "i");
    CREDENTIAL_FLAG_IN_TEXT = new RegExp(
      `((?:^|[\\s"'])${CREDENTIAL_FLAG}(?:=|\\s+(?!-)))(?:"[^"]*"|'[^']*'|[^\\s"']+)`,
      "gi"
    );
    SECRET_FIELD_NAME = "(?:api[_-]?key|(?<![a-z0-9_-])(?:[a-z0-9]+[_-])+key|authorization|token|secret|password|passwd|cookies?|credentials?)";
    DOUBLE_QUOTED_SECRET_FIELD = new RegExp(`(${SECRET_FIELD_NAME}"\\s*[:=]\\s*)"[^"]*"`, "gi");
    SINGLE_QUOTED_SECRET_FIELD = new RegExp(`(${SECRET_FIELD_NAME}'\\s*[:=]\\s*)'[^']*'`, "gi");
    SECRET_FIELD = new RegExp(`(${SECRET_FIELD_NAME}\\s*[:=]\\s*)(?:"[^"]*"|'[^']*'|[^\\s,;]+)`, "gi");
  }
});

// electron/command-runner.ts
function isTrustedWindowsExecutionPath(filePath, machinePaths) {
  return isTrustedWindowsMachinePath(filePath, machinePaths) || isRegisteredTrustedManagedWindowsPath(filePath);
}
function isPotentialWindowsExecutionPath(filePath, machinePaths) {
  return pathWithinWindowsRoot(filePath, machinePaths.system32) || pathWithinWindowsRoot(filePath, machinePaths.programFiles) || Boolean(
    machinePaths.programFilesX86 && pathWithinWindowsRoot(filePath, machinePaths.programFilesX86)
  ) || isRegisteredTrustedManagedWindowsPath(filePath);
}
function isUserWritablePath(filePath, _env = process.env, machinePaths) {
  if (process.platform === "darwin") return isDarwinForeignWritablePath(filePath);
  if (process.platform !== "win32") return isLinuxForeignWritablePath(filePath);
  if (!filePath || !import_node_path11.default.isAbsolute(filePath)) return false;
  try {
    return !isTrustedWindowsExecutionPath(filePath, machinePaths ?? resolveWindowsMachinePaths());
  } catch {
    return true;
  }
}
function windowsSystemExecutable(fileName, _env = process.env, platform = process.platform, machinePaths, dependencies = {}) {
  if (platform !== "win32") return fileName;
  if (!fileName || fileName.includes("\0") || import_node_path11.default.win32.basename(fileName) !== fileName) {
    throw new Error("Windows \u7CFB\u7EDF\u53EF\u6267\u884C\u6587\u4EF6\u540D\u65E0\u6548");
  }
  const resolveMachinePaths = dependencies.resolveMachinePaths ?? resolveWindowsMachinePaths;
  const roots = machinePaths ?? (platform === (dependencies.currentPlatform ?? process.platform) ? resolveMachinePaths() : resolveMachinePaths({ platform }));
  return import_node_path11.default.win32.join(roots.system32, fileName);
}
function trustedCommandEnvironment(baseEnv = process.env, machinePaths, platform = machinePaths ? "win32" : process.platform, dependencies = {}) {
  const result = {};
  const unsafeKeys = /* @__PURE__ */ new Set([
    "node_options",
    "node_path",
    "node_extra_ca_certs",
    // Adds the OS trust store to Node's roots. The current user's certificate
    // store is writable from medium integrity, so an elevated npm must not
    // learn to trust it through an inherited variable either.
    "node_use_system_ca",
    "openssl_conf",
    "ssl_cert_file",
    "ssl_cert_dir",
    "npm_config_node_options",
    "npm_config_prefix",
    "npm_config_userconfig",
    "npm_config_globalconfig",
    "pythonpath",
    "pythonhome",
    "pythonstartup",
    "pythoninspect",
    "pythonbreakpoint",
    "pythonuserbase",
    "pythonwarnings",
    "psmodulepath",
    "psmoduleanalysiscachepath",
    "psexecutionpolicypreference",
    "perl5lib",
    "perl5opt",
    "perl5db",
    "perllib",
    "rubyopt",
    "rubylib",
    "java_tool_options",
    "jdk_java_options",
    "_java_options",
    "classpath",
    "bash_env",
    "env",
    "zdotdir",
    "fpath",
    "shell",
    // CLI tools may treat these as executable selectors. For example, an
    // elevated OAuth login must not launch a user-supplied BROWSER command.
    "browser",
    "pager",
    "git_pager",
    "editor",
    "visual",
    "manpager",
    "lessopen",
    "lessclose",
    "comspec",
    "systemroot",
    "windir",
    "systemdrive",
    "programfiles",
    "programw6432",
    "programfiles(x86)",
    "programdata",
    "allusersprofile",
    // PowerShell 7 and other .NET children honor these variables before the
    // requested command starts. Inheriting them across an elevation boundary
    // can load an attacker-controlled startup-hook assembly or profiler DLL.
    "dotnet_startup_hooks",
    "dotnet_additional_deps",
    "dotnet_shared_store",
    "ld_preload",
    "ld_library_path",
    // Kept explicit for grep-ability even though the dyld_ prefix below now subsumes
    // them; these two are the ones every macOS injection write-up names.
    "dyld_insert_libraries",
    "dyld_library_path",
    // The field separator reaches any shell a CLI spawns for itself, and CDPATH can
    // redirect a relative chdir into an attacker's tree.
    "ifs",
    "cdpath",
    // Node loads compiled code from this directory at startup.
    "node_compile_cache"
  ]);
  const unsafePrefixes = [
    "complus_",
    "corehost_",
    "coreclr_",
    "cor_",
    "dotnet_root",
    "electron_",
    // The two explicit keys above covered DYLD_INSERT_LIBRARIES and
    // DYLD_LIBRARY_PATH; dyld honours roughly ten more, including
    // DYLD_FRAMEWORK_PATH, DYLD_FALLBACK_LIBRARY_PATH, DYLD_VERSIONED_LIBRARY_PATH,
    // DYLD_ROOT_PATH and DYLD_IMAGE_SUFFIX, each able to substitute a library at load.
    "dyld_"
  ];
  const linuxUnsafeKeys = /* @__PURE__ */ new Set([
    // glibc's own UNSECURE_ENVVARS list, which ld.so strips for setuid programs. TMPDIR
    // is the one entry left out: dropping it would push temporary files into the shared
    // /tmp, which is the squattable place, not the safer one.
    "gconv_path",
    "getconf_dir",
    "glibc_tunables",
    "hostaliases",
    "localdomain",
    "locpath",
    "malloc_trace",
    "nis_path",
    "nlspath",
    "resolv_host_conf",
    "res_options",
    "tzdir",
    // SHELLOPTS=xtrace with a PS4 holding $(...) runs that command inside any bash
    // script a CLI starts, before the script's first line.
    "shellopts",
    "bashopts",
    "ps4",
    // Module loaders of GTK, GIO, GStreamer, gdk-pixbuf and Qt: each names a directory
    // or file of shared objects the library dlopens on its own.
    "gtk_modules",
    "gtk3_modules",
    "gtk_path",
    "gtk_exe_prefix",
    "gio_module_dir",
    "gio_extra_modules",
    "gst_plugin_path",
    "gst_plugin_path_1_0",
    "gst_plugin_system_path",
    "gst_plugin_system_path_1_0",
    "gdk_pixbuf_module_file",
    "gdk_pixbuf_moduledir",
    "qt_plugin_path",
    "qt_qpa_platform_plugin_path",
    // Interpreter start-up hooks the existing table does not already cover.
    "tcllibpath",
    "phprc",
    "php_ini_scan_dir"
  ]);
  const linuxUnsafePrefixes = [
    // ld.so honours a dozen LD_* variables beyond the two explicit keys above, among
    // them LD_AUDIT and LD_PROFILE, each able to load a library into the child.
    "ld_",
    // Exported bash functions (BASH_FUNC_name%%) are imported by every bash child.
    "bash_func_",
    // LUA_INIT runs code at interpreter start; LUA_PATH and LUA_CPATH, and their
    // versioned LUA_*_5_4 forms, choose which modules require() loads.
    "lua_"
  ];
  const linux = platform !== "win32" && platform !== "darwin";
  const safeGitOverrides = /* @__PURE__ */ new Map([
    ["git_config_nosystem", /* @__PURE__ */ new Set(["1"])],
    ["git_config_global", /* @__PURE__ */ new Set(["NUL", "/dev/null"])],
    ["git_config_count", /* @__PURE__ */ new Set(["0"])],
    ["git_terminal_prompt", /* @__PURE__ */ new Set(["0"])],
    ["git_askpass", /* @__PURE__ */ new Set([""])],
    ["ssh_askpass", /* @__PURE__ */ new Set([""])]
  ]);
  for (const [key, value] of Object.entries(baseEnv)) {
    const normalizedKey = key.toLowerCase();
    const packageManagerOverride = normalizedKey.startsWith("npm_config_") || normalizedKey.startsWith("npm_lifecycle_") || normalizedKey === "npm_execpath" || normalizedKey === "npm_node_execpath" || normalizedKey === "npm_command";
    const fixedGitValues = safeGitOverrides.get(normalizedKey);
    const safeGitOverride = typeof value === "string" && fixedGitValues?.has(value) === true;
    const gitOverride = (normalizedKey.startsWith("git_") || normalizedKey === "ssh_askpass") && !safeGitOverride;
    const runtimeInjection = unsafePrefixes.some((prefix) => normalizedKey.startsWith(prefix)) || linux && (linuxUnsafeKeys.has(normalizedKey) || linuxUnsafePrefixes.some((prefix) => normalizedKey.startsWith(prefix)));
    if (normalizedKey !== "path" && !unsafeKeys.has(normalizedKey) && !runtimeInjection && !packageManagerOverride && !gitOverride) {
      result[key] = value;
    }
  }
  if (platform === "darwin") {
    const inheritedPath = baseEnv.PATH ?? baseEnv.Path ?? baseEnv.path ?? "";
    let managedBin = null;
    let managedNodeBin = null;
    try {
      managedBin = managedNpmBinDirectory(baseEnv, "darwin");
      managedNodeBin = managedNodeRuntimeBinDirectory(baseEnv, "darwin");
    } catch {
    }
    const machineEntries = [managedBin, "/usr/bin", "/bin", "/usr/sbin", "/sbin"];
    const trustedEntries = [];
    const seenEntries = /* @__PURE__ */ new Set();
    for (const candidate of [...machineEntries, ...inheritedPath.split(import_node_path11.default.posix.delimiter), managedNodeBin]) {
      const entry = candidate?.trim();
      if (!entry || !import_node_path11.default.posix.isAbsolute(entry)) continue;
      const key = import_node_path11.default.posix.normalize(entry);
      if (seenEntries.has(key)) continue;
      seenEntries.add(key);
      if (isDarwinForeignWritablePath(entry)) continue;
      trustedEntries.push(entry);
    }
    result.PATH = trustedEntries.join(import_node_path11.default.posix.delimiter);
    result.PYTHONNOUSERSITE = "1";
    result.PYTHONSAFEPATH = "1";
    return result;
  }
  if (linux) {
    const inheritedPath = baseEnv.PATH ?? baseEnv.Path ?? baseEnv.path ?? "";
    let managedBin = null;
    let managedNodeBin = null;
    try {
      managedBin = managedNpmBinDirectory(baseEnv, "linux");
      managedNodeBin = managedNodeRuntimeBinDirectory(baseEnv, "linux");
    } catch {
    }
    const machineEntries = [managedBin, "/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/usr/bin", "/sbin", "/bin"];
    const trustedEntries = [];
    const seenEntries = /* @__PURE__ */ new Set();
    for (const candidate of [...machineEntries, ...inheritedPath.split(import_node_path11.default.posix.delimiter), managedNodeBin]) {
      const entry = candidate?.trim();
      if (!entry || !import_node_path11.default.posix.isAbsolute(entry)) continue;
      const key = import_node_path11.default.posix.resolve(entry);
      if (seenEntries.has(key)) continue;
      seenEntries.add(key);
      if (isLinuxForeignWritablePath(entry)) continue;
      trustedEntries.push(entry);
    }
    result.PATH = trustedEntries.join(import_node_path11.default.posix.delimiter);
    result.PYTHONNOUSERSITE = "1";
    result.PYTHONSAFEPATH = "1";
    return result;
  }
  const roots = machinePaths ?? resolveWindowsMachinePaths();
  const machinePathEntries = [
    roots.system32,
    import_node_path11.default.win32.join(roots.system32, "WindowsPowerShell", "v1.0"),
    import_node_path11.default.win32.join(roots.programFiles, "PowerShell", "7"),
    import_node_path11.default.win32.join(roots.programFiles, "nodejs"),
    roots.programFilesX86 && import_node_path11.default.win32.join(roots.programFilesX86, "nodejs"),
    import_node_path11.default.win32.join(roots.programData, "XingMangAI", "Cli", "npm")
  ].filter((value) => Boolean(value));
  const existingPath = baseEnv.PATH ?? baseEnv.Path ?? baseEnv.path ?? "";
  const candidates = [...machinePathEntries, ...existingPath.split(import_node_path11.default.win32.delimiter)];
  const seen = /* @__PURE__ */ new Set();
  const entries = [];
  for (const candidate of candidates) {
    const unquoted = candidate.trim().replace(/^"(.*)"$/, "$1");
    if (!unquoted || !isPotentialWindowsExecutionPath(unquoted, roots)) continue;
    const key = import_node_path11.default.win32.normalize(unquoted).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push(unquoted);
  }
  result.PATH = entries.join(import_node_path11.default.win32.delimiter);
  const systemModules = import_node_path11.default.win32.join(
    roots.system32,
    "WindowsPowerShell",
    "v1.0",
    "Modules"
  );
  const isTrustedMachinePath = dependencies.isTrustedMachinePath ?? isTrustedWindowsMachinePath;
  result.PSModulePath = isTrustedMachinePath(systemModules, roots) ? systemModules : "";
  result.SystemRoot = roots.systemRoot;
  result.WINDIR = roots.systemRoot;
  result.SystemDrive = import_node_path11.default.win32.parse(roots.systemRoot).root.replace(/[\\/]$/, "");
  result.ProgramFiles = roots.programFiles;
  result.ProgramW6432 = roots.programFiles;
  if (roots.programFilesX86) result["ProgramFiles(x86)"] = roots.programFilesX86;
  result.ProgramData = roots.programData;
  result.PROGRAMDATA = roots.programData;
  result.ALLUSERSPROFILE = roots.programData;
  result.PYTHONNOUSERSITE = "1";
  result.PYTHONSAFEPATH = "1";
  return result;
}
function isUserWritableResolvedPathSync(filePath, env = process.env, machinePaths) {
  if (isUserWritablePath(filePath, env, machinePaths)) return true;
  try {
    return isUserWritablePath(import_node_fs11.default.realpathSync(filePath), env, machinePaths);
  } catch {
    return true;
  }
}
var import_node_child_process2, import_node_fs11, import_node_path11, import_node_util, execFileAsync, DEFAULT_MAX_OUTPUT_BYTES, CONTROL_CHARACTER_PATTERN;
var init_command_runner = __esm({
  "electron/command-runner.ts"() {
    "use strict";
    import_node_child_process2 = require("node:child_process");
    import_node_fs11 = __toESM(require("node:fs"));
    import_node_path11 = __toESM(require("node:path"));
    import_node_util = require("node:util");
    init_awake_deadline();
    init_darwin_path_trust();
    init_linux_path_trust();
    init_macos_platform();
    init_linux_platform();
    init_managed_cli_paths();
    init_managed_path_trust();
    init_redaction_patterns();
    init_windows_machine_paths();
    execFileAsync = (0, import_node_util.promisify)(import_node_child_process2.execFile);
    DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;
    CONTROL_CHARACTER_PATTERN = new RegExp(
      "[" + String.fromCharCode(0) + "-" + String.fromCharCode(31) + String.fromCharCode(127) + "]",
      "g"
    );
  }
});

// ../../../tmp/probe2/entry.ts
var import_node_child_process5 = require("node:child_process");
var import_node_fs13 = __toESM(require("node:fs"));
var import_node_path13 = __toESM(require("node:path"));
var import_node_util4 = require("node:util");

// electron/codex-desktop-locale.ts
var import_node_fs7 = __toESM(require("node:fs"));
var import_node_path6 = __toESM(require("node:path"));
var TOML2 = __toESM(require_toml());

// electron/codex-config-toml.ts
var TOML = __toESM(require_toml());

// electron/relocated-folders.ts
var import_node_fs4 = __toESM(require("node:fs"));
var import_node_path4 = __toESM(require("node:path"));
init_darwin_path_trust();
init_linux_path_trust();

// electron/path-identity.ts
var import_node_fs3 = __toESM(require("node:fs"));
var import_node_path3 = __toESM(require("node:path"));
function normalizedLocalPath(value) {
  const pathFlavor = process.platform === "win32" ? import_node_path3.default.win32 : import_node_path3.default;
  const resolved = pathFlavor.resolve(value).replace(/[\\/]$/, "");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}
function normalizedDarwinSystemAlias(value) {
  for (const [alias, target] of [
    ["/var", "/private/var"],
    ["/tmp", "/private/tmp"],
    ["/etc", "/private/etc"]
  ]) {
    if (value === alias || value.startsWith(`${alias}${import_node_path3.default.sep}`)) {
      return `${target}${value.slice(alias.length)}`;
    }
  }
  return value;
}
function sameWindowsPathComponent(left, right) {
  return left.dev === right.dev && left.ino === right.ino && left.mode === right.mode;
}
function windowsPathComponents(value) {
  const resolved = import_node_path3.default.win32.resolve(value);
  const extendedUncRoot = /^\\\\\?\\UNC\\[^\\]+\\[^\\]+(?:\\|$)/i.exec(resolved)?.[0];
  const root = extendedUncRoot ?? import_node_path3.default.win32.parse(resolved).root;
  const components = [root];
  let current = root;
  for (const name of resolved.slice(root.length).split(import_node_path3.default.win32.sep)) {
    if (!name) continue;
    current = import_node_path3.default.win32.join(current, name);
    components.push(current);
  }
  return components;
}
function normalizedWindowsRoot(value) {
  if (!import_node_path3.default.win32.isAbsolute(value)) return null;
  const resolved = import_node_path3.default.win32.resolve(value);
  const extendedUnc = /^\\\\\?\\UNC\\([^\\]+)\\([^\\]+)(?:\\|$)/i.exec(resolved);
  if (extendedUnc) return `unc:${extendedUnc[1].toLowerCase()}\\${extendedUnc[2].toLowerCase()}`;
  const unc = /^\\\\([^\\]+)\\([^\\]+)(?:\\|$)/i.exec(resolved);
  if (unc) return `unc:${unc[1].toLowerCase()}\\${unc[2].toLowerCase()}`;
  const extendedDrive = /^\\\\\?\\([a-z]:)(?:\\|$)/i.exec(resolved);
  if (extendedDrive) return `drive:${extendedDrive[1].toLowerCase()}`;
  const drive = /^([a-z]:)(?:\\|$)/i.exec(resolved);
  return drive ? `drive:${drive[1].toLowerCase()}` : null;
}
function normalizedWindowsNativePath(value) {
  return import_node_path3.default.win32.normalize(value).replace(/[\\/]$/, "").toLowerCase();
}
function stableWindowsPathIdentity(value) {
  const inputRoot = normalizedWindowsRoot(value);
  if (!inputRoot) return null;
  const nativeBefore = import_node_fs3.default.realpathSync.native(value);
  if (normalizedWindowsRoot(nativeBefore) !== inputRoot) return null;
  let finalStats = null;
  for (const component of windowsPathComponents(value)) {
    const before = import_node_fs3.default.lstatSync(component, { bigint: true });
    if (before.isSymbolicLink()) return null;
    const dereferenced = import_node_fs3.default.statSync(component, { bigint: true });
    const after = import_node_fs3.default.lstatSync(component, { bigint: true });
    if (after.isSymbolicLink() || !sameWindowsPathComponent(before, dereferenced) || !sameWindowsPathComponent(before, after)) {
      return null;
    }
    finalStats = after;
  }
  const nativeAfter = import_node_fs3.default.realpathSync.native(value);
  if (!finalStats || normalizedWindowsRoot(nativeAfter) !== inputRoot || normalizedWindowsNativePath(nativeBefore) !== normalizedWindowsNativePath(nativeAfter)) {
    return null;
  }
  return { nativePath: nativeAfter, stats: finalStats };
}
function sameWindowsPathIdentity(left, right) {
  try {
    const leftIdentity = stableWindowsPathIdentity(left);
    const rightIdentity = stableWindowsPathIdentity(right);
    return Boolean(
      leftIdentity && rightIdentity && sameWindowsPathComponent(leftIdentity.stats, rightIdentity.stats) && normalizedWindowsNativePath(leftIdentity.nativePath) === normalizedWindowsNativePath(rightIdentity.nativePath)
    );
  } catch {
    return false;
  }
}
function sameLocalPathIdentity(left, right) {
  if (process.platform === "win32") return sameWindowsPathIdentity(left, right);
  const normalizedLeft = normalizedLocalPath(left);
  const normalizedRight = normalizedLocalPath(right);
  if (normalizedLeft === normalizedRight) return true;
  if (process.platform === "darwin") {
    return normalizedDarwinSystemAlias(normalizedLeft) === normalizedDarwinSystemAlias(normalizedRight);
  }
  return false;
}

// electron/relocated-folders.ts
var activePolicy = null;
function comparablePath(value, platform) {
  const flavor = platform === "win32" ? import_node_path4.default.win32 : import_node_path4.default.posix;
  const resolved = flavor.resolve(value).replace(/[\\/]+$/, "");
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}
function isWithinHomeLineage(component, home, platform = process.platform) {
  const separator = platform === "win32" ? "\\" : "/";
  const left = comparablePath(component, platform);
  const right = comparablePath(home, platform);
  return left === right || right.startsWith(`${left}${separator}`) || left.startsWith(`${right}${separator}`);
}
function isDirectoryWithoutLink(target) {
  try {
    const stats = import_node_fs4.default.lstatSync(target);
    return stats.isDirectory() && !stats.isSymbolicLink();
  } catch {
    return false;
  }
}
function windowsDrivePath(target) {
  const normalized2 = target.replace(/^\\\\\?\\(?=[A-Za-z]:\\)/, "");
  return /^[A-Za-z]:\\/.test(normalized2) ? normalized2 : null;
}
function inspectComponent(component) {
  let stats;
  try {
    stats = import_node_fs4.default.lstatSync(component);
  } catch (error) {
    return error.code === "ENOENT" ? { kind: "missing" } : { kind: "unreadable" };
  }
  let realPath;
  try {
    realPath = import_node_fs4.default.realpathSync(component);
  } catch {
    return { kind: "unreadable" };
  }
  if (sameLocalPathIdentity(realPath, component)) return { kind: "plain" };
  if (!stats.isSymbolicLink()) return { kind: "unreadable" };
  try {
    return { kind: "link", target: import_node_fs4.default.realpathSync.native(component) };
  } catch {
    return { kind: "link", target: null };
  }
}
function resolveRelocatedPath(targetPath, policy = activePolicy) {
  const resolved = import_node_path4.default.resolve(targetPath);
  if (!policy || policy.homeDirectories.length === 0) return resolved;
  const parsed = import_node_path4.default.parse(resolved);
  const segments = resolved.slice(parsed.root.length).split(import_node_path4.default.sep).filter(Boolean);
  let lexical = parsed.root;
  let current = parsed.root;
  for (const [index, segment] of segments.entries()) {
    lexical = import_node_path4.default.join(lexical, segment);
    current = import_node_path4.default.join(current, segment);
    const state = inspectComponent(current);
    if (state.kind === "missing") return import_node_path4.default.join(current, ...segments.slice(index + 1));
    if (state.kind === "plain") continue;
    if (state.kind === "unreadable" || !state.target) return resolved;
    const target = state.target;
    const followed = isDirectoryWithoutLink(target) && policy.homeDirectories.some((home) => isWithinHomeLineage(lexical, home)) && policy.acceptsTarget(target);
    if (!followed) return resolved;
    current = process.platform === "win32" ? windowsDrivePath(target) ?? target : target;
  }
  return current;
}

// electron/safe-local-data.ts
var import_node_fs5 = __toESM(require("node:fs"));
var import_node_path5 = __toESM(require("node:path"));
function existingPathIsReparsePoint(filePath) {
  try {
    const realPath = import_node_fs5.default.realpathSync(filePath);
    return !sameLocalPathIdentity(realPath, filePath);
  } catch {
    return true;
  }
}
function assertNoReparseComponents(targetPath, label) {
  const resolved = resolveRelocatedPath(targetPath);
  const parsed = import_node_path5.default.parse(resolved);
  const relative = resolved.slice(parsed.root.length);
  let current = parsed.root;
  for (const segment of relative.split(import_node_path5.default.sep).filter(Boolean)) {
    current = import_node_path5.default.join(current, segment);
    try {
      import_node_fs5.default.lstatSync(current);
    } catch (error) {
      if (error.code === "ENOENT") break;
      throw new Error(`${label}\u65E0\u6CD5\u9A8C\u8BC1\u8DEF\u5F84\u7EC4\u4EF6`);
    }
    if (existingPathIsReparsePoint(current)) {
      throw new Error(`${label}\u4E0D\u80FD\u7ECF\u8FC7\u7B26\u53F7\u94FE\u63A5\u6216\u76EE\u5F55\u8054\u63A5`);
    }
  }
}
function safeDataFileStats(filePath, label) {
  try {
    const stats = import_node_fs5.default.lstatSync(filePath);
    if (!stats.isFile() || stats.isSymbolicLink() || stats.nlink !== 1) {
      throw new Error(`${label}\u5FC5\u987B\u662F\u5355\u94FE\u63A5\u666E\u901A\u6587\u4EF6`);
    }
    const realPath = import_node_fs5.default.realpathSync(filePath);
    if (!sameLocalPathIdentity(realPath, filePath)) {
      throw new Error(`${label}\u4E0D\u80FD\u7ECF\u8FC7\u7B26\u53F7\u94FE\u63A5\u6216\u76EE\u5F55\u8054\u63A5`);
    }
    return stats;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}
function assertSafeDataFile(requestedPath, label) {
  const filePath = resolveRelocatedPath(requestedPath);
  assertNoReparseComponents(import_node_path5.default.dirname(filePath), label);
  return safeDataFileStats(filePath, label) !== null;
}
function validateReadLimit(maximumBytes, label) {
  if (maximumBytes !== void 0 && (!Number.isSafeInteger(maximumBytes) || maximumBytes <= 0)) {
    throw new Error(`${label}\u8BFB\u53D6\u4E0A\u9650\u65E0\u6548`);
  }
}
function assertWithinReadLimit(size, maximumBytes, label) {
  if (maximumBytes !== void 0 && size > maximumBytes) {
    throw new Error(`${label}\u8D85\u8FC7 ${Math.floor(maximumBytes / 1024)} KB \u5B89\u5168\u4E0A\u9650`);
  }
}
function sameFileIdentity(left, right) {
  return left.dev === right.dev && left.ino === right.ino && left.nlink === right.nlink;
}
function sameFileSnapshot(left, right) {
  return sameFileIdentity(left, right) && left.size === right.size && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}
function safeNumericSize(size, label) {
  if (size > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`${label}\u5927\u5C0F\u8D85\u51FA\u5B89\u5168\u8303\u56F4`);
  return Number(size);
}
function validateOpenedSafeDataFile(filePath, opened, label) {
  const current = import_node_fs5.default.lstatSync(filePath, { bigint: true });
  const realPath = import_node_fs5.default.realpathSync(filePath);
  if (!opened.isFile() || !current.isFile() || current.isSymbolicLink() || opened.nlink !== 1n || current.nlink !== 1n || !sameFileIdentity(opened, current) || !sameLocalPathIdentity(realPath, filePath)) {
    throw new Error(`${label}\u5728\u6253\u5F00\u671F\u95F4\u53D1\u751F\u53D8\u5316`);
  }
}
function openSafeDataFileSync(filePath, label) {
  if (!assertSafeDataFile(filePath, label)) return null;
  const descriptor2 = import_node_fs5.default.openSync(filePath, "r");
  try {
    validateOpenedSafeDataFile(filePath, import_node_fs5.default.fstatSync(descriptor2, { bigint: true }), label);
    return descriptor2;
  } catch (error) {
    import_node_fs5.default.closeSync(descriptor2);
    throw error;
  }
}
function readSafeUtf8FileSync(requestedPath, label, maximumBytes) {
  validateReadLimit(maximumBytes, label);
  const filePath = resolveRelocatedPath(requestedPath);
  const descriptor2 = openSafeDataFileSync(filePath, label);
  if (descriptor2 === null) return null;
  try {
    const before = import_node_fs5.default.fstatSync(descriptor2, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n) throw new Error(`${label}\u5728\u8BFB\u53D6\u524D\u53D1\u751F\u53D8\u5316`);
    const size = safeNumericSize(before.size, label);
    assertWithinReadLimit(size, maximumBytes, label);
    const buffer = Buffer.allocUnsafe(size);
    let offset = 0;
    while (offset < buffer.length) {
      const bytesRead = import_node_fs5.default.readSync(descriptor2, buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const after = import_node_fs5.default.fstatSync(descriptor2, { bigint: true });
    if (offset !== buffer.length || !sameFileSnapshot(before, after)) {
      throw new Error(`${label}\u5728\u8BFB\u53D6\u8FC7\u7A0B\u4E2D\u53D1\u751F\u53D8\u5316`);
    }
    validateOpenedSafeDataFile(filePath, after, label);
    return buffer.toString("utf8");
  } finally {
    import_node_fs5.default.closeSync(descriptor2);
  }
}

// electron/codex-config-toml.ts
var MAX_CODEX_TOML_BYTES = 2 * 1024 * 1024;

// electron/foreign-asar.ts
var import_node_fs6 = __toESM(require("node:fs"));
function unpatchedFileSystem() {
  return process.versions.electron ? require("original-fs") : import_node_fs6.default;
}
function foreignAsarFileSystem() {
  return unpatchedFileSystem();
}

// electron/codex-desktop-locale.ts
var maximumCodexConfigBytes = 2 * 1024 * 1024;
var maximumAsarHeaderBytes = 8 * 1024 * 1024;
var localeOverrideKey = "localeOverride";
function shouldDefaultToCodexDesktopChineseRuntimePatch(status) {
  return status.installed && status.error === null && status.chineseResources.available && (status.configuredLocale === null || status.configuredLocale === "zh-CN");
}
function normalizeLocale(value) {
  if (typeof value !== "string") return null;
  const normalized2 = value.trim();
  return normalized2 ? normalized2 : null;
}
function readDesktopLocaleFromToml(content) {
  if (!content.trim()) return null;
  try {
    const parsed = TOML2.parse(content);
    const desktop = parsed.desktop;
    if (!desktop || typeof desktop !== "object" || Array.isArray(desktop)) return null;
    return normalizeLocale(desktop[localeOverrideKey]);
  } catch {
    throw new Error("Codex config.toml \u65E0\u6CD5\u89E3\u6790\uFF0C\u672A\u4FEE\u6539\u8BED\u8A00\u8BBE\u7F6E");
  }
}
function directoryNames(directory) {
  try {
    return import_node_fs7.default.readdirSync(directory, { encoding: "utf8" });
  } catch {
    return [];
  }
}
function asarMemberNames(archivePath) {
  const rawFs = foreignAsarFileSystem();
  try {
    const stats = rawFs.statSync(archivePath);
    if (!stats.isFile() || stats.size < 16) return [];
    const file = rawFs.openSync(archivePath, "r");
    try {
      const prefix = Buffer.alloc(16);
      if (rawFs.readSync(file, prefix, 0, prefix.length, 0) !== prefix.length) return [];
      const jsonBytes = prefix.readUInt32LE(12);
      if (jsonBytes <= 0 || jsonBytes > maximumAsarHeaderBytes || 16 + jsonBytes > stats.size) return [];
      const json = Buffer.alloc(jsonBytes);
      if (rawFs.readSync(file, json, 0, jsonBytes, 16) !== jsonBytes) return [];
      const root = JSON.parse(json.toString("utf8"));
      const names = [];
      const visit = (node, prefixPath) => {
        if (!node || typeof node !== "object" || Array.isArray(node)) return;
        const files = node.files;
        if (!files || typeof files !== "object" || Array.isArray(files)) return;
        for (const [name, child] of Object.entries(files)) {
          const member = prefixPath ? `${prefixPath}/${name}` : name;
          if (child && typeof child === "object" && !Array.isArray(child) && "files" in child) {
            visit(child, member);
          } else {
            names.push(member);
          }
        }
      };
      visit(root, "");
      return names;
    } finally {
      rawFs.closeSync(file);
    }
  } catch {
    return [];
  }
}
function detectChineseResources(installDirectory) {
  if (!installDirectory) {
    return {
      available: false,
      frontendChunk: false,
      menuLocale: false,
      pakLocale: false,
      resourceRoot: null
    };
  }
  const appDirectories = [import_node_path6.default.join(installDirectory, "app"), installDirectory];
  const candidates = appDirectories.flatMap((appDirectory) => ["app.asar", "app"].map((appName) => ({
    resourceRoot: import_node_path6.default.join(appDirectory, "resources", appName),
    pakPaths: [
      import_node_path6.default.join(appDirectory, "locales", "zh-CN.pak"),
      import_node_path6.default.join(appDirectory, "resources", appName, "app", "locales", "zh-CN.pak")
    ],
    pakRequired: true
  })));
  candidates.push({
    resourceRoot: import_node_path6.default.join(installDirectory, "Contents", "Resources", "app.asar"),
    pakPaths: [
      import_node_path6.default.join(installDirectory, "Contents", "Frameworks", "Electron Framework.framework", "Resources", "zh_CN.lproj", "locale.pak"),
      import_node_path6.default.join(installDirectory, "Contents", "Frameworks", "Electron Framework.framework", "Versions", "A", "Resources", "zh_CN.lproj", "locale.pak")
    ],
    pakRequired: false
  });
  const webviewArchiveMembers = /* @__PURE__ */ new Map();
  const webviewMembersBeside = (resourceRoot) => {
    const archive = import_node_path6.default.join(import_node_path6.default.dirname(resourceRoot), "webview.asar");
    let members = webviewArchiveMembers.get(archive);
    if (!members) {
      members = asarMemberNames(archive);
      webviewArchiveMembers.set(archive, members);
    }
    return members;
  };
  let best = null;
  for (const { resourceRoot, pakPaths, pakRequired } of candidates) {
    const assetsDirectory = import_node_path6.default.join(resourceRoot, "webview", "assets");
    const archiveMembers = asarMemberNames(resourceRoot);
    const frontendChunk = directoryNames(assetsDirectory).some((name) => /^zh[-_]cn(?:[-_.].*)?\.js$/i.test(name)) || archiveMembers.some((name) => /(^|\/)webview\/assets\/zh[-_]cn(?:[-_.].*)?\.js$/i.test(name)) || webviewMembersBeside(resourceRoot).some((name) => /^webview\/assets\/(?:locales\/zh[-_]cn[-_.][^/]+|zh[-_]cn(?:[-_.][^/]*)?\.js)$/i.test(name));
    const menuLocale = directoryNames(import_node_path6.default.join(resourceRoot, "native-menu-locales")).some((name) => /^zh[-_]cn(?:[-_.].*)?\.json$/i.test(name)) || archiveMembers.some((name) => /(^|\/)native-menu-locales\/zh[-_]cn(?:[-_.].*)?\.json$/i.test(name));
    const pakLocale = pakPaths.some((pakPath) => import_node_fs7.default.existsSync(pakPath));
    const result = { available: frontendChunk && menuLocale && (pakLocale || !pakRequired), frontendChunk, menuLocale, pakLocale, resourceRoot };
    if (result.available) return result;
    const score = (value) => Number(value.frontendChunk) + Number(value.menuLocale) + Number(value.pakLocale);
    if (!best || score(result) > score(best)) best = result;
  }
  return best;
}
function configLocale(configPath) {
  const content = readSafeUtf8FileSync(configPath, "Codex config.toml", maximumCodexConfigBytes);
  if (content === null) return { configuredLocale: null, error: null };
  try {
    return { configuredLocale: readDesktopLocaleFromToml(content), error: null };
  } catch (error) {
    return {
      configuredLocale: null,
      error: error instanceof Error ? error.message : "Codex config.toml \u65E0\u6CD5\u89E3\u6790"
    };
  }
}
function inspectCodexDesktopLocale(input) {
  const configPath = import_node_path6.default.resolve(input.configPath ?? import_node_path6.default.join(input.codexHome, "config.toml"));
  const base = {
    installed: input.installed,
    version: input.version,
    running: input.running,
    configPath
  };
  if (input.platform && input.platform !== "win32" && input.platform !== "darwin") {
    return {
      ...base,
      configuredLocale: null,
      effectiveLocale: "system",
      chineseResources: detectChineseResources(null),
      needsRestart: false,
      error: "\u5F53\u524D\u5E73\u53F0\u6682\u4E0D\u652F\u6301 Codex Desktop \u8BED\u8A00\u8D44\u6E90\u68C0\u6D4B"
    };
  }
  let safetyError = null;
  try {
    assertNoReparseComponents(input.codexHome, "Codex Home");
    assertNoReparseComponents(import_node_path6.default.dirname(configPath), "Codex \u914D\u7F6E\u8DEF\u5F84");
  } catch (error) {
    safetyError = error instanceof Error ? error.message : "Codex \u914D\u7F6E\u8DEF\u5F84\u5B89\u5168\u68C0\u67E5\u5931\u8D25";
  }
  const locale = safetyError ? { configuredLocale: null, error: safetyError } : configLocale(configPath);
  const resources = input.installed ? detectChineseResources(input.installDirectory) : detectChineseResources(null);
  return {
    ...base,
    configuredLocale: locale.configuredLocale,
    effectiveLocale: locale.configuredLocale ?? "system",
    chineseResources: resources,
    needsRestart: input.running && locale.configuredLocale !== null,
    error: locale.error
  };
}

// electron/codex-desktop-cdp.ts
var import_node_child_process4 = require("node:child_process");
var import_node_net = __toESM(require("node:net"));
var import_node_util3 = require("node:util");

// electron/bounded-response.ts
function raceAbort(promise, signal) {
  if (signal.aborted) {
    void promise.catch(() => void 0);
    return Promise.reject(signal.reason);
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      void promise.catch(() => void 0);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then((value) => {
      signal.removeEventListener("abort", onAbort);
      resolve(value);
    }, (error) => {
      signal.removeEventListener("abort", onAbort);
      reject(error);
    });
  });
}
function discardResponseBody(body) {
  try {
    void body?.cancel().catch(() => void 0);
  } catch {
  }
}
async function readBoundedResponseText(response, maximumBytes, label, options = {}) {
  return (await readBoundedResponseBytes(response, maximumBytes, label, options)).toString("utf8");
}
async function readBoundedResponseBytes(response, maximumBytes, label, options = {}) {
  if (!Number.isSafeInteger(maximumBytes) || maximumBytes <= 0) {
    throw new Error(`${label}\u54CD\u5E94\u8BFB\u53D6\u4E0A\u9650\u65E0\u6548`);
  }
  function oversize() {
    return options.oversizeError?.() ?? new Error(options.oversizeMessage ?? `${label}\u54CD\u5E94\u8D85\u8FC7 ${Math.floor(maximumBytes / 1024)} KB \u5B89\u5168\u4E0A\u9650`);
  }
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maximumBytes) {
    discardResponseBody(response.body);
    throw oversize();
  }
  if (!response.body) {
    if (options.requireNonEmpty) throw new Error(options.requireNonEmpty.missingBodyMessage);
    return Buffer.alloc(0);
  }
  const guard = options.guard;
  const reader = response.body.getReader();
  const chunks = [];
  let received = 0;
  try {
    while (true) {
      guard?.signal.throwIfAborted();
      const chunk = guard ? await raceAbort(reader.read(), guard.signal) : await reader.read();
      guard?.signal.throwIfAborted();
      if (chunk.done) break;
      guard?.onChunk?.();
      if (!chunk.value?.byteLength) continue;
      received += chunk.value.byteLength;
      if (received > maximumBytes) throw oversize();
      chunks.push(Buffer.from(chunk.value));
    }
  } catch (error) {
    discardResponseBody(reader);
    throw error;
  } finally {
    reader.releaseLock();
  }
  if (received === 0 && options.requireNonEmpty) throw new Error(options.requireNonEmpty.emptyMessage);
  return Buffer.concat(chunks, received);
}

// electron/codex-desktop-cdp.ts
init_command_runner();
init_powershell_module_imports();

// electron/windows-elevation.ts
var import_node_child_process3 = require("node:child_process");
var import_node_fs12 = __toESM(require("node:fs"));
var import_node_path12 = __toESM(require("node:path"));
var import_node_util2 = require("node:util");
init_command_runner();

// electron/chinese-sentence.ts
var pathCharacter = String.raw`[^\s'"：；，。！？、（）「」『』《》【】“”‘’]`;
var pathLead = String.raw`[^\s'"：；，。！？、（）「」『』《》【】“”‘’\u3400-\u9fff]`;
var quotedOrPath = new RegExp(
  String.raw`'[^']*'|"[^"]*"|${pathLead}*[\\/]${pathCharacter}*(?:\s+${pathCharacter}*[\\/]${pathCharacter}*)*`,
  "g"
);

// electron/windows-elevation.ts
init_cli_exit_hint();
init_windows_machine_paths();
init_powershell_module_imports();
var execFileAsync2 = (0, import_node_util2.promisify)(import_node_child_process3.execFile);
function windowsPowerShellCandidates(_env = process.env, platform = process.platform, machinePathsInput) {
  if (platform !== "win32") return [];
  const machinePaths = machinePathsInput ?? resolveWindowsMachinePaths();
  const candidates = [
    import_node_path12.default.win32.join(machinePaths.system32, "WindowsPowerShell", "v1.0", "powershell.exe")
  ];
  const programFilesRoots = [machinePaths.programFiles, machinePaths.programFilesX86].filter((value) => Boolean(value));
  for (const root of programFilesRoots) {
    const candidate = import_node_path12.default.win32.join(root, "PowerShell", "7", "pwsh.exe");
    if (!candidates.some((value) => value.toLowerCase() === candidate.toLowerCase())) {
      candidates.push(candidate);
    }
  }
  return candidates;
}
function regularFile(candidate) {
  try {
    return import_node_fs12.default.statSync(candidate).isFile();
  } catch {
    return false;
  }
}
function resolveWindowsPowerShellExecutable(options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") throw new Error("PowerShell CLI \u542F\u52A8\u4EC5\u652F\u6301 Windows");
  const env = options.env ?? process.env;
  const machinePaths = options.machinePaths ?? resolveWindowsMachinePaths();
  const isFile = options.isFile ?? regularFile;
  const isTrustedPath = options.isTrustedPath ?? ((candidate, candidateEnv) => !isUserWritableResolvedPathSync(candidate, candidateEnv, machinePaths));
  const executable = windowsPowerShellCandidates(env, platform, machinePaths).find((candidate) => isFile(candidate) && isTrustedPath(candidate, env));
  if (executable) return executable;
  throw new Error(
    "\u672A\u627E\u5230\u53EF\u7528\u7684\u7CFB\u7EDF PowerShell\uFF1B\u8BF7\u542F\u7528 Windows PowerShell\uFF0C\u6216\u5C06 64 \u4F4D PowerShell 7 \u5B89\u88C5\u5230 Program Files\\PowerShell\\7"
  );
}
function createCurrentWindowsTokenGroupsReader(query) {
  let shared = null;
  return ({ signal, ...options }) => {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (!shared) {
      const pending = query(options);
      shared = pending;
      pending.catch(() => {
        if (shared === pending) shared = null;
      });
    }
    return signal ? raceAbort(shared, signal) : shared;
  };
}
var readCurrentWindowsTokenGroups = createCurrentWindowsTokenGroupsReader(queryCurrentWindowsTokenGroups);
async function queryCurrentWindowsTokenGroups(options) {
  const env = options.env ?? process.env;
  const machinePaths = options.machinePaths ?? resolveWindowsMachinePaths();
  const { stdout } = await execFileAsync2(
    import_node_path12.default.win32.join(machinePaths.system32, "whoami.exe"),
    ["/groups", "/fo", "csv", "/nh"],
    {
      env: trustedCommandEnvironment(env, machinePaths),
      windowsHide: true,
      timeout: options.timeoutMs ?? 5e3,
      maxBuffer: 256 * 1024
    }
  );
  return stdout;
}

// electron/codex-desktop-cdp.ts
var execFileAsync3 = (0, import_node_util3.promisify)(import_node_child_process4.execFile);
var loopbackHosts = /* @__PURE__ */ new Set(["127.0.0.1", "localhost", "::1"]);
var maximumCdpResponseBytes = 2 * 1024 * 1024;
var cdpDiscoveryTimeoutMs = 2e3;
var cdpCommandTimeoutMs = 5e3;
var cdpDiscoveryAttempts = 30;
var cdpDiscoveryDeadlineMs = 2e4;
var cdpStartupScreenDeadlineMs = 45e3;
var cdpStartupScreenAttempts = 90;
var cdpPortOwnershipRevalidateMs = 5e3;
var cdpPortOwnerLookupFailureLimit = 3;
var cdpPortOwnerUnconfirmedMessage = "\u672C\u6B21\u672A\u80FD\u786E\u8BA4 Codex \u5DF2\u5C31\u7EEA";
var codexChineseRuntimeSource = String.raw`((documentHook) => {
  const configId = "72216192";
  const previousState = globalThis.__xingmangCodexChineseLocaleState;
  if (previousState && previousState.runtimeVersion === 3) return JSON.stringify(previousState);
  const state = {
    runtimeVersion: 3,
    configId,
    patchedClients: 0,
    patchedConfigs: 0,
    lastPatchAt: 0,
    localeReads: 0,
    nativeI18n: false,
    documentHook,
  };
  try { globalThis.__xingmangCodexChineseLocaleState = state; } catch {}

  const locale = "zh-CN";
  const defineNavigator = (name, value) => {
    try {
      Object.defineProperty(Navigator.prototype, name, { configurable: true, get: () => value });
    } catch {
      try { Object.defineProperty(navigator, name, { configurable: true, get: () => value }); } catch {}
    }
  };
  defineNavigator("language", locale);
  defineNavigator("languages", [locale, "zh"]);

  let verifyingConfig = false;
  // Statsig hands out the stored value object itself, so the write below
  // reaches every later read of the same object. Only a value seen before
  // that write says what OpenAI actually sent. The record lives on the
  // document rather than in this runtime's state: a runtime re-applied after
  // its state was lost in the same document must still know which values an
  // earlier one forced.
  const forcedValuesKey = Symbol.for("xingmang.codexChineseLocale.forcedValues");
  let forcedValues = globalThis[forcedValuesKey];
  if (!(forcedValues instanceof WeakSet)) {
    forcedValues = new WeakSet();
    try { Object.defineProperty(globalThis, forcedValuesKey, { value: forcedValues, configurable: true }); } catch {}
  }
  const forceConfig = (config) => {
    if (!config || (typeof config !== "object" && typeof config !== "function")) return config;
    const previousPatch = config.__xingmangCodexChineseConfigV3;
    if (previousPatch && previousPatch.state === state && previousPatch.get === config.get && typeof config.get === "function") return config;
    let patched = false;
    if (typeof config.get === "function") {
      const originalGet = config.get;
      try {
        Object.defineProperty(config, "get", {
          configurable: true,
          writable: true,
          value: function (key, fallback) {
            if (key === "enable_i18n" || key === "locale_source") {
              if (!verifyingConfig) state.localeReads += 1;
              return key === "enable_i18n" ? true : "SYSTEM";
            }
            // Preserve Statsig's optional arguments (exposure options,
            // defaults, and any future parameters) instead of narrowing the
            // call to the two arguments used by the current build.
            return originalGet.apply(this, arguments);
          },
        });
        patched = true;
      } catch {}
    }
    try {
      const value = config.value;
      if (value && typeof value === "object") {
        // The switch already on from OpenAI means Codex shows Chinese by itself
        // (localeOverride is zh-CN), whether or not it reads it through us.
        if (!forcedValues.has(value) && value.enable_i18n === true) state.nativeI18n = true;
        value.enable_i18n = true;
        value.locale_source = "SYSTEM";
        forcedValues.add(value);
        patched = patched || (value.enable_i18n === true && value.locale_source === "SYSTEM");
      }
    } catch {}
    if (patched) {
      try {
        Object.defineProperty(config, "__xingmangCodexChineseConfigV3", { value: { state, get: config.get }, configurable: true });
      } catch {}
      state.patchedConfigs += 1;
      state.lastPatchAt = Date.now();
    }
    return config;
  };

  const patchClient = (client) => {
    if (!client || (typeof client !== "object" && typeof client !== "function")) return;
    const originalDynamic = client.getDynamicConfig;
    const originalLayer = client.getLayer;
    const previousPatch = client.__xingmangCodexChineseClientV3;
    if (previousPatch && previousPatch.state === state && previousPatch.getDynamicConfig === originalDynamic && previousPatch.getLayer === originalLayer) return;
    if (typeof originalDynamic !== "function" && typeof originalLayer !== "function") return;
    let patched = false;
    try {
      if (typeof originalDynamic === "function") {
        Object.defineProperty(client, "getDynamicConfig", {
          configurable: true,
          writable: true,
          value: function (key) {
            const result = originalDynamic.apply(this, arguments);
            return String(key) === configId ? forceConfig(result) : result;
          },
        });
        patched = true;
      }
      if (typeof originalLayer === "function") {
        Object.defineProperty(client, "getLayer", {
          configurable: true,
          writable: true,
          value: function (key) {
            const result = originalLayer.apply(this, arguments);
            return String(key) === configId ? forceConfig(result) : result;
          },
        });
        patched = true;
      }
      if (patched) {
        Object.defineProperty(client, "__xingmangCodexChineseClientV3", {
          value: { state, getDynamicConfig: client.getDynamicConfig, getLayer: client.getLayer },
          configurable: true,
        });
        state.patchedClients += 1;
        state.lastPatchAt = Date.now();
      }
    } catch {}
  };

  const patchStatsigRoot = (root) => {
    if (!root || (typeof root !== "object" && typeof root !== "function")) return;
    const clients = [root];
    try { clients.push(root.firstInstance); } catch {}
    try { clients.push(typeof root.instance === "function" ? root.instance() : root.instance); } catch {}
    try {
      if (root.instances && typeof root.instances === "object") clients.push(...Object.values(root.instances));
    } catch {}
    const seen = new Set();
    clients.forEach((client) => {
      if (!client || seen.has(client)) return;
      seen.add(client);
      patchClient(client);
      const wasVerifying = verifyingConfig;
      verifyingConfig = true;
      try {
        if (typeof client.getLayer === "function") forceConfig(client.getLayer(configId, { disableExposureLog: true }));
        if (typeof client.getDynamicConfig === "function") forceConfig(client.getDynamicConfig(configId, { disableExposureLog: true }));
      } catch {} finally { verifyingConfig = wasVerifying; }
    });
  };

  // Statsig can be published after the document hook runs. Intercept plain
  // property assignments so a synchronous first locale read cannot beat the
  // polling timer; leave existing getters/setters and sealed roots alone.
  const watched = new WeakMap();
  const watchProperty = (owner, key, onValue) => {
    if (!owner || (typeof owner !== "object" && typeof owner !== "function")) return;
    let keys = watched.get(owner);
    if (!keys) { keys = new Set(); watched.set(owner, keys); }
    if (keys.has(key)) return;
    keys.add(key);
    try {
      const descriptor = Object.getOwnPropertyDescriptor(owner, key);
      if (descriptor && (!descriptor.configurable || !descriptor.writable || descriptor.get || descriptor.set)) return;
      let value = owner[key];
      Object.defineProperty(owner, key, {
        configurable: true,
        enumerable: descriptor ? descriptor.enumerable : true,
        get: () => value,
        set: (next) => { value = next; try { onValue(next); } catch {} },
      });
      onValue(value);
    } catch {}
  };
  const watchRoot = (root) => {
    patchStatsigRoot(root);
    watchProperty(root, "firstInstance", patchStatsigRoot);
    watchProperty(root, "instance", patchStatsigRoot);
  };
  ["__STATSIG__", "statsig", "Statsig"].forEach((key) => watchProperty(globalThis, key, watchRoot));

  const patchStatsig = () => {
    try { patchStatsigRoot(globalThis.__STATSIG__); } catch {}
    try { patchStatsigRoot(globalThis.statsig); } catch {}
    try { patchStatsigRoot(globalThis.Statsig); } catch {}
  };

  patchStatsig();
  const startedAt = Date.now();
  const timer = setInterval(() => {
    patchStatsig();
    // Keep observing during startup: clients/config objects may be replaced
    // after the SDK's asynchronous initialization or an account handshake.
    // That initialization only ends once the switch request gives up, which
    // takes 34-38 s when it cannot get out (#976), so watch past that.
    if (Date.now() - startedAt >= 60_000) {
      clearInterval(timer);
    }
  }, 50);

  return JSON.stringify({
    status: state.patchedClients > 0 && state.patchedConfigs > 0 ? "ok" : "pending",
    configId,
    enable_i18n: true,
    locale_source: "SYSTEM",
    patchedClients: state.patchedClients,
    patchedConfigs: state.patchedConfigs,
    lastPatchAt: state.lastPatchAt,
  });
})`;
var codexChineseRuntimeScript = `${codexChineseRuntimeSource}(false);`;
var codexChineseNewDocumentScript = `${codexChineseRuntimeSource}(true);`;
var codexRendererTargetTypes = /* @__PURE__ */ new Set(["page", "iframe", "webview"]);
function assertCdpPort(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Codex Desktop CDP \u7AEF\u53E3\u65E0\u6548");
  }
  return port;
}
function isLoopbackHost(hostname) {
  return loopbackHosts.has(hostname.toLowerCase());
}
function validateCodexDesktopCdpTarget(target, port) {
  assertCdpPort(port);
  if (!target || !codexRendererTargetTypes.has(target.type.toLowerCase()) || !target.webSocketDebuggerUrl) return null;
  if (/^(?:devtools|chrome-extension):/i.test(target.url)) return null;
  let endpoint;
  try {
    endpoint = new URL(target.webSocketDebuggerUrl);
  } catch {
    return null;
  }
  if (endpoint.protocol !== "ws:" || !isLoopbackHost(endpoint.hostname) || endpoint.port !== String(port) || endpoint.username || endpoint.password || endpoint.hash || endpoint.search || !endpoint.pathname.startsWith("/devtools/")) return null;
  return endpoint.href;
}
function filterCodexDesktopCdpTargets(targets, port) {
  return targets.filter((target) => validateCodexDesktopCdpTarget(target, port) !== null);
}
function buildCodexDesktopCdpArguments(port, extraArguments = "") {
  assertCdpPort(port);
  return [
    `--remote-debugging-port=${port}`,
    "--remote-debugging-address=127.0.0.1",
    `--remote-allow-origins=http://127.0.0.1:${port}`,
    "--lang=zh-CN",
    ...extraArguments ? [extraArguments] : []
  ].join(" ");
}
function validateCodexDesktopAppUserModelId(value) {
  const appId = value.trim();
  if (!/^OpenAI\.Codex(?:Beta)?_[A-Za-z0-9.]+!App$/i.test(appId)) {
    throw new Error("Codex Desktop \u5E94\u7528\u6807\u8BC6\u4E0D\u53EF\u4FE1");
  }
  return appId;
}
function getAvailableLoopbackPort() {
  return new Promise((resolve, reject) => {
    const server = import_node_net.default.createServer();
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port: 0 }, () => {
      const address = server.address();
      server.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        if (!address || typeof address === "string") {
          reject(new Error("\u65E0\u6CD5\u5206\u914D Codex Desktop CDP \u7AEF\u53E3"));
          return;
        }
        resolve(assertCdpPort(address.port));
      });
    });
  });
}
var codexDesktopActivationModules = ["Microsoft.PowerShell.Utility"];
var codexDesktopCdpCommandTimeoutMs = 1e4;
var codexDesktopCdpPortOwnerArguments = ["-a", "-n", "-o"];
var codexDesktopCdpPortOwnerOutputBytes = 8 * 1024 * 1024;
var listeningRemoteEndpoints = /* @__PURE__ */ new Set(["0.0.0.0:0", "[::]:0"]);
function endpointPort(endpoint) {
  const value = endpoint.slice(endpoint.lastIndexOf(":") + 1);
  return /^\d{1,5}$/.test(value) ? Number(value) : null;
}
function parseCodexDesktopCdpPortOwners(output, port) {
  assertCdpPort(port);
  const owners = [];
  let tcpRows = 0;
  for (const line of output.split(/\r?\n/)) {
    const columns = line.trim().split(/\s+/);
    if (columns.length < 4 || !/^TCP(?:v6)?$/i.test(columns[0])) continue;
    const localPort = endpointPort(columns[1]);
    if (localPort === null) continue;
    tcpRows += 1;
    if (localPort !== port) continue;
    if (!listeningRemoteEndpoints.has(columns[2]) && columns[3].toUpperCase() !== "LISTENING") continue;
    const value = columns.length > 4 ? columns[columns.length - 1] : "";
    const processId = /^\d+$/.test(value) ? Number(value) : 0;
    if (!Number.isSafeInteger(processId) || processId <= 0) return null;
    if (!owners.includes(processId)) owners.push(processId);
  }
  return tcpRows ? owners : null;
}
function classifyCodexDesktopCdpPortOwnership(owners, expectedProcessId) {
  if (!owners.length) return "unbound";
  return owners.every((owner) => owner === expectedProcessId) ? "owned" : "foreign";
}
async function runNetstat(executable, argv, env) {
  const { stdout } = await execFileAsync3(executable, [...argv], {
    env,
    windowsHide: true,
    timeout: codexDesktopCdpCommandTimeoutMs,
    maxBuffer: codexDesktopCdpPortOwnerOutputBytes
  });
  return stdout;
}
async function resolveCodexDesktopCdpPortOwners(port, options = {}) {
  assertCdpPort(port);
  if ((options.platform ?? process.platform) !== "win32") throw new Error("Codex Desktop \u8C03\u8BD5\u7AEF\u53E3\u5F52\u5C5E\u67E5\u8BE2\u4EC5\u652F\u6301 Windows");
  const env = options.env ?? process.env;
  const stdout = await (options.run ?? runNetstat)(
    windowsSystemExecutable("netstat.exe", env, "win32", options.machinePaths),
    codexDesktopCdpPortOwnerArguments,
    trustedCommandEnvironment(env, options.machinePaths)
  );
  const owners = parseCodexDesktopCdpPortOwners(stdout, port);
  if (!owners) throw new Error("Codex Desktop \u8C03\u8BD5\u7AEF\u53E3\u7684\u76D1\u542C\u8FDB\u7A0B\u65E0\u6CD5\u8BC6\u522B");
  return owners;
}
function encodePowerShellCommand(script) {
  return Buffer.from(script, "utf16le").toString("base64");
}
var codexDesktopActivationScript = String.raw`$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
${buildPowerShellModuleImportStatement(codexDesktopActivationModules)}
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class XingMangCodexAppActivation {
  [ComImport, Guid("45BA127D-10A8-46EA-8AB7-56EA9078943C")]
  private class ApplicationActivationManager {}

  [ComImport, Guid("2e941141-7f97-4756-ba1d-9decde894a3d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IApplicationActivationManager {
    [PreserveSig]
    int ActivateApplication([MarshalAs(UnmanagedType.LPWStr)] string appUserModelId,
      [MarshalAs(UnmanagedType.LPWStr)] string arguments, uint options, out uint processId);
  }

  public static uint Activate(string appUserModelId, string arguments) {
    var manager = (IApplicationActivationManager)Activator.CreateInstance(typeof(ApplicationActivationManager));
    uint processId;
    var result = manager.ActivateApplication(appUserModelId, arguments, 0, out processId);
    if (result < 0) Marshal.ThrowExceptionForHR(result);
    return processId;
  }
}
'@
[XingMangCodexAppActivation]::Activate($env:XINGMANG_CODEX_APP_ID, $env:XINGMANG_CODEX_ARGS)`;
function parseCodexDesktopActivationProcessId(output) {
  const normalized2 = output.trim();
  if (!/^\d+$/.test(normalized2)) return null;
  const processId = Number(normalized2);
  return Number.isInteger(processId) && processId > 0 ? processId : null;
}
async function activateCodexDesktopWithCdp(appUserModelId, port, baseEnv = process.env, extraArguments = "") {
  try {
    return await activateCodexDesktop(appUserModelId, buildCodexDesktopCdpArguments(port, extraArguments), baseEnv);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Codex Desktop \u4E2D\u6587\u589E\u5F3A\u542F\u52A8\u5931\u8D25\uFF1A${message.slice(0, 500)}`, { cause: error });
  }
}
async function activateCodexDesktop(appUserModelId, argumentsValue = "", baseEnv = process.env) {
  if (process.platform !== "win32") throw new Error("Codex Desktop AppX \u6FC0\u6D3B\u4EC5\u652F\u6301 Windows");
  const appId = validateCodexDesktopAppUserModelId(appUserModelId);
  if (argumentsValue.includes("\0") || argumentsValue.length > 2048) {
    throw new Error("Codex Desktop \u6FC0\u6D3B\u53C2\u6570\u65E0\u6548");
  }
  try {
    const { stdout } = await execFileAsync3(resolveWindowsPowerShellExecutable(), [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      encodePowerShellCommand(codexDesktopActivationScript)
    ], {
      env: {
        ...trustedCommandEnvironment(baseEnv),
        XINGMANG_CODEX_APP_ID: appId,
        XINGMANG_CODEX_ARGS: argumentsValue
      },
      windowsHide: true,
      timeout: codexDesktopCdpCommandTimeoutMs,
      maxBuffer: 256 * 1024
    });
    return parseCodexDesktopActivationProcessId(stdout);
  } catch (error) {
    const failure = error;
    const stderr = typeof failure.stderr === "string" ? failure.stderr.trim() : "";
    const message = stderr || (typeof failure.message === "string" ? failure.message.trim() : "");
    throw new Error(`Codex Desktop AppX \u6FC0\u6D3B\u5931\u8D25\uFF1A${(message || "Windows AppX \u6FC0\u6D3B\u5931\u8D25").slice(0, 500)}`, { cause: error });
  }
}
function defaultWebSocket(url) {
  const Constructor = globalThis.WebSocket;
  if (!Constructor) throw new Error("\u5F53\u524D\u8FD0\u884C\u65F6\u4E0D\u652F\u6301 CDP WebSocket");
  return new Constructor(url);
}
function cdpMessageText(data) {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
  return null;
}
async function sendCdpCommand(socket, id, method, params) {
  if (socket.readyState !== 1) throw new Error("Codex Desktop CDP WebSocket \u5C1A\u672A\u8FDE\u63A5");
  return new Promise((resolve, reject) => {
    let timer = setTimeout(() => {
      cleanup();
      reject(new Error(`CDP \u547D\u4EE4 ${method} \u8D85\u65F6`));
    }, cdpCommandTimeoutMs);
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      socket.removeEventListener("message", onMessage);
      socket.removeEventListener("error", onError);
      socket.removeEventListener("close", onClose);
    };
    const onMessage = (event) => {
      const text = cdpMessageText(event?.data);
      if (!text || text.length > maximumCdpResponseBytes) return;
      let value;
      try {
        value = JSON.parse(text);
      } catch {
        return;
      }
      if (value.id !== id) return;
      cleanup();
      resolve(value);
    };
    const onError = () => {
      cleanup();
      reject(new Error(`CDP \u547D\u4EE4 ${method} \u8FDE\u63A5\u5931\u8D25`));
    };
    const onClose = () => {
      cleanup();
      reject(new Error(`CDP \u547D\u4EE4 ${method} \u8FDE\u63A5\u5DF2\u5173\u95ED`));
    };
    socket.addEventListener("message", onMessage);
    socket.addEventListener("error", onError);
    socket.addEventListener("close", onClose);
    try {
      socket.send(JSON.stringify({ id, method, params }));
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}
async function injectTarget(target, port, createWebSocket, reloadState) {
  const endpoint = validateCodexDesktopCdpTarget(target, port);
  if (!endpoint) throw new Error("Codex Desktop CDP \u9875\u9762\u5730\u5740\u672A\u901A\u8FC7\u5B89\u5168\u6821\u9A8C");
  const socket = createWebSocket(endpoint);
  const waitForOpen = new Promise((resolve, reject) => {
    if (socket.readyState === 1) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("Codex Desktop CDP WebSocket \u8FDE\u63A5\u8D85\u65F6"));
    }, cdpCommandTimeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      socket.removeEventListener("open", onOpen);
      socket.removeEventListener("error", onError);
      socket.removeEventListener("close", onClose);
    };
    const onOpen = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error("Codex Desktop CDP WebSocket \u8FDE\u63A5\u5931\u8D25"));
    };
    const onClose = () => {
      cleanup();
      reject(new Error("Codex Desktop CDP WebSocket \u5DF2\u5173\u95ED"));
    };
    socket.addEventListener("open", onOpen);
    socket.addEventListener("error", onError);
    socket.addEventListener("close", onClose);
  });
  try {
    await waitForOpen;
    let commandId = 0;
    const enable = await sendCdpCommand(socket, ++commandId, "Page.enable", {});
    if (enable.error) throw new Error("CDP Page.enable \u8FD4\u56DE\u9519\u8BEF");
    const registration = await sendCdpCommand(socket, ++commandId, "Page.addScriptToEvaluateOnNewDocument", {
      source: codexChineseNewDocumentScript
    });
    if (registration.error) throw new Error("CDP \u4E2D\u6587\u811A\u672C\u6CE8\u518C\u5931\u8D25");
    const applyRuntime = async () => {
      const evaluation = await sendCdpCommand(socket, ++commandId, "Runtime.evaluate", {
        expression: codexChineseRuntimeScript,
        awaitPromise: false,
        returnByValue: true,
        userGesture: true,
        allowUnsafeEvalBlockedByCSP: true
      });
      if (evaluation.error || evaluation.result?.exceptionDetails) {
        throw new Error("CDP \u4E2D\u6587\u811A\u672C\u6267\u884C\u5931\u8D25");
      }
    };
    const inspectRuntime = async () => readRendererProbeResult(await sendCdpCommand(socket, ++commandId, "Runtime.evaluate", {
      expression: codexRendererProbeScript,
      awaitPromise: false,
      returnByValue: true,
      userGesture: false,
      allowUnsafeEvalBlockedByCSP: true
    }));
    await applyRuntime();
    return {
      endpoint,
      close: () => {
        try {
          socket.close(1e3, "done");
        } catch {
        }
      },
      inspect: async () => {
        let probe = await inspectRuntime();
        if (!probe.patchInstalled && probe.documentIdentity !== null) {
          await applyRuntime();
          probe = await inspectRuntime();
        }
        if (reloadState.previousDocument !== null) {
          if (probe.documentIdentity === null || probe.documentIdentity === reloadState.previousDocument) {
            return { ...probe, ready: false };
          }
          reloadState.previousDocument = null;
        }
        if (probe.ready) return probe;
        if (!reloadState.attempted && probe.rendererReady && probe.documentReady && probe.patchReady && probe.documentIdentity !== null) {
          reloadState.attempted = true;
          reloadState.previousDocument = probe.documentIdentity;
          const reload = await sendCdpCommand(socket, ++commandId, "Page.reload", { ignoreCache: false });
          if (reload.error) throw new Error("CDP \u4E2D\u6587\u914D\u7F6E\u91CD\u65B0\u52A0\u8F7D\u5931\u8D25");
          return {
            ...probe,
            ready: false,
            rendererReady: false,
            documentReady: false,
            patchReady: false,
            interfaceShown: false
          };
        }
        return probe;
      }
    };
  } catch (error) {
    try {
      socket.close(1e3, "done");
    } catch {
    }
    throw error;
  }
}
var codexRendererProbeScript = String.raw`(() => {
  const text = document.body?.innerText || "";
  const state = globalThis.__xingmangCodexChineseLocaleState;
  return JSON.stringify({
    codexRendererProbe: true,
    hasBridge: Boolean(globalThis.electronBridge && typeof globalThis.electronBridge.sendMessageFromView === "function"),
    hasAppRoot: Boolean(document.querySelector("#root")),
    textLength: text.length,
    documentReady: document.readyState !== "loading",
    documentIdentity: performance.timeOrigin,
    patchInstalled: Boolean(state && state.runtimeVersion === 3),
    patchReady: Boolean(state && state.patchedClients > 0 && state.patchedConfigs > 0),
    localeReadObserved: Boolean(state && state.localeReads > 0),
    nativeLocaleEnabled: Boolean(state && state.nativeI18n),
    navigatorLocale: navigator.language,
  });
})();`;
var codexInterfaceTextLength = 40;
function readRendererProbeResult(response) {
  const unavailable = { ready: false, rendererReady: false, documentReady: false, patchReady: false, patchInstalled: false, documentIdentity: null, interfaceShown: false, localeReadObserved: false, nativeLocaleEnabled: false };
  if (response.error || response.result?.exceptionDetails) return unavailable;
  const value = response.result?.result?.value;
  if (typeof value !== "string") return unavailable;
  try {
    const parsed = JSON.parse(value);
    const rendererReady = parsed.codexRendererProbe === true && parsed.hasBridge === true && (parsed.hasAppRoot === true || typeof parsed.textLength === "number" && parsed.textLength >= codexInterfaceTextLength);
    const patchReady = parsed.patchReady === true && parsed.navigatorLocale === "zh-CN";
    const documentReady = parsed.documentReady === true;
    const patchInstalled = parsed.patchInstalled === true;
    const documentIdentity = typeof parsed.documentIdentity === "number" && Number.isFinite(parsed.documentIdentity) && parsed.documentIdentity > 0 ? parsed.documentIdentity : null;
    const localeReadObserved = parsed.localeReadObserved === true;
    const nativeLocaleEnabled = parsed.nativeLocaleEnabled === true;
    const chineseConfirmed = patchReady && localeReadObserved || nativeLocaleEnabled && typeof parsed.textLength === "number" && parsed.textLength >= codexInterfaceTextLength;
    return {
      ready: rendererReady && documentReady && patchInstalled && documentIdentity !== null && chineseConfirmed,
      rendererReady,
      documentReady,
      patchReady,
      patchInstalled,
      documentIdentity,
      interfaceShown: typeof parsed.textLength === "number" && parsed.textLength >= codexInterfaceTextLength,
      localeReadObserved,
      nativeLocaleEnabled
    };
  } catch {
    return unavailable;
  }
}
function describeRendererProbe(probe) {
  if (!probe) return "";
  return `\uFF08\u754C\u9762${probe.interfaceShown ? "\u5DF2\u753B\u51FA" : "\u8FD8\u505C\u5728\u542F\u52A8\u90A3\u4E00\u5C4F"}\uFF0C\u8865\u4E01${probe.patchInstalled ? "\u5DF2\u6302\u4E0A" : "\u6CA1\u6302\u4E0A"}\uFF0C${probe.patchReady ? "\u627E\u5230\u4E86" : "\u6CA1\u627E\u5230"}\u8BED\u8A00\u5F00\u5173\uFF0CCodex ${probe.localeReadObserved ? "\u8BFB\u8FC7" : "\u6CA1\u8BFB\u8FC7"}\u5F00\u5173\uFF0COpenAI \u4E0B\u53D1\u7684\u5F00\u5173${probe.nativeLocaleEnabled ? "\u5F00\u7740" : "\u6CA1\u5F00"}\uFF09`;
}
async function listTargets(port, fetchImpl) {
  const response = await fetchImpl(`http://127.0.0.1:${assertCdpPort(port)}/json/list`, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(cdpDiscoveryTimeoutMs)
  });
  if (!response.ok) throw new Error(`CDP \u76EE\u6807\u67E5\u8BE2\u8FD4\u56DE HTTP ${response.status}`);
  const body = await readBoundedResponseText(response, maximumCdpResponseBytes, "CDP \u76EE\u6807", {
    oversizeMessage: "CDP \u76EE\u6807\u54CD\u5E94\u8FC7\u5927"
  });
  const value = JSON.parse(body);
  if (!Array.isArray(value)) throw new Error("CDP \u76EE\u6807\u54CD\u5E94\u683C\u5F0F\u65E0\u6548");
  return value.filter((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
    const record = entry;
    return typeof record.id === "string" && typeof record.type === "string" && typeof record.url === "string" && typeof record.webSocketDebuggerUrl === "string";
  });
}
async function injectCodexDesktopChineseLocale(port, options) {
  assertCdpPort(port);
  const expectedProcessId = options.expectedProcessId;
  if (expectedProcessId === null || !Number.isInteger(expectedProcessId) || expectedProcessId <= 0) {
    throw new Error("\u672A\u53D6\u5F97 Codex Desktop \u8FDB\u7A0B\u53F7\uFF0C\u65E0\u6CD5\u786E\u8BA4\u8C03\u8BD5\u7AEF\u53E3\u5F52\u5C5E");
  }
  const fetchImpl = options.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") throw new Error("\u5F53\u524D\u8FD0\u884C\u65F6\u4E0D\u652F\u6301 CDP HTTP \u67E5\u8BE2");
  const createWebSocket = options.createWebSocket ?? defaultWebSocket;
  const delay = options.delay ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  const resolvePortOwnerProcessIds = options.resolvePortOwnerProcessIds ?? resolveCodexDesktopCdpPortOwners;
  let ownershipVerifiedAt = 0;
  const inspectPortOwnership = async () => {
    if (ownershipVerifiedAt && Date.now() - ownershipVerifiedAt < cdpPortOwnershipRevalidateMs) return "owned";
    let owners;
    try {
      owners = await resolvePortOwnerProcessIds(port);
    } catch {
      return null;
    }
    const ownership = classifyCodexDesktopCdpPortOwnership(owners, expectedProcessId);
    if (ownership === "foreign") {
      throw new Error(`Codex Desktop \u8C03\u8BD5\u7AEF\u53E3 ${port} \u88AB\u5176\u4ED6\u8FDB\u7A0B\u5360\u7528\uFF0C\u5DF2\u53D6\u6D88\u4E2D\u6587\u589E\u5F3A`);
    }
    if (ownership === "owned") ownershipVerifiedAt = Date.now();
    return ownership;
  };
  let lastError = null;
  let unansweredLookups = 0;
  let injectedTargets = 0;
  const sessions = /* @__PURE__ */ new Map();
  const reloadStates = /* @__PURE__ */ new Map();
  let rendererFound = false;
  let lastRendererProbe = null;
  let codexStarting = false;
  const startedAt = Date.now();
  const withinBudget = (attempt) => codexStarting ? attempt <= cdpStartupScreenAttempts && Date.now() < startedAt + cdpStartupScreenDeadlineMs : attempt <= cdpDiscoveryAttempts && Date.now() < startedAt + cdpDiscoveryDeadlineMs;
  try {
    for (let attempt = 1; withinBudget(attempt); attempt += 1) {
      const ownership = await inspectPortOwnership();
      if (ownership === null) {
        unansweredLookups += 1;
        lastError = new Error(cdpPortOwnerUnconfirmedMessage);
        if (unansweredLookups >= cdpPortOwnerLookupFailureLimit) break;
        await delay(500);
        continue;
      }
      unansweredLookups = 0;
      if (ownership === "unbound") {
        lastError = new Error("Codex Desktop \u8C03\u8BD5\u7AEF\u53E3\u5C1A\u672A\u5C31\u7EEA");
        await delay(500);
        continue;
      }
      try {
        const priority = { page: 0, iframe: 1, webview: 2 };
        const targets = filterCodexDesktopCdpTargets(await listTargets(port, fetchImpl), port).sort((left, right) => priority[left.type.toLowerCase()] - priority[right.type.toLowerCase()]);
        let startingThisRound = null;
        const visibleIds = new Set(targets.map((target) => target.id));
        for (const [id, session] of sessions) {
          if (!visibleIds.has(id)) {
            session.close();
            sessions.delete(id);
          }
        }
        for (const target of targets) {
          try {
            let session = sessions.get(target.id);
            if (session && session.endpoint !== validateCodexDesktopCdpTarget(target, port)) {
              session.close();
              sessions.delete(target.id);
              session = void 0;
            }
            if (!session) {
              const identity = `${target.id}:${target.webSocketDebuggerUrl}`;
              const reloadState = reloadStates.get(identity) ?? { attempted: false, previousDocument: null };
              reloadStates.set(identity, reloadState);
              session = await injectTarget(target, port, createWebSocket, reloadState);
              sessions.set(target.id, session);
              injectedTargets += 1;
            }
            const result = await session.inspect();
            rendererFound ||= result.rendererReady;
            if (result.ready) return { injectedTargets, attempts: attempt };
            if (result.rendererReady) {
              lastRendererProbe = result;
              startingThisRound = (startingThisRound ?? true) && !result.interfaceShown;
            }
          } catch (error) {
            lastError = error;
            sessions.get(target.id)?.close();
            sessions.delete(target.id);
          }
        }
        if (startingThisRound !== null) codexStarting = startingThisRound;
      } catch (error) {
        lastError = error;
      }
      await delay(500);
    }
  } finally {
    for (const session of sessions.values()) session.close();
  }
  const detail = lastError instanceof Error ? `\uFF1A${lastError.message}` : "";
  if (rendererFound) throw new Error(`Codex Desktop \u9875\u9762\u5DF2\u542F\u52A8\uFF0C\u4F46\u672A\u786E\u8BA4\u4E2D\u6587\u914D\u7F6E\u751F\u6548${describeRendererProbe(lastRendererProbe)}${detail}`);
  if (unansweredLookups) throw new Error(cdpPortOwnerUnconfirmedMessage);
  throw new Error(`Codex Desktop \u542F\u52A8\u540E\u672A\u627E\u5230\u53EF\u6CE8\u5165\u7684\u9875\u9762${detail}`);
}

// electron/catalog.ts
var providerIds = ["claude", "codex", "grok", "gemini"];
var retiredProviderIds = ["gemini"];
function isRetiredProviderId(value) {
  return typeof value === "string" && retiredProviderIds.includes(value);
}
var activeProviderIds = providerIds.filter(
  (provider) => !isRetiredProviderId(provider)
);
var providerBaseUrls = {
  claude: "https://xm.solov.cc",
  codex: "https://xm.solov.cc/v1",
  grok: "https://xm.solov.cc/v1",
  gemini: "https://xm.solov.cc"
};

// electron/relay-sites.ts
var relayRouteSiteIds = Object.freeze(["solov", "solov-api"]);
var relayAutoPreferredLines = Object.freeze({
  solov: "direct",
  "solov-api": "primary"
});
var relaySites = [
  {
    id: "solov",
    // 命名已由老板拍板(2026-08-10):品牌统一「星芒AI」,括号内仅保留账号模式的最小区分
    label: "\u661F\u8292AI\uFF08\u8D26\u53F7\u767B\u5F55\uFF09",
    providerBaseUrls,
    // 官网/取 Key 页指向账号域 xm.solov.cc(老板拍板 2026-08-10;同日
    // 中转也统一切到 xm,见 catalog.ts)。中转连通性探测不借用
    // websiteUrl,走 relayApiProbeBaseUrl(见下)——今天两者恰好同域,
    // 但探测必须永远跟着 CLI 实际调用的域走,不跟营销页走。
    websiteUrl: "https://xm.solov.cc",
    keysPageUrl: "https://xm.solov.cc/keys",
    // 两个开票中心的域名与站点的对应以开票那边生产栈的 INVOICE_PORTAL_ORIGINS 为准；换了要跟着发版
    // （开票窗口只许停在这个地址的 origin 上）。
    invoicePortalUrl: "https://invoice-xm.solov.cc/orders",
    accountBackend: "new-api",
    accountBaseUrl: "https://xm.solov.cc"
  },
  {
    id: "solov-api",
    label: "\u661F\u8292AI\uFF08\u5386\u53F2\u8D26\u53F7\uFF09",
    providerBaseUrls: {
      claude: "https://api.solov.cc",
      codex: "https://api.solov.cc/v1",
      grok: "https://api.solov.cc/v1",
      gemini: "https://api.solov.cc"
    },
    websiteUrl: "https://api.solov.cc",
    keysPageUrl: "https://api.solov.cc/keys",
    invoicePortalUrl: "https://invoice-api.solov.cc/orders",
    accountBackend: "sub2api",
    accountBaseUrl: "https://api.solov.cc"
  }
];
var defaultRelaySiteId = relaySites[0].id;
var siteEndpoints = /* @__PURE__ */ new Map([
  ["solov", Object.freeze([
    Object.freeze({ id: "primary", origin: "https://xm.solov.cc" }),
    // 直连走自己的域名（证书是公共签发的，照常校验），服务器 IP 只在服务端 DNS 里，换 IP 不用发版。
    // 38.147.105.28:8443 是服务端的临时测试入口，域名版发出去以后关掉：只留作别名，认得出、迁得走
    // 按它写过的旧配置，新配置一律写域名，加速规则也不带它。
    Object.freeze({
      id: "direct",
      origin: "https://xm-direct.solov.cc",
      aliases: Object.freeze(["https://38.147.105.28:8443"])
    })
  ])],
  ["solov-api", Object.freeze([
    Object.freeze({ id: "primary", origin: "https://api.solov.cc" }),
    // 历史账号的直连：服务端给的域名，白名单里放着星芒用到的历史账号接口（sub2api-relay-backend.ts
    // 写死的是默认线路的地址，改走直连靠 relay-line-fetch.ts 换请求地址，那个文件不动）。
    Object.freeze({ id: "direct", origin: "https://api-direct.solov.cc" })
  ])]
]);

// electron/codex-desktop-startup-route.ts
var codexStartupConfigHost = "ab.chatgpt.com";
var hostResolverRulesPattern = /^MAP ab\.chatgpt\.com 127\.0\.0\.1:\d{1,5}$/;
var noCodexDesktopStartupRoute = Object.freeze({ kind: "none" });
function buildCodexStartupHostResolverRules(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Codex \u542F\u52A8\u53C2\u6570\u91CC\u7684\u7AEF\u53E3\u65E0\u6548");
  return `MAP ${codexStartupConfigHost} 127.0.0.1:${port}`;
}
function assertHostResolverRules(rules) {
  if (!hostResolverRulesPattern.test(rules)) throw new Error("Codex \u542F\u52A8\u53C2\u6570\u65E0\u6548");
}
function formatCodexStartupWindowsArgument(rules) {
  assertHostResolverRules(rules);
  return `--host-resolver-rules="${rules}"`;
}

// ../../../tmp/probe2/entry.ts
var run = (0, import_node_util4.promisify)(import_node_child_process5.execFile);
var sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function ps(script) {
  const { stdout } = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { maxBuffer: 8 * 1024 * 1024 });
  return stdout.trim();
}
async function processTree(label) {
  const out = await ps("Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -like '*WindowsApps*OpenAI.Codex*' } | ForEach-Object { '{0} parent={1} {2} :: {3}' -f $_.ProcessId, $_.ParentProcessId, $_.Name, ([string]$_.CommandLine).Substring(0, [Math]::Min(260, ([string]$_.CommandLine).Length)) }");
  console.log(`PROCS ${label}
${out}`);
}
async function cdpPage(port) {
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  console.log("TARGETS", JSON.stringify(list.map((t) => ({ type: t.type, url: t.url.slice(0, 90), title: t.title }))));
  return list.find((t) => t.type === "page" && /^app:\/\//.test(t.url)) ?? list.find((t) => t.type === "page") ?? null;
}
async function evaluate(wsUrl, expressions, shot) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  let id = 0;
  const pending = /* @__PURE__ */ new Map();
  ws.onmessage = (event) => {
    const msg = JSON.parse(String(event.data));
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  };
  const send = (method, params = {}) => new Promise((resolve) => {
    const n = ++id;
    pending.set(n, resolve);
    ws.send(JSON.stringify({ id: n, method, params }));
  });
  for (const [name, expression] of Object.entries(expressions)) {
    const r = await send("Runtime.evaluate", { expression, returnByValue: true, timeout: 15e3 });
    console.log(`EVAL ${name} = ${JSON.stringify(r.result?.result?.value ?? r).slice(0, 2500)}`);
  }
  if (shot) {
    const img = await send("Page.captureScreenshot", { format: "png" });
    if (img.result?.data) import_node_fs13.default.writeFileSync(shot, Buffer.from(img.result.data, "base64"));
  }
  ws.close();
}
var probeExpressions = {
  lang: "document.documentElement.lang",
  cjk: '(document.body ? document.body.innerText : "").match(/[\\u4e00-\\u9fff]/g)?.length ?? 0',
  text: '(document.body ? document.body.innerText : "").slice(0, 600)',
  state: "JSON.stringify(globalThis.__xingmangCodexChineseLocaleState ?? null)",
  navigatorLanguage: "navigator.language"
};
async function windows() {
  const pkg = JSON.parse(await ps("Get-AppxPackage -Name 'OpenAI.Codex*' | Select-Object -First 1 Name,Version,InstallLocation,PackageFamilyName | ConvertTo-Json -Compress"));
  console.log("PACKAGE", JSON.stringify(pkg));
  const aumid = (await ps("(Get-StartApps | Where-Object { $_.AppID -like 'OpenAI.Codex*!App' } | Select-Object -First 1).AppID")).trim();
  console.log("APPID", aumid);
  const codexHome = import_node_path13.default.join(process.env.USERPROFILE ?? "", ".codex");
  import_node_fs13.default.mkdirSync(codexHome, { recursive: true });
  const status = inspectCodexDesktopLocale({ codexHome, installed: true, version: pkg.Version, installDirectory: pkg.InstallLocation, running: false, platform: "win32" });
  console.log("LOCALE", JSON.stringify(status.chineseResources), "defaultPatch=", shouldDefaultToCodexDesktopChineseRuntimePatch(status), "error=", status.error);
  const scenario = process.argv[2] ?? "patch";
  if (scenario === "detect") return;
  const port = await getAvailableLoopbackPort();
  const deadPort = await getAvailableLoopbackPort();
  const extra = formatCodexStartupWindowsArgument(buildCodexStartupHostResolverRules(deadPort));
  const started = Date.now();
  let pid;
  if (scenario === "plain") {
    pid = await activateCodexDesktop(aumid, extra);
    console.log("PLAIN pid", pid);
    await sleep(4e4);
    await processTree("plain");
    return;
  }
  pid = await activateCodexDesktopWithCdp(aumid, port, process.env, extra);
  console.log("ACTIVATED pid", pid, "port", port, "ms", Date.now() - started);
  for (let i = 0; i < 20; i += 1) {
    await sleep(1500);
    let owners = [];
    try {
      owners = await resolveCodexDesktopCdpPortOwners(port);
    } catch (error) {
      console.log("OWNERS error", String(error));
    }
    if (owners.length) {
      console.log("OWNERS", JSON.stringify(owners), "activated", pid, "after ms", Date.now() - started);
      break;
    }
    if (i === 19) console.log("OWNERS none after 30s");
  }
  await processTree("after-activate");
  try {
    const result = await injectCodexDesktopChineseLocale(port, { expectedProcessId: pid });
    console.log("INJECT ok", JSON.stringify(result), "ms", Date.now() - started);
  } catch (error) {
    console.log("INJECT failed", error instanceof Error ? error.message : String(error), "ms", Date.now() - started);
    try {
      const result = await injectCodexDesktopChineseLocale(port, { expectedProcessId: pid, resolvePortOwnerProcessIds: async () => [pid ?? 0] });
      console.log("INJECT-RELAXED ok", JSON.stringify(result));
    } catch (relaxed) {
      console.log("INJECT-RELAXED failed", relaxed instanceof Error ? relaxed.message : String(relaxed));
    }
  }
  await sleep(15e3);
  const page = await cdpPage(port).catch((error) => {
    console.log("CDP list failed", String(error));
    return null;
  });
  if (page) await evaluate(page.webSocketDebuggerUrl, probeExpressions, import_node_path13.default.join(process.env.RUNNER_TEMP ?? ".", "codex-1212-patched.png"));
}
async function mac() {
  const app = process.argv[3];
  const status = inspectCodexDesktopLocale({ codexHome: import_node_path13.default.join(process.env.HOME ?? "", ".codex"), installed: true, version: "26.1212", installDirectory: app, running: false, platform: "darwin" });
  console.log("LOCALE mac", JSON.stringify(status.chineseResources), "error=", status.error);
}
(process.argv[2] === "mac" ? mac() : windows()).catch((error) => {
  console.log("PROBE error", error instanceof Error ? error.stack : String(error));
  process.exitCode = 1;
});
