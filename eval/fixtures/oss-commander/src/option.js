// Adapted from commander.js (MIT License, Copyright (c) 2011 TJ Holowaychuk)

function camelcase(flag) {
  return flag.split("-").reduce((str, word) => str + word[0].toUpperCase() + word.slice(1));
}

export class Option {
  constructor(flags, description = "") {
    this.flags = flags;
    this.description = description;
    this.required = flags.includes("<");
    this.optional = flags.includes("[");
    this.variadic = /\w\.\.\.[>\]]$/.test(flags);
    this.short = null;
    this.long = null;
    this.negate = false;
    this.defaultValue = undefined;
    this.parseArg = undefined;

    const parts = flags.split(/[ ,|]+/);
    for (const part of parts) {
      if (/^-[^-]$/.test(part)) {
        this.short = part;
      } else if (/^--[^-]/.test(part)) {
        this.long = part;
        this.negate = part.startsWith("--no-");
      }
    }
  }

  default(value) {
    this.defaultValue = value;
    return this;
  }

  argParser(fn) {
    this.parseArg = fn;
    return this;
  }

  name() {
    if (this.long) {
      return this.long.replace(/^--/, "").replace(/^no-/, "");
    }
    return this.short.replace(/^-/, "");
  }

  attributeName() {
    return camelcase(this.name());
  }

  isBoolean() {
    return !this.required && !this.optional;
  }
}
