const variable = "canvas width";
const link = (id, origin_id, origin_slot, target_id, target_slot, type = "INT") =>
  ({ id, origin_id, origin_slot, target_id, target_slot, type });
const outlet = (name, ...linkIds) => ({ name, linkIds });
const setter = (id, edge, type = "SetNode") =>
  ({ id, type, widgets_values: [variable], inputs: [{ name: "value", link: edge }] });
const getter = (id, type = "GetNode") => ({ id, type, widgets_values: [variable] });
const image = (id, edge) =>
  ({ id, type: "EmptyImage", widgets_values: { width: 16, height: 12, batch_size: 1, color: 0 },
    inputs: [{ name: "width", link: edge }] });
const save = (id, edge, prefix) =>
  ({ id, type: "SaveImage", widgets_values: { filename_prefix: prefix }, inputs: [{ name: "images", link: edge }] });

/** Two instances share the outer and inner definitions, but each outer Set
 * receives a different promoted input. A root Get must still see the root Set. */
export function scopedWidthCanvas() {
  const inner = {
    id: "inner",
    outputs: [outlet("image", 102)],
    nodes: [getter(1), image(2, 101)],
    links: [link(101, 1, 0, 2, 0), link(102, 2, 0, -20, 0, "IMAGE")],
  };
  const outer = {
    id: "outer",
    inputs: [outlet("width", 111)],
    outputs: [outlet("image", 112)],
    nodes: [setter(1, 111), { id: 2, type: "inner", outputs: [{ name: "image", links: [112] }] }],
    links: [link(111, -10, 0, 1, 0), link(112, 2, 0, -20, 0, "IMAGE")],
    definitions: { subgraphs: [inner] },
  };
  const instance = (id, width, edge) => ({
    id, type: "outer", widgets_values: { width },
    inputs: [{ name: "width", link: null, widget: { name: "width" } }],
    outputs: [{ name: "image", links: [edge] }],
  });
  return {
    nodes: [
      { id: 1, type: "PrimitiveNode", widgets_values: [64] }, setter(2, 1),
      getter(3), image(4, 2), save(5, 3, "root"),
      instance(6, 24, 4), save(7, 4, "first"),
      instance(8, 48, 5), save(9, 5, "second"),
    ],
    links: [
      link(1, 1, 0, 2, 0), link(2, 3, 0, 4, 0),
      link(3, 4, 0, 5, 0, "IMAGE"), link(4, 6, 0, 7, 0, "IMAGE"), link(5, 8, 0, 9, 0, "IMAGE"),
    ],
    definitions: { subgraphs: [outer] },
  };
}

export function widthsByOutput(graph) {
  return Object.fromEntries(Object.values(graph)
    .filter(n => n.class_type === "SaveImage")
    .map(n => [n.inputs.filename_prefix, graph[n.inputs.images[0]].inputs.width]));
}

export function siblingOnlyCanvas() {
  const canvas = scopedWidthCanvas();
  // Remove the root setter and the second instance. Now there is exactly one
  // remaining Set, but it belongs only to the first expanded subgraph.
  canvas.nodes = canvas.nodes.filter(n => ![1, 2, 8, 9].includes(n.id));
  canvas.links = canvas.links.filter(l => ![1, 5].includes(l.id));
  return canvas;
}
