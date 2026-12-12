import globals from "globals";
import tsParser from "@typescript-eslint/parser";
import tsPlugin from "@typescript-eslint/eslint-plugin";

const noTerminalText = {
    selector: "MemberExpression[computed=false][property.name='sendText']",
    message: "Do not reference Terminal.sendText; launch an executable with shellArgs.",
};

const noComputedTerminalText = {
    selector: "MemberExpression[computed=true][property.value='sendText']",
    message: "Do not reference Terminal.sendText; launch an executable with shellArgs.",
};

const noShellOption = {
    selector: "Property[key.name='shell'][value.value=true]",
    message: "Do not enable shell parsing; pass executable arguments separately.",
};

const noComputedShellOption = {
    selector: "Property[key.value='shell'][value.value=true]",
    message: "Do not enable shell parsing; pass executable arguments separately.",
};

const noShellAssignment = {
    selector: "AssignmentExpression[left.type='MemberExpression'][left.property.name='shell'][right.value=true]",
    message: "Do not enable shell parsing; pass executable arguments separately.",
};

const noComputedShellAssignment = {
    selector: "AssignmentExpression[left.type='MemberExpression'][left.computed=true][left.property.value='shell'][right.value=true]",
    message: "Do not enable shell parsing; pass executable arguments separately.",
};

const noDynamicShellOption = {
    selector: "Property[key.name='shell']:not([value.value=false]):matches([value.type='Literal'], [value.type='Identifier'][value.name=/^(?:true|false)$/], [value.type='ConditionalExpression'], [value.type='LogicalExpression'])",
    message: "Set shell to the literal false value or omit it; pass executable arguments separately.",
};

const noDynamicComputedShellOption = {
    selector: "Property[key.value='shell']:not([value.value=false]):matches([value.type='Literal'], [value.type='Identifier'][value.name=/^(?:true|false)$/], [value.type='ConditionalExpression'], [value.type='LogicalExpression'])",
    message: "Set shell to the literal false value or omit it; pass executable arguments separately.",
};

const noDynamicShellAssignment = {
    selector: "AssignmentExpression[left.type='MemberExpression'][left.property.name='shell']:not([right.value=false]):matches([right.type='Literal'], [right.type='Identifier'][right.name=/^(?:true|false)$/], [right.type='ConditionalExpression'], [right.type='LogicalExpression'])",
    message: "Set shell to the literal false value or omit it; pass executable arguments separately.",
};

const noDynamicComputedShellAssignment = {
    selector: "AssignmentExpression[left.type='MemberExpression'][left.computed=true][left.property.value='shell']:not([right.value=false]):matches([right.type='Literal'], [right.type='Identifier'][right.name=/^(?:true|false)$/], [right.type='ConditionalExpression'], [right.type='LogicalExpression'])",
    message: "Set shell to the literal false value or omit it; pass executable arguments separately.",
};

const noNonliteralRequire = {
    selector: "CallExpression[callee.name='require']:not([arguments.0.type='Literal'])",
    message: "Do not dynamically construct module names; command-execution imports must remain statically enforceable.",
};

const noNonliteralDynamicImport = {
    selector: "ImportExpression:not([source.type='Literal'])",
    message: "Do not dynamically construct module names; command-execution imports must remain statically enforceable.",
};

const noNonliteralShellOption = {
    selector: "Property[key.name='shell']:not([value.value=false]):not([value.type='Identifier'][value.name='shell'])",
    message: "Set process shell options to the literal false value; pass executable arguments separately.",
};

const noNonliteralComputedShellOption = {
    selector: "Property[key.value='shell']:not([value.value=false]):not([value.type='Identifier'][value.name='shell'])",
    message: "Set process shell options to the literal false value; pass executable arguments separately.",
};

const noNonliteralShellAssignment = {
    selector: "AssignmentExpression[left.type='MemberExpression'][left.property.name='shell'][left.object.type!='ThisExpression']:not([right.value=false])",
    message: "Set process shell options to the literal false value; pass executable arguments separately.",
};

const noNonliteralComputedShellAssignment = {
    selector: "AssignmentExpression[left.type='MemberExpression'][left.computed=true][left.property.value='shell'][left.object.type!='ThisExpression']:not([right.value=false])",
    message: "Set process shell options to the literal false value; pass executable arguments separately.",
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
            },
        },
        plugins: {
            "@typescript-eslint": tsPlugin,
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
                noShellOption,
                noComputedShellOption,
                noShellAssignment,
                noComputedShellAssignment,
                noDynamicShellOption,
                noDynamicComputedShellOption,
                noDynamicShellAssignment,
                noDynamicComputedShellAssignment,
                noNonliteralRequire,
                noNonliteralDynamicImport,
                noNonliteralShellOption,
                noNonliteralComputedShellOption,
                noNonliteralShellAssignment,
                noNonliteralComputedShellAssignment,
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
        },
        rules: {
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
                noShellOption,
                noComputedShellOption,
                noShellAssignment,
                noComputedShellAssignment,
                noDynamicShellOption,
                noDynamicComputedShellOption,
                noDynamicShellAssignment,
                noDynamicComputedShellAssignment,
                noNonliteralRequire,
                noNonliteralDynamicImport,
                noNonliteralShellOption,
                noNonliteralComputedShellOption,
                noNonliteralShellAssignment,
                noNonliteralComputedShellAssignment,
                noCommonJsChildProcess,
                noCommonJsShellJs,
                noDynamicChildProcess,
                noDynamicShellJs,
            ],
        },
    },
];
