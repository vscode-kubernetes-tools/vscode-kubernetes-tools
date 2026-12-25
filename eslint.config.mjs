import globals from "globals";
import tsParser from "@typescript-eslint/parser";
import tsPlugin from "@typescript-eslint/eslint-plugin";
import { getPropertyName, getStaticValue } from "@eslint-community/eslint-utils";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import path from "node:path";

const configRoot = fileURLToPath(new URL(".", import.meta.url));
const shellOptionMessage = "Set process shell options to the literal false value or omit them; pass executable arguments separately.";
const forbiddenProcessLoaders = ["getBuiltinModule", "binding", "_linkedBinding"];

const commandGuardrails = {
    rules: {
        "no-command-member-bypass": {
            meta: {
                type: "problem",
                schema: [],
                messages: {
                    terminal: "Do not reference Terminal.sendText; launch an executable with shellArgs.",
                    require: "Do not reference alternate Node loaders; use static imports that enforce command-execution restrictions.",
                    reflective: "Reflective command-member reads require a known safe key and must not capture the reader.",
                },
            },
            create(context) {
                const readers = [Reflect.get, Object.getOwnPropertyDescriptor, Reflect.getOwnPropertyDescriptor];
                const scope = (node) => context.sourceCode.getScope(node);
                const checkName = (node, name) => {
                    if (name === "sendText") {
                        context.report({ node, messageId: "terminal" });
                    }
                    if (["require", "createRequire", "mainModule", ...forbiddenProcessLoaders].includes(name)) {
                        context.report({ node, messageId: "require" });
                    }
                };
                return {
                    CallExpression(node) {
                        if (readers.includes(getStaticValue(node.callee, scope(node))?.value)) {
                            const key = node.arguments[1];
                            const name = key && getStaticValue(key, scope(node));
                            if (!name) { context.report({ node, messageId: "reflective" }); }
                            else { checkName(node, String(name.value)); }
                        }
                    },
                    MemberExpression(node) {
                        checkName(node, getPropertyName(node, context.sourceCode.getScope(node)));
                        if (readers.includes(getStaticValue(node, scope(node))?.value) &&
                            !(node.parent.type === "CallExpression" && node.parent.callee === node)) {
                            context.report({ node, messageId: "reflective" });
                        }
                    },
                    Property(node) {
                        if (node.parent.type === "ObjectPattern") {
                            checkName(node, getPropertyName(node, context.sourceCode.getScope(node)));
                            const binding = node.parent.parent;
                            const source = binding.type === "VariableDeclarator" ? binding.init :
                                binding.type === "AssignmentExpression" ? binding.right : undefined;
                            const object = source && getStaticValue(source, scope(node))?.value;
                            if ((object === Object || object === Reflect) &&
                                readers.includes(object[getPropertyName(node, scope(node))])) {
                                context.report({ node, messageId: "reflective" });
                            }
                        }
                    },
                    Identifier(node) {
                        if (node.name !== "require" || (node.parent.type === "CallExpression" && node.parent.callee === node)) {
                            return;
                        }
                        const reference = context.sourceCode.getScope(node).references.find((candidate) => candidate.identifier === node);
                        if (reference && (!reference.resolved || reference.resolved.defs.length === 0)) {
                            context.report({ node, messageId: "require" });
                        }
                    },
                };
            },
        },
        "explicit-spawn-shell": {
            meta: {
                type: "problem", schema: [],
                messages: { unsafe: "Call spawn/spawnSync directly with an options object ending in literal shell: false; do not capture the primitive." },
            },
            create(context) {
                return {
                    Identifier(node) {
                        const reference = context.sourceCode.getScope(node).references.find((candidate) => candidate.identifier === node);
                        const definition = reference?.resolved?.defs[0];
                        const imported = definition?.node;
                        if (definition?.type !== "ImportBinding" || imported?.type !== "ImportSpecifier" ||
                            !["child_process", "node:child_process"].includes(definition.parent?.source.value) ||
                            !["spawn", "spawnSync"].includes(imported.imported.name || imported.imported.value)) {
                            return;
                        }
                        const call = node.parent;
                        const options = call.type === "CallExpression" && call.callee === node ? call.arguments[2] : undefined;
                        const last = options?.type === "ObjectExpression" ? options.properties.at(-1) : undefined;
                        if (last?.type !== "Property" || last.computed || last.kind !== "init" || last.method ||
                            (last.key.name || last.key.value) !== "shell" || last.value.type !== "Literal" || last.value.value !== false) {
                            context.report({ node, messageId: "unsafe" });
                        }
                    },
                };
            },
        },
        "restricted-command-modules": {
            meta: {
                type: "problem",
                schema: [],
                messages: {
                    loader: "Alternate Node module loaders are prohibited; use statically checked imports.",
                    legacy: "Only released Helm/Kubectl v1 implementations may import the legacy shell adapter at runtime.",
                },
            },
            create(context) {
                const filename = path.resolve(context.filename);
                const adapter = path.join(configRoot, "src/api/implementation/legacy-shell");
                const runtimeAllowed = ["helm", "kubectl"].some((tool) => filename === path.join(configRoot, `src/api/implementation/${tool}/v1.ts`));
                const check = (node, source, typeOnly = false) => {
                    if (typeof source !== "string") {
                        return;
                    }
                    if (["module", "node:module"].includes(source)) {
                        context.report({ node, messageId: "loader" });
                    }
                    const resolved = path.resolve(path.dirname(filename), source).replace(/\.(?:[cm]?js|ts)$/, "");
                    if (resolved === adapter && !runtimeAllowed && !(typeOnly && filename === path.join(configRoot, "src/helm.exec.ts"))) {
                        context.report({ node, messageId: "legacy" });
                    }
                };
                return {
                    ImportDeclaration(node) {
                        if (["process", "node:process"].includes(node.source.value) && node.specifiers.some((specifier) =>
                            specifier.type === "ImportSpecifier" && forbiddenProcessLoaders.includes(specifier.imported.name || specifier.imported.value)
                        )) {
                            context.report({ node, messageId: "loader" });
                        }
                        check(node, node.source.value, node.importKind === "type" || (node.specifiers.length > 0 && node.specifiers.every((specifier) => specifier.importKind === "type")));
                    },
                    ExportNamedDeclaration(node) {
                        if (["process", "node:process"].includes(node.source?.value) && node.specifiers.some((specifier) =>
                            [...forbiddenProcessLoaders, "default"].includes(specifier.local.name || specifier.local.value)
                        )) {
                            context.report({ node, messageId: "loader" });
                        }
                        check(node, node.source?.value);
                    },
                    ExportAllDeclaration(node) {
                        if (["process", "node:process"].includes(node.source.value)) {
                            context.report({ node, messageId: "loader" });
                        }
                        check(node, node.source.value);
                    },
                    ImportExpression(node) { check(node, node.source.value); },
                    TSImportEqualsDeclaration(node) { check(node, node.moduleReference.expression?.value, node.importKind === "type"); },
                    CallExpression(node) {
                        if (node.callee.type === "Identifier" && node.callee.name === "require") {
                            check(node, node.arguments[0]?.value);
                        }
                    },
                };
            },
        },
        "no-unverified-shell-option": {
            meta: {
                type: "problem",
                schema: [],
                messages: {
                    unsafe: shellOptionMessage,
                    reflective: "Do not write shell options reflectively or with an unknown key; use a checked property assignment instead.",
                },
            },
            create(context) {
                const services = context.sourceCode.parserServices;
                const checker = services.program?.getTypeChecker();
                const scope = (node) => context.sourceCode.getScope(node);
                const staticPropertyName = (node) => {
                    if (!node.computed && node.key.type === "Identifier") {
                        return node.key.name;
                    }
                    return getStaticValue(node.key, scope(node))?.value;
                };
                const isShellProperty = (node) => staticPropertyName(node) === "shell";
                const reflectiveWriters = [Object.defineProperty, Reflect.defineProperty, Reflect.set];
                const isShellServiceType = (type) => {
                    const symbol = type.aliasSymbol || type.getSymbol();
                    return symbol?.getName() === "Shell" && symbol.declarations?.some((declaration) =>
                        declaration.getSourceFile().fileName.replaceAll("\\", "/").endsWith("/src/shell.ts")
                    );
                };
                const isVerifiedShellService = (node) => {
                    if (!checker || node.type !== "Identifier") {
                        return false;
                    }
                    const variable = scope(node).references.find((reference) => reference.identifier === node)?.resolved;
                    const trustedDefinition = variable?.defs.length === 1 &&
                        (variable.defs[0].type === "ImportBinding" ||
                            (variable.defs[0].type === "Parameter" && variable.defs[0].name.type === "Identifier"));
                    const written = variable?.references.some((reference) => reference.isWrite());
                    if (!trustedDefinition || written) {
                        return false;
                    }
                    const type = checker.getTypeAtLocation(services.esTreeNodeToTSNodeMap.get(node));
                    return isShellServiceType(type);
                };
                const checkProperty = (node) => {
                    if (!isShellProperty(node) || !node.value) {
                        return;
                    }
                    const staticValue = getStaticValue(node.value, scope(node));
                    if (staticValue?.value === false || isVerifiedShellService(node.value)) {
                        return;
                    }
                    context.report({ node, messageId: "unsafe" });
                };
                const checkAssignmentTarget = (node, allowSafeValue) => {
                    if (["TSAsExpression", "TSNonNullExpression", "TSSatisfiesExpression", "TSTypeAssertion"].includes(node.type)) {
                        checkAssignmentTarget(node.expression, allowSafeValue);
                        return;
                    }
                    if (node.type === "MemberExpression") {
                        if (getPropertyName(node, scope(node)) === "shell" && !allowSafeValue) {
                            context.report({ node, messageId: "unsafe" });
                        }
                        return;
                    }
                    if (node.type === "AssignmentPattern") {
                        checkAssignmentTarget(node.left, false);
                        return;
                    }
                    if (node.type === "ArrayPattern") {
                        node.elements.forEach((element) => element && checkAssignmentTarget(element, false));
                        return;
                    }
                    if (node.type === "ObjectPattern") {
                        node.properties.forEach((property) => {
                            if (property.type === "Property") {
                                checkAssignmentTarget(property.value, false);
                            } else {
                                checkAssignmentTarget(property.argument, false);
                            }
                        });
                    }
                };
                return {
                    CallExpression(node) {
                        // Static evaluation also resolves aliases and computed method
                        // names, without matching a locally shadowed Object/Reflect.
                        const method = getStaticValue(node.callee, scope(node))?.value;
                        if (reflectiveWriters.includes(method)) {
                            const key = node.arguments[1];
                            const name = key && getStaticValue(key, scope(node));
                            if (!name || String(name.value) === "shell") {
                                context.report({ node, messageId: "reflective" });
                            }
                        }
                    },
                    MemberExpression(node) {
                        const method = getStaticValue(node, scope(node))?.value;
                        if (reflectiveWriters.includes(method) &&
                            !(node.parent.type === "CallExpression" && node.parent.callee === node)) {
                            context.report({ node, messageId: "reflective" });
                        }
                    },
                    AssignmentExpression(node) {
                        const allowSafeValue = node.operator === "=" &&
                            (getStaticValue(node.right, scope(node))?.value === false || isVerifiedShellService(node.right));
                        checkAssignmentTarget(node.left, allowSafeValue);
                    },
                    AccessorProperty: checkProperty,
                    ForInStatement(node) {
                        checkAssignmentTarget(node.left, false);
                    },
                    ForOfStatement(node) {
                        checkAssignmentTarget(node.left, false);
                    },
                    "MethodDefinition, TSAbstractMethodDefinition"(node) {
                        if (node.kind === "get" && isShellProperty(node)) {
                            const statements = node.value.body?.body;
                            const statement = statements?.length === 1 ? statements[0] : undefined;
                            if (statement?.type !== "ReturnStatement" || !statement.argument ||
                                getStaticValue(statement.argument, scope(statement))?.value !== false) {
                                context.report({ node, messageId: "unsafe" });
                            }
                        }
                    },
                    Property(node) {
                        if (node.parent.type === "ObjectExpression") {
                            checkProperty(node);
                        } else if (node.parent.type === "ObjectPattern") {
                            const binding = node.parent.parent;
                            const source = binding.type === "VariableDeclarator" ? binding.init :
                                binding.type === "AssignmentExpression" ? binding.right : undefined;
                            const object = source && getStaticValue(source, scope(node))?.value;
                            const key = staticPropertyName(node);
                            if ((object === Object || object === Reflect) &&
                                reflectiveWriters.includes(object[key])) {
                                context.report({ node, messageId: "reflective" });
                            }
                        }
                    },
                    PropertyDefinition: checkProperty,
                    TSParameterProperty(node) {
                        const parameter = node.parameter;
                        const name = parameter.type === "AssignmentPattern" ? parameter.left : parameter;
                        if (name.type !== "Identifier" || name.name !== "shell") {
                            return;
                        }
                        const type = checker?.getTypeAtLocation(services.esTreeNodeToTSNodeMap.get(name));
                        // A safe default alone is insufficient: callers can override it.
                        const falseOnly = type && (type.flags & ts.TypeFlags.BooleanLiteral) && type.intrinsicName === "false";
                        const service = type && isShellServiceType(type);
                        const defaultSafe = parameter.type !== "AssignmentPattern" ||
                            (falseOnly && getStaticValue(parameter.right, scope(node))?.value === false) ||
                            (service && isVerifiedShellService(parameter.right));
                        if (!(falseOnly || service) || !defaultSafe) {
                            context.report({ node, messageId: "unsafe" });
                        }
                    },
                };
            },
        },
    },
};

const noNonliteralRequire = {
    selector: "CallExpression[callee.name='require']:not([arguments.0.type='Literal'])",
    message: "Do not dynamically construct module names; command-execution imports must remain statically enforceable.",
};

const noNonliteralDynamicImport = {
    selector: "ImportExpression:not([source.type='Literal'])",
    message: "Do not dynamically construct module names; command-execution imports must remain statically enforceable.",
};

const noCommonJsChildProcess = {
    selector: "CallExpression[callee.name='require'][arguments.0.value=/^(?:node:)?child_process$/]",
    message: "Centralize process creation in src/process.ts.",
};

const noCommonJsShellJs = {
    selector: "CallExpression[callee.name='require'][arguments.0.value='shelljs']",
    message: "Use src/process.ts with an executable and argument array.",
};

const noImportEqualsChildProcess = {
    selector: "TSImportEqualsDeclaration[moduleReference.type='TSExternalModuleReference'][moduleReference.expression.value=/^(?:node:)?child_process$/]",
    message: "Centralize process creation in src/process.ts.",
};

const noImportEqualsShellJs = {
    selector: "TSImportEqualsDeclaration[moduleReference.type='TSExternalModuleReference'][moduleReference.expression.value='shelljs']",
    message: "Use src/process.ts with an executable and argument array.",
};

const noDynamicChildProcess = {
    selector: "ImportExpression[source.value=/^(?:node:)?child_process$/]",
    message: "Centralize process creation in src/process.ts.",
};

const noDynamicShellJs = {
    selector: "ImportExpression[source.value='shelljs']",
    message: "Use src/process.ts with an executable and argument array.",
};

// Keep the ShellJS ban and restrict process primitives even inside approved boundaries.
const processImports = (allowImportNames) => ["error", {
    paths: [
        { name: "shelljs", message: "Use src/process.ts with an executable and argument array." },
        ...["child_process", "node:child_process"].map((name) => ({
            name,
            allowImportNames,
            message: "Only the reviewed spawn primitives and process types may be imported here.",
        })),
    ],
}];

export default [
    {
        files: ["src/**/*.ts"],
        linterOptions: {
            noInlineConfig: true,
        },
        languageOptions: {
            ecmaVersion: 2015,
            globals: {
                ...globals.es2015,
                ...globals.node,
            },
            parser: tsParser,
            parserOptions: {
                project: "tsconfig.json",
                sourceType: "module",
                tsconfigRootDir: configRoot,
            },
        },
        plugins: {
            "@typescript-eslint": tsPlugin,
            "command-guardrails": commandGuardrails,
        },
        rules: {
            "@typescript-eslint/prefer-for-of": "error",
            "@typescript-eslint/no-unnecessary-boolean-literal-compare": "warn",
            "arrow-parens": [
                "warn",
                "always",
            ],
            "camelcase": "error",
            "curly": [
                "error",
            ],
            "eqeqeq": [
                "error",
                "always",
            ],
            "id-match": "error",
            "no-debugger": "error",
            "no-multiple-empty-lines": "warn",
            "no-trailing-spaces": "warn",
            "no-underscore-dangle": "warn",
            "no-var": "error",
            "prefer-const": "error",
            "prefer-template": "off",
            "quote-props": [
                "error",
                "as-needed",
            ],
            "spaced-comment": "warn",
            "command-guardrails/no-unverified-shell-option": "error",
            "command-guardrails/no-command-member-bypass": "error",
            "command-guardrails/explicit-spawn-shell": "error",
            "command-guardrails/restricted-command-modules": "error",
            "no-restricted-imports": [
                "error",
                {
                    paths: [
                        {
                            name: "shelljs",
                            message: "Use src/process.ts with an executable and argument array.",
                        },
                        {
                            name: "child_process",
                            message: "Centralize process creation in src/process.ts.",
                        },
                        {
                            name: "node:child_process",
                            message: "Centralize process creation in src/process.ts.",
                        },
                    ],
                },
            ],
            "no-restricted-syntax": [
                "error",
                noNonliteralRequire,
                noNonliteralDynamicImport,
                noCommonJsChildProcess,
                noCommonJsShellJs,
                noImportEqualsChildProcess,
                noImportEqualsShellJs,
                noDynamicChildProcess,
                noDynamicShellJs,
            ],
        },
    },
    {
        files: [
            "src/process.ts",
        ],
        rules: {
            "no-restricted-imports": processImports(["spawn", "spawnSync", "ChildProcess", "SpawnOptions", "SpawnSyncOptionsWithStringEncoding"]),
        },
    },
    {
        files: [
            "src/api/implementation/legacy-shell.ts",
        ],
        rules: {
            "no-restricted-imports": processImports(["spawn", "ChildProcess", "SpawnOptions"]),
        },
    },
    {
        files: [
            "src/api/implementation/cluster-explorer/common.ts",
            "src/api/implementation/cluster-explorer/v1_1.ts",
            "src/api/implementation/cluster-explorer/versions.ts",
            "src/api/implementation/configuration/v1_1.ts",
            "src/api/implementation/configuration/versions.ts",
        ],
        rules: {
            camelcase: "off",
        },
    },
    {
        files: ["src/v1.ts"],
        rules: {
            "quote-props": "off",
        },
    },
    {
        files: ["src/**/*.js", "src/**/*.mjs"],
        linterOptions: {
            noInlineConfig: true,
            reportUnusedDisableDirectives: false,
        },
        languageOptions: {
            ecmaVersion: 2022,
            sourceType: "commonjs",
            globals: {
                ...globals.es2021,
                ...globals.node,
                ...globals.browser,
                acquireVsCodeApi: "readonly",
            },
        },
        plugins: {
            "@typescript-eslint": tsPlugin,
            "command-guardrails": commandGuardrails,
        },
        rules: {
            "command-guardrails/no-unverified-shell-option": "error",
            "command-guardrails/no-command-member-bypass": "error",
            "command-guardrails/explicit-spawn-shell": "error",
            "command-guardrails/restricted-command-modules": "error",
            "no-restricted-imports": [
                "error",
                {
                    paths: [
                        { name: "shelljs", message: "Use src/process.ts with an executable and argument array." },
                        { name: "child_process", message: "Centralize process creation in src/process.ts." },
                        { name: "node:child_process", message: "Centralize process creation in src/process.ts." },
                    ],
                },
            ],
            "no-restricted-syntax": [
                "error",
                noNonliteralRequire,
                noNonliteralDynamicImport,
                noCommonJsChildProcess,
                noCommonJsShellJs,
                noDynamicChildProcess,
                noDynamicShellJs,
            ],
        },
    },
];
