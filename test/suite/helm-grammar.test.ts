import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as oniguruma from 'vscode-oniguruma';
import * as textmate from 'vscode-textmate';

const repoRoot = path.resolve(__dirname, '../../..');
const grammarFiles: { [scopeName: string]: string } = {
    'source.helm': path.join(repoRoot, 'syntaxes/helm.tmLanguage.json'),
    'source.helm.template-injection': path.join(repoRoot, 'syntaxes/helm-template.injection.tmLanguage.json'),
};

const ACTION = 'meta.tag.gotpl.instruction';

let grammar: textmate.IGrammar;

async function loadGrammar(): Promise<textmate.IGrammar> {
    const wasm = fs.readFileSync(path.join(path.dirname(require.resolve('vscode-oniguruma')), 'onig.wasm'));
    await oniguruma.loadWASM(wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength) as ArrayBuffer);
    const registry = new textmate.Registry({
        onigLib: Promise.resolve({
            createOnigScanner: (sources: string[]) => new oniguruma.OnigScanner(sources),
            createOnigString: (s: string) => new oniguruma.OnigString(s),
        }),
        loadGrammar: async (scopeName: string) => {
            const file = grammarFiles[scopeName];
            return file ? textmate.parseRawGrammar(fs.readFileSync(file, 'utf8'), file) : null;
        },
        getInjections: (scopeName: string) => scopeName === 'source.helm' ? ['source.helm.template-injection'] : undefined,
    });
    const loaded = await registry.loadGrammar('source.helm');
    assert.ok(loaded, 'the Helm grammar should load');
    return loaded!;
}

// Scopes of the token covering each character, line by line.
function scopesAt(text: string): string[][][] {
    let state = textmate.INITIAL;
    return text.split('\n').map((line) => {
        const result = grammar.tokenizeLine(line, state);
        state = result.ruleStack;
        const perChar: string[][] = [];
        for (const token of result.tokens) {
            for (let i = token.startIndex; i < token.endIndex; i++) {
                perChar[i] = token.scopes;
            }
        }
        return perChar;
    });
}

// Every {{ ... }} in the text is a template action, and the text after its }} is not.
function assertActionsHighlighted(text: string): void {
    const scopes = scopesAt(text);
    text.split('\n').forEach((line, n) => {
        const pattern = /\{\{.*?\}\}/g;
        let match: RegExpExecArray | null;
        while ((match = pattern.exec(line)) !== null) {
            const start = match.index;
            const end = start + match[0].length;
            for (let i = start; i < end; i++) {
                assert.ok(scopes[n][i].includes(ACTION), `line ${n + 1} col ${i + 1} of '${line}' should be in a template action, got ${scopes[n][i].join(' ')}`);
            }
            if (end < line.length && !line.startsWith('{{', end)) {
                assert.ok(!scopes[n][end].includes(ACTION), `line ${n + 1}: the action in '${line}' should end at col ${end}`);
            }
        }
    });
}

suite("Helm grammar", () => {
    suiteSetup(async () => {
        grammar = await loadGrammar();
    });

    test("actions after literal text in a plain scalar (#759)", () => {
        assertActionsHighlighted(
`metadata:
  annotations:
    example.com/good: {{ .Values.a }}-as-well
    example.com/bad: unfortunately-{{ .Values.b }}
    example.com/also.bad: unfortunately-{{ .Values.c }}-either`);
    });

    test("actions after a hyphen (#1190)", () => {
        assertActionsHighlighted(`test: {{ include "foo" . }}{{ if .Values.condition }}-{{ .Values.bar }}{{ end }}`);
    });

    test("actions inside quoted strings", () => {
        assertActionsHighlighted(
`name: "{{ include "x.name" . }}-{{ .Release.Name }}"
single: '{{ .Values.a }}'
image: "{{ .Values.image.repository }}:{{ .Values.image.tag | default .Chart.AppVersion }}"`);
    });

    test("actions inside block scalars, also after a column-0 action", () => {
        assertActionsHighlighted(
`data:
  script.sh: |
    echo "{{ .Values.greeting }}"
{{- if .Values.extra }}
    echo extra {{ printf "%s-%d" .Values.name 3 }}
{{- end }}
  folded: >-
    text {{ .Values.t }}`);
        const scopes = scopesAt(`data:\n  script.sh: |\n    set -e\n{{- if .Values.extra }}\n    echo extra\n{{- end }}`);
        assert.ok(scopes[4][6].some((s) => s.startsWith('string.unquoted.block')), 'the block scalar should continue after a column-0 action');
    });

    test("actions inside YAML comments, which Helm renders too", () => {
        assertActionsHighlighted(`# rendered: {{ .Values.inComment }}`);
    });

    test("actions inside a block scalar's header comment", () => {
        for (const header of ['|', '>-', '|2+']) {
            const text = `script: ${header} # see {{ .Values.note }} here\n  echo {{ .Values.x }}\nnext: value`;
            assertActionsHighlighted(text);
            const scopes = scopesAt(text);
            assert.ok(scopes[0][text.indexOf('see')].includes('comment.line.number-sign.yaml'), 'the header comment is a comment');
            assert.ok(scopes[1][2].includes('string.unquoted.block.yaml'), 'the content is still a block scalar');
            assert.ok(scopes[2][0].includes('entity.name.tag.yaml'), 'the next key keeps its scope');
        }
        const junk = 'script: | junk';
        assert.ok(scopesAt(junk)[0][junk.indexOf('junk')].includes('invalid.illegal.expected-comment-or-newline.yaml'));
    });

    test("actions on a block scalar's header line", () => {
        for (const header of ['| {{- .Values.x | nindent 4 }}', '|- {{ .Values.x }} # why', '>{{ .Values.x }}']) {
            const text = `script: ${header}\n  echo hi\nnext: value`;
            assertActionsHighlighted(text);
            const scopes = scopesAt(text);
            assert.ok(!scopes[0].some((s) => s.some((name) => name.startsWith('invalid.'))), `nothing in '${header}' is invalid`);
            assert.ok(scopes[1][2].includes('string.unquoted.block.yaml'), 'the content is still a block scalar');
            assert.ok(scopes[2][0].includes('entity.name.tag.yaml'), 'the next key keeps its scope');
        }
    });

    test("an action that starts on a block scalar's header line can span lines", () => {
        const text = `script: |- {{ printf "%s"
  .Values.script | nindent 2 }} # why
  echo hi
  echo {{ .Values.x }}
next: value`;
        const lines = text.split('\n');
        const scopes = scopesAt(text);
        const close = lines[1].indexOf('}}') + 2;
        for (let i = lines[0].indexOf('{{'); i < lines[0].length; i++) {
            assert.ok(scopes[0][i].includes(ACTION), `header col ${i + 1}`);
        }
        for (let i = 0; i < close; i++) {
            assert.ok(scopes[1][i].includes(ACTION), `continuation col ${i + 1}`);
        }
        assert.ok(!scopes[1][close].includes(ACTION), 'the action closes');
        assert.ok(scopes[1][lines[1].indexOf('why')].includes('comment.line.number-sign.yaml'));
        assert.ok(scopes[2][2].includes('string.unquoted.block.yaml'), 'the content is a block scalar');
        assert.ok(scopes[3][lines[3].indexOf('{{')].includes(ACTION));
        assert.ok(scopes[4][0].includes('entity.name.tag.yaml'), 'the next key keeps its scope');
    });

    test("braces in strings or comments don't end a block scalar's header early", () => {
        for (const header of [
            '| {{ print "}}"\n  | nindent 2 }}',
            '| {{ print `}}`\n  | nindent 2 }}',
            '| {{ .Values.x }} {{ print "}}"\n  | nindent 2 }} # why',
            '| # see {{ .Values.x\n  | quote }} here',
            '| # see {{ print "}}"\n  | quote }} here',
        ]) {
            const text = `script: ${header}\n  echo hi\nnext: value`;
            const scopes = scopesAt(text);
            const continuation = text.split('\n')[1];
            const close = continuation.indexOf('}}') + 2;
            for (let i = 0; i < close; i++) {
                assert.ok(scopes[1][i].includes(ACTION), `'${header}': continuation col ${i + 1}`);
            }
            if (close < continuation.length) {
                assert.ok(!scopes[1][close].includes(ACTION), `'${header}': the action closes`);
                assert.ok(scopes[1][continuation.length - 1].includes('comment.line.number-sign.yaml'), `'${header}': the comment continues`);
            }
            assert.ok(scopes[2][2].includes('string.unquoted.block.yaml'), `'${header}': the content is a block scalar`);
            assert.ok(scopes[3][0].includes('entity.name.tag.yaml'), `'${header}': the next key keeps its scope`);
        }
    });

    test("a key after a block scalar that holds only a column-0 action stays a key", () => {
        const text = 'data:\n  script: |\n{{ include "x" . | indent 4 }}\n  next: value';
        assertActionsHighlighted(text);
        assert.ok(scopesAt(text)[3][2].includes('entity.name.tag.yaml'));
    });

    test("YAML right after a column-0 action ends a block scalar", () => {
        for (const action of ['{{/* next resource */}}', '{{ if .Values.a }}{{ .Values.b }}', '{{/* next\n  resource */}}']) {
            const text = `data:\n  script: |\n    echo hi\n${action}kind: ConfigMap\nmetadata:\n  name: example`;
            const lines = text.split('\n');
            const n = lines.findIndex((line) => line.includes('kind'));
            const scopes = scopesAt(text);
            assert.ok(scopes[n][lines[n].indexOf('}}')].includes(ACTION), `'${action}' is an action`);
            assert.ok(scopes[n][lines[n].indexOf('kind')].includes('entity.name.tag.yaml'), `the key after '${action}' is a key`);
            assert.ok(!scopes[n][lines[n].length - 1].includes('string.unquoted.block.yaml'), `the block scalar ends after '${action}'`);
            assert.ok(scopes[n + 1][0].includes('entity.name.tag.yaml'), 'the next key keeps its scope');
        }
    });

    test("other text after an action stays in the block scalar", () => {
        for (const line of ['    {{ .Values.a }}key: value', '    echo {{ .Values.a }}-b', '{{ if .Values.a }}    echo {{ .Values.b }}-c', '    echo {{ .Values.a\n  | quote }}-b']) {
            const text = `script: |\n    echo hi\n${line}\n    echo bye\nnext: value`;
            const lines = text.split('\n');
            const scopes = scopesAt(text);
            const last = lines.length - 3;
            assert.ok(scopes[last][lines[last].length - 1].includes('string.unquoted.block.yaml'), `the text after the action in '${line}'`);
            assert.ok(scopes[last + 1][4].includes('string.unquoted.block.yaml'), `the line after '${line}'`);
            assert.ok(scopes[last + 2][0].includes('entity.name.tag.yaml'), 'the next key keeps its scope');
        }
    });

    test("a block scalar can start with a blank line", () => {
        const scopes = scopesAt('data:\n  script: |\n\n    echo hi\n  next: value');
        assert.ok(scopes[3][4].includes('string.unquoted.block.yaml'));
        assert.ok(scopes[4][2].includes('entity.name.tag.yaml'));
    });

    test("backtick raw strings keep braces inside them", () => {
        const text = 'alert: {{ `{{ $labels.instance }} is down` }}';
        const scopes = scopesAt(text);
        const inner = text.indexOf('{{ $labels');
        assert.ok(scopes[0][inner].includes('string.quoted.raw.helm'), 'braces inside a raw string are part of the string');
        assert.ok(!scopes[0][text.length - 1].includes('string.quoted.raw.helm'), 'the action closes after the raw string');
        assert.ok(scopes[0][text.length - 1].includes(ACTION));
    });

    test("character literals cannot open a string, including escapes", () => {
        const text = `name: "{{ printf "%c" '\`' }}"
next: value
quote: {{ printf "%c%c%c" '"' '\\'' '\\x60' }}
after: value`;
        assertActionsHighlighted(text);
        const scopes = scopesAt(text);
        const backtick = text.split('\n')[0].indexOf("'`'");
        assert.ok(scopes[0][backtick + 1].includes('string.quoted.rune.helm'), 'the backtick is part of the character literal');
        assert.ok(scopes[1][0].includes('entity.name.tag.yaml'), 'the key after the action keeps its scope');
        assert.ok(!scopes[1][0].includes(ACTION), 'the action closed on the line before');
        assert.ok(scopes[3][0].includes('entity.name.tag.yaml'), 'escaped character literals close too');
    });

    test("keys and plain values around actions stay YAML", () => {
        const scopes = scopesAt(`plain: repo/{{ .Values.name }}\nafter: value`);
        assert.ok(scopes[0][0].includes('entity.name.tag.yaml'));
        assert.ok(scopes[0][7].includes('string.unquoted.plain.out.yaml'));
        assert.ok(scopes[1][0].includes('entity.name.tag.yaml'));
        assert.ok(scopes[1][7].includes('string.unquoted.plain.out.yaml'));
    });

    suite("scopes inside actions", () => {
        // Scopes at the first occurrence of `needle` in a one-line `line`, `offset` characters into it.
        function scopeOf(line: string, needle: string, offset = 0): string[] {
            const column = line.indexOf(needle);
            assert.ok(column >= 0, `'${needle}' should be in '${line}'`);
            return scopesAt(line)[0][column + offset];
        }

        test("named templates stay keyword.control, with their own sub-scope and their name tagged", () => {
            const line = '{{ include "chart.labels" . }}{{ define "chart.name" }}{{ template "x" . }}{{ block "y" . }}{{ end }}';
            for (const word of ['include', 'define', 'template', 'block']) {
                assert.ok(scopeOf(line, word).includes('keyword.control.helm.template'), word);
            }
            const name = scopeOf(line, 'chart.labels');
            assert.ok(name.includes('entity.name.function.template.helm'));
            assert.ok(name.includes('string.quoted.double.helm'), 'the name is still a string, so themes keep its colour');
            assert.ok(scopeOf(line, 'end').includes('keyword.control.helm'));
        });

        test("template names as raw strings or on the next line", () => {
            const raw = scopeOf('{{ define `chart.labels` }}', 'chart.labels');
            assert.ok(raw.includes('entity.name.function.template.helm'));
            assert.ok(raw.includes('string.quoted.raw.helm'));
            const text = 'a: {{ include\n  "chart.labels" . }}\nb: value';
            const scopes = scopesAt(text);
            assert.ok(scopes[1][text.split('\n')[1].indexOf('chart')].includes('entity.name.function.template.helm'));
            assertActionsHighlighted(text);
            assert.ok(scopes[2][0].includes('entity.name.tag.yaml'));
            const split = 'a: {{ include `chart\nlabels` . }}\nb: value';
            const splitScopes = scopesAt(split);
            for (const [line, column] of [[0, split.indexOf('chart')], [1, 0]]) {
                assert.ok(splitScopes[line][column].includes('entity.name.function.template.helm'), 'a raw name can span lines');
                assert.ok(splitScopes[line][column].includes('string.quoted.raw.helm'));
            }
            assert.ok(!splitScopes[1]['labels` '.length].includes('string.quoted.raw.helm'), 'the raw name closes at its backtick');
            assert.ok(splitScopes[2][0].includes('entity.name.tag.yaml'));
            assert.ok(!splitScopes[2][0].includes(ACTION));
            const dynamic = '{{ include $name . }}';
            assert.ok(!scopeOf(dynamic, '$name').includes('entity.name.function.template.helm'), 'a variable is not a literal name');
            assert.ok(scopeOf(dynamic, '$name').includes('variable.other.userVariable'));
        });

        test("control flow includes break and continue", () => {
            const line = '{{ range .Values.items }}{{ if .skip }}{{ continue }}{{ else }}{{ break }}{{ end }}{{ end }}';
            for (const word of ['range', 'if', 'continue', 'else', 'break', 'end']) {
                assert.ok(scopeOf(line, word).includes('keyword.control.helm'), word);
            }
        });

        test("logical and comparison functions", () => {
            const line = '{{ if and .Values.a (or (eq .Values.mode "x") (not .Values.off)) (ne 1 2) (lt 1 2) (ge 2 1) }}';
            for (const word of ['and', 'or', 'not']) {
                assert.ok(scopeOf(line, word).includes('keyword.operator.logical.helm'), word);
            }
            for (const word of ['eq', 'ne', 'lt', 'ge']) {
                assert.ok(scopeOf(line, `(${word} `, 1).includes('keyword.operator.comparison.helm'), word);
            }
        });

        test("Go and Helm built-in functions", () => {
            const line = '{{ printf "%s" (len .Values.list) | tpl . | toYaml | required "x" }}{{ lookup "v1" "Pod" "" "" }}'
                + '{{ toYamlPretty . | mustToJson | fromToml | durationSeconds }}';
            assert.ok(scopeOf(line, 'printf').includes('support.function.builtin.helm'));
            assert.ok(scopeOf(line, 'len').includes('support.function.builtin.helm'));
            for (const word of ['tpl', 'toYaml', 'required', 'lookup', 'toYamlPretty', 'mustToJson', 'fromToml', 'durationSeconds']) {
                assert.ok(scopeOf(line, word).includes('support.function.helm'), word);
            }
            assert.ok(scopeOf('{{ .Values.x | nindent 4 }}', 'nindent').includes('support.function.sprig'), 'Sprig functions keep their scope');
            assert.ok(scopeOf('{{ .Values.x | toJson }}', 'toJson').includes('support.function.sprig'), 'toJson keeps its Sprig scope');
        });

        test("parentheses, constants, bare $ and =", () => {
            const line = '{{ $ok = (default true .Values.on) }}{{ if eq $.Values.x nil }}{{ end }}';
            assert.ok(scopeOf(line, '(').includes('punctuation.section.parens.begin.helm'));
            assert.ok(scopeOf(line, ')').includes('punctuation.section.parens.end.helm'));
            assert.ok(scopeOf(line, 'true').includes('constant.language.helm'));
            assert.ok(scopeOf(line, 'nil').includes('constant.language.helm'));
            assert.ok(scopeOf(line, '$.').includes('variable.other.userVariable'));
            assert.ok(scopeOf(line, ' = ', 1).includes('keyword.operator.assignment'));
        });

        test("an unclosed parenthesis still ends with its action", () => {
            const text = 'a: {{ (default "x" .Values.y }}\nb: value';
            assertActionsHighlighted(text);
            assert.ok(scopesAt(text)[1][0].includes('entity.name.tag.yaml'));
        });
    });
});
