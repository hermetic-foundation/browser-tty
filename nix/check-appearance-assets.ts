import { strict as assert } from "node:assert";
import { resolve } from "node:path";
import { buildAppearanceAssetRegistry } from "../server/appearance/asset-registry.js";

const rootArgument = process.argv[2];
assert(rootArgument !== undefined, "an appearance data root is required");
const additionalBackgrounds = process.argv.slice(3);
const root = resolve(rootArgument);
const registry = await buildAppearanceAssetRegistry([root]);
const snapshot = registry.publicSnapshot;
const ids = (bundles: readonly { readonly id: string }[]): string[] =>
  bundles.map(({ id }) => id);

assert.deepEqual(ids(snapshot.fonts), ["jetbrains-mono-nerd"]);
assert.deepEqual(
  ids(snapshot.backgrounds),
  [
    "aurora",
    "aurora-canvas2d",
    "aurora-webgl2",
    "aurora-webgpu",
    "solid",
    ...additionalBackgrounds,
  ].toSorted(),
);
assert.deepEqual(ids(snapshot.themes), ["default"]);

const proceduralBackends = new Map([
  ["aurora", "auto"],
  ["aurora-canvas2d", "canvas2d"],
  ["aurora-webgl2", "webgl2"],
  ["aurora-webgpu", "webgpu"],
] as const);
for (const [id, backend] of proceduralBackends) {
  const background = snapshot.backgrounds.find((candidate) => candidate.id === id);
  assert(background !== undefined, `${id} is missing`);
  assert.equal(background.type, "procedural");
  if (background.type !== "procedural") continue;
  assert.equal(background.preset, "aurora");
  assert.equal(background.backend, backend);
}

const font = snapshot.fonts[0];
assert(font !== undefined, "the packaged default font is missing");
for (const face of Object.values(font.faces)) {
  assert(face.bytes > 0, "a packaged font face is empty");
  assert.equal(face.mimeType, "font/woff2");
  assert.match(
    face.url,
    /^\/api\/v1\/appearance\/assets\/[0-9a-f]{64}\/[0-9a-f]{64}$/u,
  );
}
