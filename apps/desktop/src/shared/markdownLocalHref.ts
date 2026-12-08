const SANDBOX_HREF_RE = /^sandbox:\/*(?:([a-z]:[\\/][^\n]*)|(\/[^\n]*))$/i;
const URL_WITH_DOUBLE_SLASH_RE = /^[a-z][a-z0-9+.-]*:\/\//i;
const POSITIVE_LINE_NUMBER_RE = /^[1-9]\d{0,6}$/;
const LINE_RANGE_SUFFIX_RE = /^([1-9]\d{0,6})-([1-9]\d{0,6})$/;
const LINE_ANCHOR_SUFFIX_RE =
  /#L([1-9]\d{0,6})(?:[C:]([1-9]\d{0,6}))?(?:-L?([1-9]\d{0,6})(?:[C:]([1-9]\d{0,6}))?)?$/;

export interface ParsedLineSuffix {
  href: string;
  line?: number;
  column?: number;
}

export function splitLocalLineSuffix(raw: string, allowFragment = true): ParsedLineSuffix {
  const href = raw.trim();
  if (!href) return { href };
  if (URL_WITH_DOUBLE_SLASH_RE.test(href) && !href.toLowerCase().startsWith('file://')) {
    return { href };
  }

  const anchor = allowFragment ? LINE_ANCHOR_SUFFIX_RE.exec(href) : null;
  if (anchor && anchor.index > 0) {
    const line = Number(anchor[1]);
    const column = anchor[2] !== undefined ? Number(anchor[2]) : undefined;
    const endLine = anchor[3] !== undefined ? Number(anchor[3]) : undefined;
    const endColumn = anchor[4] !== undefined ? Number(anchor[4]) : undefined;
    if (
      endLine !== undefined &&
      (endLine < line ||
        (endLine === line && column !== undefined && endColumn !== undefined && endColumn < column))
    ) {
      return { href };
    }
    return {
      href: href.slice(0, anchor.index),
      line,
      ...(column !== undefined ? { column } : {}),
    };
  }

  const lastColon = href.lastIndexOf(':');
  if (lastColon <= 0) return { href };

  const lastPart = href.slice(lastColon + 1);
  const beforeLastPart = href.slice(0, lastColon);

  const rangeMatch = lastPart.match(LINE_RANGE_SUFFIX_RE);
  if (rangeMatch) {
    const line = Number(rangeMatch[1]);
    const endLine = Number(rangeMatch[2]);
    if (!Number.isSafeInteger(line) || !Number.isSafeInteger(endLine) || endLine < line) {
      return { href };
    }
    return { href: beforeLastPart, line };
  }

  if (!POSITIVE_LINE_NUMBER_RE.test(lastPart)) return { href };

  const previousColon = beforeLastPart.lastIndexOf(':');
  const previousPart = previousColon >= 0 ? beforeLastPart.slice(previousColon + 1) : '';
  const hasColumn = POSITIVE_LINE_NUMBER_RE.test(previousPart);
  const base = hasColumn ? beforeLastPart.slice(0, previousColon) : beforeLastPart;
  if (!base) return { href };

  const line = Number(hasColumn ? previousPart : lastPart);
  const column = hasColumn ? Number(lastPart) : undefined;
  if (!Number.isSafeInteger(line) || line <= 0) return { href };
  if (column !== undefined && (!Number.isSafeInteger(column) || column <= 0)) return { href };

  return {
    href: base,
    line,
    ...(column !== undefined ? { column } : {}),
  };
}

export function normalizeSandboxHref(raw: string): string {
  const m = raw.match(SANDBOX_HREF_RE);
  if (!m) return raw;
  return m[1] ?? m[2] ?? raw;
}
