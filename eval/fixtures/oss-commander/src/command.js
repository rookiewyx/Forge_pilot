// Adapted from commander.js (MIT License, Copyright (c) 2011 TJ Holowaychuk)
import { Option } from "./option.js";

function looksLikeNegativeNumber(token) {
  return /^-\d+(\.\d+)?$/.test(token);
}

export class Command {
  constructor(name = "") {
    this._name = name;
    this.options = [];
    this.commands = new Map();
    this._optionValues = {};
    this._optionValueSources = {};
    this.args = [];
  }

  addOption(option) {
    this.options.push(option);
    const attr = option.attributeName();
    if (option.negate) {
      this._optionValues[attr] = true;
      this._optionValueSources[attr] = "default";
    } else if (option.defaultValue !== undefined) {
      this._optionValues[attr] = Array.isArray(option.defaultValue)
        ? [...option.defaultValue]
        : option.defaultValue;
      this._optionValueSources[attr] = "default";
    }
    return this;
  }

  option(flags, description, parseArgOrDefault, defaultValue) {
    const opt = new Option(flags, description);
    if (typeof parseArgOrDefault === "function") {
      opt.argParser(parseArgOrDefault);
      if (defaultValue !== undefined) opt.default(defaultValue);
    } else if (parseArgOrDefault !== undefined) {
      opt.default(parseArgOrDefault);
    }
    return this.addOption(opt);
  }

  command(name) {
    const sub = new Command(name);
    this.commands.set(name, sub);
    return sub;
  }

  findOption(arg) {
    return this.options.find((opt) => arg === opt.short || arg === opt.long) ?? null;
  }

  opts() {
    return { ...this._optionValues };
  }

  _recordOptionValue(opt, rawValue) {
    const attr = opt.attributeName();
    const previousSource = this._optionValueSources[attr];
    const previous = previousSource === "cli" ? this._optionValues[attr] : undefined;
    const parsed = opt.parseArg ? opt.parseArg(rawValue, previous) : rawValue;

    if (opt.variadic) {
      if (previousSource !== "cli" || !Array.isArray(this._optionValues[attr])) {
        this._optionValues[attr] = [parsed];
      } else {
        this._optionValues[attr].push(parsed);
      }
    } else {
      this._optionValues[attr] = parsed;
    }
    this._optionValueSources[attr] = "cli";
  }

  parse(argv) {
    const tokens = [...argv];
    this.args = [];
    let literalMode = false;

    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (literalMode) {
        this.args.push(token);
        continue;
      }
      if (token === "--") {
        literalMode = true;
        continue;
      }

      if (this.args.length === 0 && this.commands.has(token)) {
        const sub = this.commands.get(token);
        sub.parse(tokens.slice(i + 1));
        this.activeSubcommand = sub;
        return this;
      }

      // Expand --flag=value inline syntax
      let flagPart = token;
      let inlineVal;
      if (token.startsWith("--") && token.includes("=")) {
        const eqIdx = token.indexOf("=");
        flagPart = token.slice(0, eqIdx);
        inlineVal = token.slice(eqIdx + 1);
      }

      const matched = this.findOption(flagPart);
      if (matched) {
        const attr = matched.attributeName();
        if (matched.isBoolean()) {
          this._optionValues[attr] = !matched.negate;
          this._optionValueSources[attr] = "cli";
          continue;
        }

        if (inlineVal !== undefined) {
          this._recordOptionValue(matched, inlineVal);
          continue;
        }

        if (matched.variadic) {
          const collected = [];
          while (i + 1 < tokens.length) {
            const peek = tokens[i + 1];
            if (peek === "--") break;
            if (peek.startsWith("-") && !looksLikeNegativeNumber(peek)) break;
            collected.push(peek);
            i += 1;
          }
          if (collected.length === 0 && matched.required) {
            throw new Error(`option '${matched.flags}' argument missing`);
          }
          for (const item of collected) {
            this._recordOptionValue(matched, item);
          }
          continue;
        }

        const nextToken = tokens[i + 1];
        const nextIsFlag = nextToken !== undefined && nextToken.startsWith("-") && !looksLikeNegativeNumber(nextToken);
        if (nextToken === undefined || nextIsFlag) {
          if (matched.required) {
            throw new Error(`option '${matched.flags}' argument missing`);
          }
          this._optionValues[attr] = true;
          this._optionValueSources[attr] = "cli";
        } else {
          i += 1;
          this._recordOptionValue(matched, nextToken);
        }
        continue;
      }

      if (token.startsWith("-") && token !== "-" && !looksLikeNegativeNumber(token)) {
        throw new Error(`unknown option '${token}'`);
      }

      this.args.push(token);
    }

    return this;
  }
}
