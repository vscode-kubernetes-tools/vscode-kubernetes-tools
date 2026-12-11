// eslint-disable-next-line @typescript-eslint/no-var-requires
const fs = require("fs");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const path = require("path");

const htmlTemplatePath = path.resolve(__dirname, "./app/index.html");
// The static template only needs fixed bundle tags, so emit it without an HTML processing dependency chain.
const emitHtmlPlugin = {
  apply(compiler) {
    compiler.hooks.thisCompilation.tap("EmitLogViewHtml", (compilation) => {
      compilation.fileDependencies.add(htmlTemplatePath);
      compilation.hooks.processAssets.tap(
        {
          name: "EmitLogViewHtml",
          stage: compiler.webpack.Compilation.PROCESS_ASSETS_STAGE_SUMMARIZE
        },
        () => {
          const scripts = ["ansiToHtml.js", "index.js", "webviewElements.js"]
            .map((file) => `<script defer src="${file}"></script>`)
            .join("");
          const html = fs.readFileSync(htmlTemplatePath, "utf8").replace("</head>", `${scripts}</head>`);
          compilation.emitAsset("index.html", new compiler.webpack.sources.RawSource(html), { minimized: true });
        }
      );
    });
  }
};

module.exports = {
  entry: {
    ansiToHtml: [
      "./node_modules/ansi-to-html/lib/ansi_to_html.js"
    ],
    index: "./src/components/logs/app/main.js",
    webviewElements: [
      "./node_modules/@bendera/vscode-webview-elements/dist/bundled.js"
    ],
  },
  output: {
    path: path.resolve(__dirname, '..', '..', '..', 'dist', 'logView'),
    clean: true
  },
  devtool: "eval-source-map",
  resolve: {
    extensions: [".js", ".ts", ".json"]
  },
  module: {
    rules: [
        {
            test: /\.(ts|tsx)$/,
            loader: "ts-loader",
            options: {}
        }
    ]
  },
  performance: {
    hints: false
  },
  plugins: [
    emitHtmlPlugin
  ]
};
