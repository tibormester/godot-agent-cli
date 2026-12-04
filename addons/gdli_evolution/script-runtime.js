const {spawnSync} = require('node:child_process');

// Project-authored JS executes in QuickJS compiled to WASM. The guest receives
// JSON values and no host functions, module loader, filesystem or network API.
// A separate process also bounds WASM startup, engine faults and output size.
function runScript(script, events, baseline, compileOnly = false) {
  const input = JSON.stringify({script, events, baseline, compileOnly});
  if (Buffer.byteLength(input) > 8 * 1024 * 1024) throw new Error('Prediction input exceeded 8 MiB');
  const child = spawnSync(process.execPath, [__filename], {input, encoding:'utf8', env:{TZ:'UTC'}, windowsHide:true,
    timeout:5000, maxBuffer:65536});
  if (child.error || child.status !== 0) throw new Error('Prediction runtime failed: ' + (child.error?.message || child.stderr.slice(0, 500)));
  const response = JSON.parse(child.stdout);
  if (response.error) throw new Error(response.error);
  return response.value;
}

async function evaluate({script, events, baseline, compileOnly}) {
  const engine = await require('./vendor/quickjs')();
  const clock = events.length ? Math.max(...events.map(e => Date.parse(e.at))) : 0;
  const source = `(() => {
    "use strict";
    const encode = JSON.stringify;
    const check = Function("events", "baseline", ${JSON.stringify('"use strict";\n' + script)});
    if (${Boolean(compileOnly)}) return "null";
    const NativeDate = Date, clock = ${clock};
    NativeDate.now = () => clock;
    globalThis.Date = new Proxy(NativeDate, {
      apply: () => new NativeDate(clock).toString(),
      construct: (target, args, type) => Reflect.construct(target, args.length ? args : [clock], type)
    });
    NativeDate.prototype.constructor = Date;
    Math.random = undefined;
    const result = encode(check(${JSON.stringify(events)}, ${JSON.stringify(baseline)}));
    if (typeof result !== "string" || result.length > 32768) throw Error("Return at most 32 KiB of JSON");
    return result;
  })()`;
  const deadline = Date.now() + 500;
  return JSON.parse(engine.evalCode(source, {type:'global', memoryLimitBytes:64 * 1024 * 1024,
    maxStackSizeBytes:512 * 1024, shouldInterrupt:() => Date.now() >= deadline}));
}

if (require.main === module) {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => { input += chunk; });
  process.stdin.on('end', async () => {
    try { process.stdout.write(JSON.stringify({value:await evaluate(JSON.parse(input))})); }
    catch (error) { process.stdout.write(JSON.stringify({error:String(error.message || error).slice(0,1000)})); }
  });
}
module.exports = {runScript};
