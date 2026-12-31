/**
 * Stable placeholders for bare imports in cell build output.
 *
 * A cached artifact is reused by later page loads, so it cannot contain the
 * blob URLs of one particular load. The build worker marks every external
 * bare specifier with a token; the boot layer replaces those tokens with the
 * current vendor/dependency blob URLs before importing the artifact.
 */
const PREFIX = "__CELL_IMPORT:";
const TERMINATOR = ";";

/** One stable, quote-safe token for a bare import specifier. */
export function cellImportToken(specifier) {
  return `${PREFIX}${encodeURIComponent(specifier)}${TERMINATOR}`;
}

/**
 * Replace every bare-import token in `text` with its bound URL. The
 * terminator keeps one specifier's token from matching inside another's; the
 * length ordering is a cheap extra guard. Throwing means an artifact and its
 * bindings disagree, so the caller must not use the artifact.
 */
export function renderCellImports(text, bindings) {
  const pairs = Object.keys(bindings)
    .map((specifier) => [cellImportToken(specifier), bindings[specifier]])
    .sort((left, right) => right[0].length - left[0].length);
  let out = text;
  for (const [token, url] of pairs) {
    if (out.includes(token)) out = out.split(token).join(url);
  }
  if (out.includes(PREFIX)) {
    const at = out.indexOf(PREFIX);
    throw new Error(`构建产物还有未绑定的外部导入：${out.slice(at, at + 80)}`);
  }
  return out;
}
