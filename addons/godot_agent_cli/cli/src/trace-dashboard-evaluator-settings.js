const fs = require('node:fs');
const path = require('node:path');
const {esc} = require('./trace-dashboard-ui');
const controller = root => path.join(root,'addons/gdli_evolution/evaluators.js');

function render(root) {
  if (!fs.existsSync(controller(root))) return '';
  try {
    const api=require(controller(root)), {config,revision}=require(path.join(root,'addons/gdli_evolution/budgets.js')).configuration(root);
    const settings=api.validate(config.evaluators);
    const options=(entries,value)=>entries.map(([id,name])=>`<option value="${esc(id)}"${value===id ? ' selected' : ''}>${esc(name)}</option>`).join('');
    const harnessOptions=Object.entries(api.harnesses).map(([id,name])=>[id,name+(api.available(id) ? '' : ' · not installed')]);
    const row=(stage,name,value)=>{
      const effective=stage==='defaults' ? {harness:value.harness || 'codex'} : api.resolve(settings,stage);
      const efforts=api.efforts[effective.harness] || ['minimal','low','medium','high','xhigh','max','ultra'];
      const reasoning=value.reasoning===null ? 'native' : value.reasoning || '';
      return `<tr data-evaluator-stage="${stage}"><th scope="row">${esc(name)}<span class="row-sub" data-evaluator-effective>${stage==='defaults' ? 'Applies unless a stage overrides it.' : esc(`${api.harnesses[effective.harness]} · ${effective.model || 'harness model default'} · ${effective.reasoning || 'harness reasoning default'}`)}</span></th>
        <td data-label="Harness"><select aria-label="${esc(name)} harness" data-evaluator-harness>${options(stage==='defaults' ? harnessOptions : [['','Use all-stage setting'],...harnessOptions],value.harness || (stage==='defaults' ? 'codex' : ''))}</select></td>
        <td data-label="Model"><input aria-label="${esc(name)} model" data-evaluator-model maxlength="200" value="${esc(value.model || '')}" placeholder="${esc(stage==='defaults' ? 'Stage recommendations' : effective.model || 'Harness default')}"${value.model===null ? ' disabled' : ''}>
          <label class="evaluator-native"><input type="checkbox" data-evaluator-native${value.model===null ? ' checked' : ''}> Harness default</label></td>
        <td data-label="Reasoning"><select aria-label="${esc(name)} reasoning" data-evaluator-reasoning>${options([['',stage==='defaults' ? 'Stage recommendations' : 'Use inherited setting'],['native','Harness default'],...efforts.map(value=>[value,value]),...(!['native','',...efforts].includes(reasoning) ? [[reasoning,reasoning]] : [])],reasoning)}</select></td></tr>`;
    };
    return `<details class="panel evolution-settings"><summary>Evaluator models and harnesses</summary><div class="evolution-settings-body">
      <p>Choose a harness for all stages, or override individual stages. Blank model fields inherit the stage recommendation or all-stage setting. Non-Codex harnesses use their own model defaults unless you specify one.</p>
      ${config.runner ? '<p class="notice">This project uses a custom runner. It takes precedence over these harness settings until removed from the project configuration.</p>' : ''}
      <form data-evolution-evaluators data-revision="${revision}" data-evaluator-policy="${esc(JSON.stringify(api.policy))}" data-evaluator-efforts="${esc(JSON.stringify(api.efforts))}">
        <div class="table-scroll"><table class="data-table evaluator-settings-table"><thead><tr><th>Stage</th><th>Harness</th><th>Model</th><th>Reasoning / variant</th></tr></thead><tbody>
        ${row('defaults','All stages',settings.defaults)}${Object.entries(api.stages).map(([stage,name])=>row(stage,name,settings.stages[stage] || {})).join('')}</tbody></table></div>
        <label class="evaluator-access">Execution access<select name="sandbox">${options([['','Stage defaults'],['read-only','Read-only'],['workspace-write','Workspace sandbox (Codex / current Claude Code)'],['danger-full-access','Full host access']],config.execution?.sandbox || '')}</select></label>
        <p class="meta">Claude Code workspace execution requires version 2.1.285 or newer on macOS, Linux or WSL2. OpenCode and Pi use read-only tools or explicit full host access; OpenCode directory permissions do not sandbox arbitrary shell commands. Prediction judging always stays evidence-only. Provider authentication is managed by each installed CLI.</p>
        <button class="button" type="submit">Save evaluator settings</button><p role="status" data-evolution-evaluators-result></p>
      </form></div></details>`;
  } catch(error) {return `<p class="error">Evaluator settings: ${esc(error.message)}</p>`;}
}
async function save(root,input) {
  if (!fs.existsSync(controller(root))) throw Object.assign(new Error('Update GDLI Evolution to configure evaluator harnesses.'),{statusCode:409});
  return require(controller(root)).save(root,input);
}
module.exports={render,save};
