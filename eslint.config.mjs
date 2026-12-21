import globals from "globals";
import tsParser from "@typescript-eslint/parser";
import tsPlugin from "@typescript-eslint/eslint-plugin";
import { getPropertyName, getStaticValue } from "@eslint-community/eslint-utils";
import { fileURLToPath } from "node:url";

const configRoot = fileURLToPath(new URL(".", import.meta.url));
const shellOptionMessage = "Set process shell options to the literal false value or omit them; pass executable arguments separately.";

const commandGuardrails = {
    rules: {
        "no-unverified-shell-option": {
            meta: {
                type: "problem",
                schema: [],
                messages: {
                    unsafe: shellOptionMessage,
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
                    const symbol = type.aliasSymbol || type.getSymbol();
                    return symbol?.getName() === "Shell" && symbol.declarations?.some((declaration) =>
                        declaration.getSourceFile().fileName.replaceAll("\\", "/").endsWith("/src/shell.ts")
                    );
                };
                const checkProperty = (node) => {
                    if (!isShellProperty(node) || !node.value) {
                        return;
                    }
                    const staticValue = getStaticValue(node.value, scope(node));
                    if (staticValue?.value === false || isVerifiedShellService(node.value)) {
                        return;
                    }
                    if (node.type !== "PropertyDefinition" || staticValue?.value === true) {
                        context.report({ node, messageId: "unsafe" });
                    }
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
                    MethodDefinition(node) {
                        if (node.kind === "get" && isShellProperty(node) && node.value.body.body.some((statement) =>
                            statement.type === "ReturnStatement" && getStaticValue(statement.argument, scope(statement))?.value === true
                        )) {
                            context.report({ node, messageId: "unsafe" });
                        }
                    },
                    Property(node) {
                        if (node.parent.type === "ObjectExpression") {
                            checkProperty(node);
                        }
                    },
                    PropertyDefinition: checkProperty,
                    TSParameterProperty(node) {
                        if (node.parameter.type === "AssignmentPattern" && node.parameter.left.type === "Identifier" &&
                            node.parameter.left.name === "shell" && getStaticValue(node.parameter.right, scope(node))?.value === true) {
                            context.report({ node, messageId: "unsafe" });
                        }
                    },
                };
            },
        },
    },
};

const noTerminalText = {
    selector: "MemberExpression[computed=false][property.name='sendText']",
    message: "Do not reference Terminal.sendText; launch an executable with shellArgs.",
};

const noComputedTerminalText = {
    selector: "MemberExpression[computed=true][property.value='sendText']",
    message: "Do not reference Terminal.sendText; launch an executable with shellArgs.",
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
                noTerminalText,
                noComputedTerminalText,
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
            "no-restricted-imports": "off",
        },
    },
    {
        files: [
            "src/api/implementation/legacy-shell.ts",
        ],
        rules: {
            "no-restricted-imports": "off",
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
                noTerminalText,
                noComputedTerminalText,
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
