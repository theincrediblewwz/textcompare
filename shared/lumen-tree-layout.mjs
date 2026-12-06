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

export function branchPath(parent, children) {
  const spine = Math.min(...children.map(({ x }) => x)) - 24;
  const top = Math.min(...children.map(({ y }) => y));
  const bottom = Math.max(...children.map(({ y }) => y));
  const curl = Math.min(12, (bottom - top) / 4);
  if (children.length === 1 || curl < 1 || spine - curl <= parent.x + 8) {
    return children.map(({ x, y }) => {
      const bend = (parent.x + x) / 2;
      return `M ${parent.x},${parent.y} C ${bend},${parent.y} ${bend},${y} ${x},${y}`;
    }).join(' ');
  }

  // Keep the curls the same size as the branches spread out. Put the middle bend near the parent.
  const middle = Math.max(top + 2 * curl, Math.min(bottom - 2 * curl, parent.y));
  const tip = spine - curl;
  const control = (parent.x + tip) / 2;
  const extent = (distance) => curl * (1 - Math.sqrt(distance / curl)) ** 2;
  const branches = children.map(({ x, y }) => {
    const endDistance = Math.min(y - top, bottom - y);
    const tipDistance = Math.abs(y - middle);
    const start = endDistance < curl ? spine + extent(endDistance)
      : tipDistance < curl ? spine - extent(tipDistance) : spine;
    return `M ${start},${y} H ${x}`;
  }).join(' ');
  return `M ${parent.x},${parent.y} C ${control},${parent.y} ${control},${middle} ${tip},${middle}
    M ${spine + curl},${top} Q ${spine},${top} ${spine},${top + curl} V ${middle - curl}
    Q ${spine},${middle} ${tip},${middle} Q ${spine},${middle} ${spine},${middle + curl}
    V ${bottom - curl} Q ${spine},${bottom} ${spine + curl},${bottom} ${branches}`;
}
