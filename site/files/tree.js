/** Turn picked files with relative paths into the upload node tree. */

function sortNodes(nodes) {
  return nodes.sort((a, b) => {
    if (a.type !== b.type) return a.type === "dir" ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

/** Plain file selection: every file is a top-level node. */
export function fileNodes(files) {
  return [...files].map((file) => ({ type: "file", name: file.name, file }));
}

/**
 * Folder selection: paths such as `notes/sub/a.txt` become nested nodes.
 * Directory nodes created only by paths carry an empty children list.
 */
export function buildUploadTree(files) {
  const root = { children: [], dirs: new Map() };
  for (const file of files) {
    const relative = String(file.webkitRelativePath || file.relativePath || file.name);
    const parts = relative.split("/").filter((part) => part !== "");
    if (parts.length === 0) continue;
    let container = root;
    for (let index = 0; index < parts.length - 1; index += 1) {
      const name = parts[index];
      let node = container.dirs.get(name);
      if (node === undefined) {
        node = { type: "dir", name, children: [], dirs: new Map() };
        container.children.push(node);
        container.dirs.set(name, node);
      }
      container = node;
    }
    container.children.push({ type: "file", name: parts[parts.length - 1], file });
  }

  function strip(container) {
    return sortNodes(
      container.children.map((node) =>
        node.type === "dir"
          ? { type: "dir", name: node.name, children: strip(node) }
          : { type: "file", name: node.name, file: node.file }
      )
    );
  }

  return strip(root);
}
