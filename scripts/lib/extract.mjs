import vm from "node:vm";
import { parse } from "@babel/parser";
import traverseModule from "@babel/traverse";
import generateModule from "@babel/generator";
import * as t from "@babel/types";

const traverse = traverseModule.default ?? traverseModule;
const generate = generateModule.default ?? generateModule;
const key = (n) => (n?.computed ? n.property?.value : n?.property?.name);
const unique = (items, label) => {
  if (items.length !== 1)
    throw new Error(
      `Expected one ${label}, found ${items.length}. Upstream code needs review.`,
    );
  return items[0];
};
const contains = (outer, inner) =>
  outer.start <= inner.start && outer.end >= inner.end;

// Structural anchors, not minified identifiers or bundle names. Ambiguity is a build error.
export function extract(source, { Path2D }) {
  const ast = parse(source, { sourceType: "script" });
  const aliases = new Map();
  traverse(ast, {
    CallExpression(p) {
      const n = p.node;
      if (
        !t.isMemberExpression(n.callee) ||
        key(n.callee) !== "parse" ||
        !t.isIdentifier(n.callee.object, { name: "JSON" })
      )
        return;
      const arg = n.arguments[0];
      if (
        !t.isCallExpression(arg) ||
        !t.isIdentifier(arg.callee, { name: "atob" }) ||
        !t.isStringLiteral(arg.arguments[0])
      )
        return;
      let map;
      try {
        map = JSON.parse(
          Buffer.from(arg.arguments[0].value, "base64").toString("utf8"),
        );
      } catch {
        return;
      }
      if (!map || Array.isArray(map) || typeof map !== "object") return;
      const pairs = Object.entries(map);
      if (
        !pairs.length ||
        !pairs.every(
          ([from, to]) =>
            /^[\w$]+$/.test(from) &&
            typeof to === "string" &&
            /^\$\d+$/.test(to),
        )
      )
        return;
      for (const [from, to] of pairs) {
        if (aliases.has(to) && aliases.get(to) !== from)
          throw new Error(`Conflicting API alias ${to}`);
        aliases.set(to, from);
      }
    },
  });
  traverse(ast, {
    MemberExpression(p) {
      const name = aliases.get(key(p.node));
      if (name) {
        p.node.property = t.identifier(name);
        p.node.computed = false;
      }
    },
  });

  const rawRecipes = [];
  const rarityArrays = [];
  const iconBodies = [];
  const iconLabels = [];
  const listRenderers = [];
  const defaultFonts = [];
  traverse(ast, {
    VariableDeclarator(p) {
      const n = p.node;
      if (
        t.isConditionalExpression(n.init) &&
        t.isMemberExpression(n.init.test?.left) &&
        key(n.init.test.left) === "font" &&
        t.isConditionalExpression(n.init.alternate) &&
        t.isStringLiteral(n.init.alternate.consequent) &&
        t.isNullLiteral(n.init.alternate.alternate)
      ) {
        defaultFonts.push(n.init.alternate.consequent.value);
      }
      if (
        t.isStringLiteral(n.init) &&
        /^\s*(?:[a-z0-9_]+ [1-9]\d*\n)+-\n/.test(n.init.value)
      )
        rawRecipes.push(p);
      if (
        t.isArrayExpression(n.init) &&
        n.init.elements.length > 1 &&
        n.init.elements.every(
          (e) =>
            t.isArrayExpression(e) &&
            t.isStringLiteral(e.elements[0]) &&
            t.isStringLiteral(e.elements[1]) &&
            /^#[a-f\d]{6}$/i.test(e.elements[1].value),
        )
      )
        rarityArrays.push(p);
    },
    FunctionDeclaration(p) {
      const seen = new Set();
      p.traverse({
        MemberExpression(q) {
          seen.add(key(q.node));
        },
      });
      if (
        p.node.params.length === 3 &&
        ["iconScale", "iconX", "iconY"].every((k) => seen.has(k))
      )
        iconBodies.push(p);
      if (
        ["iconNameLines", "iconNameScale", "measureText", "strokeText"].every(
          (k) => seen.has(k),
        )
      )
        iconLabels.push(p);
      if (
        p.node.params.length === 3 &&
        [
          "drawImage",
          "offsetTop",
          "scrollTop",
          "showIcons",
          "strokeText",
        ].every((k) => seen.has(k))
      )
        listRenderers.push(p);
    },
  });
  const raw = unique(rawRecipes, "recipe text");
  const rarity = unique(rarityArrays, "rarity table");
  const iconLabel = unique(iconLabels, "icon name renderer");
  // Mob icons use the same position arguments, so pair the petal renderer with
  // the icon name pass: the atlas draws them back to back in the same block.
  const iconBody = unique(
    iconBodies.filter((body) => drawsBeforeLabel(body, iconLabel)),
    "petal icon renderer",
  );
  const listRenderer = unique(listRenderers, "slot canvas renderer");
  const font = unique([...new Set(defaultFonts)], "production default font");
  function drawsBeforeLabel(body, label) {
    const bodyBinding = body.scope.getBinding(body.node.id.name);
    const references = label.scope.getBinding(
      label.node.id.name,
    )?.referencePaths;
    if (!bodyBinding || !references)
      throw new Error("Icon renderer bindings were not found");
    return references.some((ref) => {
      if (!ref.parentPath.isCallExpression()) return false;
      const previous = ref.parentPath.getStatementParent()?.getPrevSibling();
      if (!previous?.node) return false;
      let found = false;
      previous.traverse({
        CallExpression(call) {
          if (!t.isIdentifier(call.node.callee)) return;
          const binding = call.scope.getBinding(call.node.callee.name);
          if (binding?.path.node === bodyBinding.path.node) found = true;
        },
      });
      return found;
    });
  }
  const replacements = new Map();
  const hostBindings = new Map();
  const bindHost = (p, name, value) => {
    const binding = p.scope.getBinding(name);
    if (!binding) throw new Error(`Missing Canvas adapter binding: ${name}`);
    hostBindings.set(
      binding.path.node,
      t.variableDeclarator(t.identifier(name), value),
    );
  };
  const hostMember = (name) =>
    t.memberExpression(t.identifier("host"), t.identifier(name));
  const tileSizes = new Set();
  const scaleMethods = new Set();
  const quantityPasses = [];
  let quantityCount;
  let atlasCellField;
  listRenderer.traverse({
    CallExpression(p) {
      const n = p.node;
      if (
        t.isIdentifier(n.callee) &&
        t.isStringLiteral(n.arguments[0]) &&
        n.arguments[0].value.startsWith("<canvas")
      )
        bindHost(
          p,
          n.callee.name,
          t.arrowFunctionExpression([], hostMember("canvas")),
        );
      if (!t.isMemberExpression(n.callee)) return;
      if (
        key(n.callee) === "on" &&
        t.isStringLiteral(n.arguments[0], { value: "sprite_rendered" })
      )
        bindHost(
          p,
          n.callee.object.name,
          t.objectExpression([
            t.objectMethod(
              "method",
              t.identifier("on"),
              [],
              t.blockStatement([]),
            ),
          ]),
        );
      if (key(n.callee) === "drawImage") {
        const atlas = n.arguments[0];
        bindHost(p, atlas.name, hostMember("atlas"));
        // drawImage(atlas, cell * column, cell * row, cell, cell, ...)
        const cell = n.arguments[1];
        if (
          t.isBinaryExpression(cell, { operator: "*" }) &&
          t.isIdentifier(cell.left)
        ) {
          const init = p.scope.getBinding(cell.left.name)?.path.node.init;
          if (
            t.isMemberExpression(init) &&
            !init.computed &&
            t.isIdentifier(init.object, { name: atlas.name }) &&
            t.isIdentifier(init.property)
          )
            atlasCellField = init.property.name;
        }
      }
      const scale = n.arguments[0];
      if (
        t.isBinaryExpression(scale, { operator: "/" }) &&
        t.isMemberExpression(scale.left) &&
        key(scale.left) === "offsetWidth" &&
        t.isNumericLiteral(scale.right)
      ) {
        tileSizes.add(scale.right.value);
        scaleMethods.add(key(n.callee));
      }
    },
    MemberExpression(p) {
      if (key(p.node) === "showIcons")
        bindHost(
          p,
          p.node.object.name,
          t.objectExpression([
            t.objectProperty(t.identifier("showIcons"), t.booleanLiteral(true)),
          ]),
        );
      if (
        p.node.computed &&
        t.isIdentifier(p.node.object) &&
        generate(p.node.property).code.includes("petal-")
      )
        bindHost(p, p.node.object.name, hostMember("mapping"));
    },
    ForOfStatement(p) {
      const calls = new Set();
      let quantityText = false;
      let countField;
      p.traverse({
        CallExpression(q) {
          if (t.isMemberExpression(q.node.callee))
            calls.add(key(q.node.callee));
        },
        BinaryExpression(q) {
          const n = q.node;
          if (
            n.operator === "+" &&
            t.isStringLiteral(n.left, { value: "x" }) &&
            t.isCallExpression(n.right) &&
            t.isMemberExpression(n.right.arguments[0]) &&
            t.isIdentifier(n.right.arguments[0].object) &&
            t.isIdentifier(n.right.arguments[0].property)
          ) {
            quantityText = true;
            countField = n.right.arguments[0].property.name;
          }
        },
      });
      if (quantityText && calls.has("strokeText") && calls.has("fillText")) {
        quantityPasses.push(p);
        quantityCount = countField;
      }
    },
    IfStatement(p) {
      if (
        t.isIdentifier(p.node.test) &&
        generate(p.node.consequent).code.includes("rendering icons:")
      )
        bindHost(p, p.node.test.name, t.booleanLiteral(false));
    },
  });
  const quantityPass = unique(quantityPasses, "quantity label pass");
  if (!quantityCount)
    throw new Error("Quantity label count field was not found");
  for (const fn of [iconLabel, quantityPass])
    fn.traverse({
      AssignmentExpression(p) {
        const n = p.node;
        if (
          t.isMemberExpression(n.left) &&
          key(n.left) === "font" &&
          t.isBinaryExpression(n.right) &&
          t.isIdentifier(n.right.right)
        ) {
          const b = p.scope.getBinding(n.right.right.name);
          replacements.set(b.path.node, t.stringLiteral(JSON.stringify(font)));
        }
      },
      CallExpression(p) {
        const n = p.node;
        if (
          t.isIdentifier(n.callee) &&
          t.isStringLiteral(n.arguments[0], { value: "petals" }) &&
          t.isStringLiteral(n.arguments[2], { value: "name" })
        ) {
          const b = p.scope.getBinding(n.callee.name);
          replacements.set(
            b.path.node,
            t.arrowFunctionExpression(
              [
                t.identifier("category"),
                t.identifier("item"),
                t.identifier("field"),
              ],
              t.memberExpression(
                t.identifier("item"),
                t.identifier("field"),
                true,
              ),
            ),
          );
        }
      },
    });
  if (!atlasCellField) throw new Error("Atlas cell size field was not found");
  const scaleMethod = unique([...scaleMethods], "canvas scale helper");
  // Slot fields read by the list renderer, so the build adapter provides the
  // same object shape as the game.
  let petalField;
  let rarityField;
  listRenderer.traverse({
    MemberExpression(p) {
      if (
        !p.node.computed ||
        !generate(p.node.property).code.includes("petal-")
      )
        return;
      const fields = [];
      p.get("property").traverse({
        ReferencedIdentifier(q) {
          let init = q.scope.getBinding(q.node.name)?.path.node.init;
          if (t.isConditionalExpression(init)) init = init.alternate;
          if (
            t.isMemberExpression(init) &&
            !init.computed &&
            t.isIdentifier(init.property)
          )
            fields.push(init.property.name);
        },
      });
      if (fields.length === 2) [petalField, rarityField] = fields;
    },
  });
  if (!petalField || !rarityField)
    throw new Error("Slot mapping fields were not found");
  const slot = { petal: petalField, rarity: rarityField, count: quantityCount };
  const iconSizes = new Set();
  for (const ref of iconBody.scope.getBinding(iconBody.node.id.name)
    .referencePaths) {
    if (!ref.parentPath.isCallExpression()) continue;
    for (let p = ref.parentPath.parentPath; p; p = p.parentPath) {
      if (!p.isBlockStatement()) continue;
      const sizes = new Set();
      p.traverse({
        CallExpression(q) {
          const n = q.node,
            a = n.arguments[0];
          if (
            n.start < ref.node.start &&
            t.isMemberExpression(n.callee) &&
            key(n.callee) === scaleMethod &&
            t.isBinaryExpression(a, { operator: "/" }) &&
            t.isNumericLiteral(a.left, { value: 1 }) &&
            t.isNumericLiteral(a.right)
          )
            sizes.add(a.right.value);
        },
      });
      if (sizes.size) {
        if (sizes.size === 1) iconSizes.add([...sizes][0]);
        break;
      }
    }
  }
  const iconSize = unique([...iconSizes], "icon design size");
  const tileSize = unique([...tileSizes], "slot design size");
  const dataScope = raw.scope;
  const dataBlock = dataScope.path.node.body;
  if (!t.isBlockStatement(dataBlock))
    throw new Error("Recipe data scope is not a function body");

  // Locate the recipe parser through the recipe text reference; follow any function aliases.
  const recipeParsers = new Set(
    dataScope
      .getBinding(raw.node.id.name)
      .referencePaths.map((p) => p.getFunctionParent())
      .filter(Boolean)
      .map((p) => p.node),
  );
  function definition(binding) {
    if (binding?.path.isFunctionDeclaration()) return binding.path.node;
    if (
      binding?.path.isVariableDeclarator() &&
      t.isIdentifier(binding.path.node.init)
    ) {
      return definition(
        binding.path.scope.getBinding(binding.path.node.init.name),
      );
    }
  }
  const recipeInitializers = [];
  for (const statement of dataBlock.body) {
    if (!t.isVariableDeclaration(statement)) continue;
    for (const d of statement.declarations) {
      if (
        t.isCallExpression(d.init) &&
        t.isIdentifier(d.init.callee) &&
        recipeParsers.has(
          definition(dataScope.getBinding(d.init.callee.name)),
        ) &&
        d.init.arguments.length === 1 &&
        t.isIdentifier(d.init.arguments[0])
      )
        recipeInitializers.push({ d, statement });
    }
  }
  const recipeInit = unique(recipeInitializers, "recipe initialization");
  const petalName = recipeInit.d.init.arguments[0].name;
  const recipeName = recipeInit.d.id.name;
  const prefix = dataBlock.body
    .slice(0, dataBlock.body.indexOf(recipeInit.statement) + 1)
    .flatMap((statement) => {
      if (!t.isVariableDeclaration(statement)) return [statement];
      // The residual outer decoder alias is not part of the data initializer.
      const declarations = statement.declarations.filter(
        (d) =>
          !(
            t.isIdentifier(d.init) &&
            dataScope.getBinding(d.init.name) &&
            dataScope.getBinding(d.init.name).scope !== dataScope
          ),
      );
      return declarations.length
        ? [t.variableDeclaration(statement.kind, declarations)]
        : [];
    });
  const prefixEnd = recipeInit.statement.end;
  const extras = new Map();
  const collecting = new Set();
  const overrides = [];
  const scheduleCandidates = [];
  let propertyName;
  traverse(ast, {
    AssignmentExpression(p) {
      const n = p.node.left;
      if (
        t.isMemberExpression(n) &&
        key(n) === "draw" &&
        t.isMemberExpression(n.object) &&
        t.isIdentifier(n.object.object, { name: petalName })
      )
        overrides.push(p);
    },
    MemberExpression(p) {
      const n = p.node;
      if (
        !n.computed ||
        !t.isIdentifier(n.object, { name: recipeName }) ||
        !t.isBinaryExpression(n.property, { operator: "%" })
      )
        return;
      const rhs = n.property.right;
      if (
        !t.isMemberExpression(rhs) ||
        key(rhs) !== "length" ||
        !t.isIdentifier(rhs.object, { name: recipeName })
      )
        return;
      const fn = p.getFunctionParent();
      if (!fn || !t.isIdentifier(n.property.left)) return;
      const hourBinding = p.scope.getBinding(n.property.left.name);
      const floor = hourBinding?.path.node.init;
      if (
        !t.isCallExpression(floor) ||
        !t.isMemberExpression(floor.callee) ||
        key(floor.callee) !== "floor"
      )
        return;
      const division = floor.arguments[0];
      if (
        !t.isBinaryExpression(division, { operator: "/" }) ||
        !t.isIdentifier(division.left) ||
        !t.isIdentifier(division.right)
      )
        return;
      const nowBinding = p.scope.getBinding(division.left.name);
      const now = nowBinding?.path.node.init;
      if (
        !t.isCallExpression(now) ||
        !t.isMemberExpression(now.callee) ||
        key(now.callee) !== "now" ||
        !t.isIdentifier(now.callee.object, { name: "Date" })
      )
        return;
      const intervalBinding = p.scope.getBinding(division.right.name);
      const value = intervalBinding?.path.get("init").evaluate();
      if (
        !value?.confident ||
        !Number.isSafeInteger(value.value) ||
        value.value <= 0 ||
        !intervalBinding.constant
      )
        return;
      scheduleCandidates.push({
        intervalMs: value.value,
        line: fn.node.loc.start.line,
      });
    },
  });
  const schedule = unique(scheduleCandidates, "epoch-based recipe rotation");

  // Copy only renderer dependencies outside the already initialized data scope.
  // No UI initialization, network code, or game loop reaches the generated site.
  function collect(p) {
    p.traverse({
      ReferencedIdentifier(q) {
        const b = q.scope.getBinding(q.node.name);
        if (
          !b ||
          contains(p.node, b.path.node) ||
          (b.scope === dataScope && b.path.node.end <= prefixEnd)
        )
          return;
        if (extras.has(b.path.node) || collecting.has(b.path.node)) return;
        if (hostBindings.has(b.path.node)) return;
        const replaced = replacements.has(b.path.node);
        let declaration;
        if (replaced) {
          declaration = t.variableDeclaration("const", [
            t.variableDeclarator(
              t.identifier(q.node.name),
              replacements.get(b.path.node),
            ),
          ]);
        } else if (b.path.isFunctionDeclaration()) declaration = b.path.node;
        else if (b.path.isVariableDeclarator())
          declaration = t.variableDeclaration("const", [b.path.node]);
        else throw new Error(`Unsupported renderer dependency: ${q.node.name}`);
        // Dependencies first: a collected declaration may read a value declared
        // later in the game bundle (e.g. `const gp = go`).
        if (!replaced) {
          collecting.add(b.path.node);
          collect(b.path);
          collecting.delete(b.path.node);
        }
        extras.set(b.path.node, declaration);
      },
      CallExpression(q) {
        if (
          t.isStringLiteral(q.node.arguments[1], { value: "count" }) &&
          t.isIdentifier(q.node.callee)
        ) {
          propertyName ??= q.node.callee.name;
        }
      },
    });
  }
  extras.set(iconBody.node, iconBody.node);
  collect(iconBody);
  extras.set(iconLabel.node, iconLabel.node);
  collect(iconLabel);
  collect(listRenderer);
  for (const override of overrides) collect(override);
  if (!propertyName) throw new Error("Petal property evaluator was not found");
  const factory = t.functionDeclaration(
    t.identifier("paintSlot"),
    [t.identifier("host")],
    t.blockStatement([
      ...parse("const ResizeObserver=class{observe(){}};").program.body,
      t.variableDeclaration("const", [...hostBindings.values()]),
      listRenderer.node,
      ...parse(
        `const list=new ${listRenderer.node.id.name}(host.grid,true);list.reset();list.draw();return list.canvas;`,
        { allowReturnOutsideFunction: true },
      ).program.body,
    ]),
  );
  // The viewer multiplies quantities at runtime, so it draws the slot renderer's own
  // label pass (and nothing else) over label-free tiles. Idle slots: no animation.
  const pass = quantityPass.node;
  const strokes = [];
  const scrollers = [];
  quantityPass.traverse({
    CallExpression(p) {
      const n = p.node;
      if (key(n.callee) === "strokeText" && t.isIdentifier(n.callee.object))
        strokes.push(n.callee.object.name);
    },
    MemberExpression(p) {
      if (key(p.node) === "scrollTop" && t.isIdentifier(p.node.object))
        scrollers.push(p.node.object.name);
    },
  });
  const contextName = unique([...new Set(strokes)], "quantity label context");
  const scrollerName = unique(
    [...new Set(scrollers)],
    "quantity label scroller",
  );
  if (
    !t.isIdentifier(pass.right) ||
    !t.isArrayPattern(pass.left.declarations?.[0]?.id)
  )
    throw new Error("Unexpected quantity label pass shape");
  const provided = new Set(
    [contextName, scrollerName, pass.right.name].map(
      (name) => quantityPass.scope.getBinding(name).path.node,
    ),
  );
  const clientDeps = new Map();
  const collectingClient = new Set();
  function collectClient(p) {
    p.traverse({
      ReferencedIdentifier(q) {
        const b = q.scope.getBinding(q.node.name);
        if (
          !b ||
          contains(p.node, b.path.node) ||
          provided.has(b.path.node) ||
          clientDeps.has(b.path.node) ||
          collectingClient.has(b.path.node)
        )
          return;
        const replaced = replacements.has(b.path.node);
        let declaration;
        if (replaced)
          declaration = t.variableDeclaration("const", [
            t.variableDeclarator(
              t.identifier(q.node.name),
              replacements.get(b.path.node),
            ),
          ]);
        else if (b.path.isFunctionDeclaration()) declaration = b.path.node;
        else if (b.path.isVariableDeclarator() && b.kind === "const")
          declaration = t.variableDeclaration("const", [b.path.node]);
        else
          throw new Error(
            `Unsupported quantity label dependency: ${q.node.name}`,
          );
        if (!replaced) {
          collectingClient.add(b.path.node);
          collectClient(b.path);
          collectingClient.delete(b.path.node);
        }
        clientDeps.set(b.path.node, declaration);
      },
    });
  }
  collectClient(quantityPass);
  const quantityFunction = parse(
    `function drawQuantity(${contextName},slot){` +
      `${contextName}.${scaleMethod}??=function(s){this.scale(s,s)};` +
      `const ${scrollerName}={scrollTop:0},${pass.right.name}=[[slot,undefined]];}`,
  ).program.body[0];
  quantityFunction.body.body.push(pass);
  const quantityCode = generate(
    t.program([...clientDeps.values(), quantityFunction]),
    { comments: false },
  ).code;
  const exportCode = `globalThis.result={petals:${petalName},rarities:${rarity.node.id.name},recipes:${recipeName},property:${propertyName},draw:${iconBody.node.id.name},label:${iconLabel.node.id.name},paintSlot};`;
  const code = generate(
    t.program([
      ...prefix,
      ...extras.values(),
      ...overrides.map((p) => t.expressionStatement(p.node)),
      factory,
    ]),
    { comments: false },
  ).code;
  const context = vm.createContext({
    Path2D,
    URL,
    URLSearchParams,
    console: { log() {} },
    // Minimal browser surface for the few game initializers pulled in with the
    // renderer dependencies (URL flags, screen size); no DOM is touched.
    window: {
      IS_PROD: true,
      devicePixelRatio: 2,
      location: { search: "" },
      screen: { width: 1280, height: 800 },
      innerWidth: 1280,
      innerHeight: 800,
      clearTimeout() {},
      setTimeout,
    },
    ResizeObserver: class {
      observe() {}
    },
  });
  vm.runInContext(code + "\n" + exportCode, context, {
    timeout: 30_000,
    filename: "extracted-zorr-data.js",
  });
  const data = context.result;
  // Explicit schema checks prevent silently publishing partially extracted recipes.
  if (
    !Array.isArray(data.recipes) ||
    !data.recipes.length ||
    !Array.isArray(data.petals)
  )
    throw new Error("Invalid recipe registry");
  for (const [index, recipe] of data.recipes.entries()) {
    if (recipe.id !== index || !recipe.inputs.length || !recipe.outputs.length)
      throw new Error("Invalid recipe sequence");
    for (const item of [...recipe.inputs, ...recipe.outputs]) {
      if (
        data.petals[item.petal.id] !== item.petal ||
        !Number.isSafeInteger(item.count) ||
        item.count < 1 ||
        typeof item.petal.draw !== "function"
      )
        throw new Error("Invalid recipe item");
    }
  }
  const superRarity = data.rarities.find((r) => r.slug === "super");
  if (!superRarity || !/^#[\da-f]{6}$/i.test(superRarity.color))
    throw new Error("Super rarity was not found");
  return {
    ...data,
    runtimeCode: code + "\n" + exportCode,
    quantityCode,
    superRarity,
    intervalMs: schedule.intervalMs,
    slot,
    rendering: {
      iconSize,
      tileSize,
      font,
      scaleMethod,
      atlasCell: atlasCellField,
    },
    extraction: {
      apiAliases: aliases.size,
      recipeLine: raw.node.loc.start.line,
      rotationLine: schedule.line,
      rendererLine: iconBody.node.loc.start.line,
      labelLine: iconLabel.node.loc.start.line,
      slotRendererLine: listRenderer.node.loc.start.line,
      quantityLine: pass.loc.start.line,
    },
  };
}
