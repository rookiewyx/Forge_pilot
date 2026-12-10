function splitPath(pathname) {
  return pathname.split("/").filter(Boolean);
}

function scorePattern(segments) {
  // Higher specificity wins: static segment (3) > :param segment (2) > * wildcard (1)
  return segments.reduce((score, seg) => {
    if (seg === "*") return score * 10 + 1;
    if (seg.startsWith(":")) return score * 10 + 2;
    return score * 10 + 3;
  }, 0);
}

export class GatewayRouter {
  constructor() {
    this.routes = [];
  }

  register(method, pattern, handlerName) {
    const segments = splitPath(pattern);
    const hasWildcard = segments.includes("*");
    this.routes.push({
      method: method.toUpperCase(),
      pattern,
      segments,
      hasWildcard,
      specificity: scorePattern(segments),
      handlerName,
    });
  }

  match(method, pathname) {
    const upper = method.toUpperCase();
    const target = splitPath(pathname);
    const candidates = [];

    for (const route of this.routes) {
      if (route.method !== upper) continue;
      if (!route.hasWildcard && route.segments.length !== target.length) continue;
      if (route.hasWildcard && target.length < route.segments.length - 1) continue;

      const params = {};
      let matched = true;
      for (let i = 0; i < route.segments.length; i += 1) {
        const seg = route.segments[i];
        if (seg === "*") {
          params["*"] = target.slice(i).join("/");
          break;
        }
        if (i >= target.length) {
          matched = false;
          break;
        }
        if (seg.startsWith(":")) {
          params[seg.slice(1)] = target[i];
        } else if (seg !== target[i]) {
          matched = false;
          break;
        }
      }
      if (matched) {
        candidates.push({ route, params });
      }
    }

    if (candidates.length === 0) return null;
    candidates.sort((a, b) => {
      if (b.route.segments.length !== a.route.segments.length) {
        if (!a.route.hasWildcard && !b.route.hasWildcard) {
          return b.route.segments.length - a.route.segments.length;
        }
      }
      return b.route.specificity - a.route.specificity;
    });
    const best = candidates[0];
    return { handlerName: best.route.handlerName, pattern: best.route.pattern, params: best.params };
  }
}
