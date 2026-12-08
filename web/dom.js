export const el = (id) => document.getElementById(id);

export function text(tag, value, className) {
  const node = document.createElement(tag);
  node.textContent = value;
  if (className) {
    node.className = className;
  }
  return node;
}

export function option(value, label) {
  const node = text('option', label);
  node.value = value;
  return node;
}

export function clear(node) {
  node.replaceChildren();
}
