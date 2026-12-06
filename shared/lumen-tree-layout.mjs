// Adapted from Lumen's computeAdaptiveTreeLayout, desktop/src/canvas/autoLayout.ts (right direction).
// Markdown supplies a single acyclic root, so it can use Lumen's horizontal branch packing directly.
export function layoutTree(root, { hGap = 74, vGap = 14 } = {}) {
  const order = [root];
  for (let index = 0; index < order.length; index++) {
    for (const child of order[index].children) order.push(child);
  }
  const shapes = new Map();
  for (let index = order.length - 1; index >= 0; index--) {
    const node = order[index];
    const kids = node.children.map((child) => shapes.get(child));
    if (!kids.length) {
      shapes.set(node, { node, w: node.w, h: node.h, root: { x: 0, y: 0 }, children: [] });
      continue;
    }
    const stackHeight = kids.reduce((sum, child) => sum + child.h + vGap, -vGap);
    const stack = {
      w: node.w + hGap + Math.max(...kids.map((child) => child.w)),
      h: Math.max(node.h, stackHeight),
    };
    let y = (stack.h - stackHeight) / 2;
    const children = kids.map((shape) => {
      const placement = { x: node.w + hGap, y, shape };
      y += shape.h + vGap;
      return placement;
    });
    shapes.set(node, { node, ...stack, root: { x: 0, y: (stack.h - node.h) / 2 }, children });
  }
  const shape = shapes.get(root);
  const positions = new Map();
  const placed = [{ x: 0, y: 0, shape }];
  for (let index = 0; index < placed.length; index++) {
    const { x, y, shape } = placed[index];
    positions.set(shape.node, { x: x + shape.root.x, y: y + shape.root.y });
    for (const child of shape.children) placed.push({ x: x + child.x, y: y + child.y, shape: child.shape });
  }
  return { positions, width: shape.w, height: shape.h };
}
