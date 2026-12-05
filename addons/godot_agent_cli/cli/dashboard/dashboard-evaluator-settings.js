(() => {
  const labels={codex:'Codex',claude:'Claude Code',opencode:'OpenCode',pi:'Pi'};
  function value(row) {
    const harness=row.querySelector('[data-evaluator-harness]').value;
    const model=row.querySelector('[data-evaluator-model]').value.trim();
    const reasoning=row.querySelector('[data-evaluator-reasoning]').value;
    return {...(harness && {harness}),...(row.querySelector('[data-evaluator-native]').checked ? {model:null} : model ? {model} : {}),
      ...(reasoning ? {reasoning:reasoning==='native' ? null : reasoning} : {})};
  }
  function refresh(form) {
    const rows=[...form.querySelectorAll('[data-evaluator-stage]')], defaults=value(rows[0]);
    const policy=JSON.parse(form.dataset.evaluatorPolicy), efforts=JSON.parse(form.dataset.evaluatorEfforts);
    for(const row of rows) {
      const override=value(row), harness=override.harness || defaults.harness || 'codex';
      const inherited=override.harness && override.harness!==(defaults.harness || 'codex') ? {} : defaults;
      const chosen={model:null,reasoning:null,...(harness==='codex' && row.dataset.evaluatorStage!=='defaults' ? policy[row.dataset.evaluatorStage] : {}),...inherited,...override};
      const model=row.querySelector('[data-evaluator-model]');
      model.disabled=row.querySelector('[data-evaluator-native]').checked || Boolean(form.dataset.saving);
      if(row.dataset.evaluatorStage!=='defaults') {
        model.placeholder=chosen.model || 'Harness default';
        row.querySelector('[data-evaluator-effective]').textContent=`${labels[harness]} · ${chosen.model || 'harness model default'} · ${chosen.reasoning || 'harness reasoning default'}`;
      }
      const reasoning=row.querySelector('[data-evaluator-reasoning]');
      for(const level of efforts[harness] || []) if(![...reasoning.options].some(option=>option.value===level)) {
        const option=document.createElement('option');option.value=level;option.textContent=level;reasoning.append(option);
      }
      for(const option of reasoning.options) option.disabled=Boolean(option.value && option.value!=='native' && efforts[harness] && !efforts[harness].includes(option.value));
    }
  }
  document.addEventListener('change',event=>{
    const form=event.target.closest?.('form[data-evolution-evaluators]');
    if(!form) return;
    if(event.target.matches('[data-evaluator-harness]')) {
      const changed=event.target.closest('[data-evaluator-stage]');
      for(const row of form.querySelectorAll('[data-evaluator-stage]')) {
        if(row!==changed && !(changed.dataset.evaluatorStage==='defaults' && !row.querySelector('[data-evaluator-harness]').value)) continue;
        row.querySelector('[data-evaluator-model]').value='';row.querySelector('[data-evaluator-native]').checked=false;
        row.querySelector('[data-evaluator-reasoning]').value='';
      }
      form.querySelector('[data-evolution-evaluators-result]').textContent='Model and reasoning overrides reset for the changed harness. Review the effective settings before saving.';
    }
    refresh(form);
  });
  document.addEventListener('input',event=>{const form=event.target.closest?.('form[data-evolution-evaluators]');if(form)refresh(form);});
  document.addEventListener('submit',async event=>{
    const form=event.target.closest?.('form[data-evolution-evaluators]');if(!form)return;
    event.preventDefault();if(form.dataset.saving || !form.reportValidity())return;
    const rows=[...form.querySelectorAll('[data-evaluator-stage]')], result=form.querySelector('[data-evolution-evaluators-result]');
    const body={revision:form.dataset.revision,sandbox:form.elements.namedItem('sandbox').value || null,
      evaluators:{defaults:value(rows[0]),stages:Object.fromEntries(rows.slice(1).map(row=>[row.dataset.evaluatorStage,value(row)]))}};
    const controls=[...form.querySelectorAll('input,select,button')].map(control=>[control,control.disabled]);
    form.dataset.saving='1';controls.forEach(([control])=>{control.disabled=true;});
    result.classList.remove('error');result.textContent='Saving evaluator settings…';
    try {
      const response=await fetch('/evolution/evaluators',{method:'POST',headers:{'Content-Type':'application/json','X-GDLI-Console':document.querySelector('[data-terminal]')?.dataset.token || ''},body:JSON.stringify(body)});
      const data=await response.json();if(!response.ok)throw new Error(data.error || 'Unable to save evaluator settings.');
      for(const settings of document.querySelectorAll('[data-evolution-evaluators],[data-evolution-limits]'))settings.dataset.revision=data.revision;
      result.textContent='Evaluator settings saved. Running jobs keep their settings; future jobs use these selections.';
    } catch(error) {result.classList.add('error');result.textContent=error.message;}
    finally {delete form.dataset.saving;controls.forEach(([control,disabled])=>{control.disabled=disabled;});refresh(form);}
  });
  document.addEventListener('gdli:navigation',()=>document.querySelectorAll('form[data-evolution-evaluators]').forEach(refresh));
  document.querySelectorAll('form[data-evolution-evaluators]').forEach(refresh);
})();
