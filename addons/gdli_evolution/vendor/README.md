# Prediction script runtime

`quickjs.js` embeds the QuickJS WebAssembly interpreter and its JavaScript bindings. GDLI loads it in a disposable Node subprocess for script compilation and evaluation. The shipped bundle is 880,677 bytes with SHA-256 `dd2f89b9041a008fa9498f68b979cfddf3db8368dbd22385091e902d42f6990c`. The upstream source and build details are available in [quickjs-emscripten](https://github.com/justjake/quickjs-emscripten/tree/v0.32.0).

To regenerate, install these exact packages into a temporary build directory.

```sh
npm install --ignore-scripts --no-audit --no-fund --save-exact quickjs-emscripten-core@0.32.0 @jitl/quickjs-singlefile-cjs-release-sync@0.32.0 esbuild@0.28.2
```

Run this build from that directory and copy the output here. Both bundled license files are the respective upstream packages' `LICENSE` files.

```js
require('esbuild').buildSync({
  stdin: {
    contents: "const {newQuickJSWASMModuleFromVariant}=require('quickjs-emscripten-core'); const variant=require('@jitl/quickjs-singlefile-cjs-release-sync').default; module.exports=()=>newQuickJSWASMModuleFromVariant(variant);",
    resolveDir: process.cwd()
  },
  bundle: true, minify: true, platform: 'node', format: 'cjs', target: 'node18', outfile: 'quickjs.js'
});
```
