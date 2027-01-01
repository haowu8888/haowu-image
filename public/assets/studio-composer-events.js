import { $ } from './ui.js';

export function bindComposer({ state, promptEl, ...actions }) {
  promptEl.addEventListener('input', () => {
    state.lastRandomPrompt = null;
    actions.updateCost();
    actions.saveDraft();
  });
  promptEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) actions.generate();
  });
  $('#randomPrompt').onclick = actions.rollPrompt;
  $('#clearPrompt').onclick = () => {
    clearTimeout(state.undoTimer);
    $('#undoPrompt')?.remove();
    promptEl.value = '';
    state.remixOf = null;
    state.lastRandomPrompt = null;
    $('#isPublic').checked = false;
    actions.updatePrivacy();
    actions.updateCost();
    actions.saveDraft();
    promptEl.focus();
  };
  bindChoices(state, actions);

  $('#noText').onchange = actions.saveDraft;
  $('#isPublic').onchange = actions.updatePrivacy;
  actions.updatePrivacy();
  $('#enhance').onclick = actions.enhance;
  $('#go').onclick = actions.generate;
}

function bindChoices(state, actions) {
  $('#showStyles').onclick = (event) => {
    const toggle = event.currentTarget;
    toggle.setAttribute('aria-expanded', toggle.getAttribute('aria-expanded') !== 'true');
    actions.renderStyles();
  };
  $('#styles').onclick = (e) => {
    const b = e.target.closest('[data-style]');
    if (!b) return;
    state.styleId = b.dataset.style;
    actions.renderStyles();
    $(`[data-style="${CSS.escape(state.styleId)}"]`).focus({ preventScroll: true });
    actions.saveDraft();
  };
  $('#ratios').onclick = (e) => {
    const b = e.target.closest('[data-ratio]');
    if (!b) return;
    state.ratio = b.dataset.ratio;
    actions.renderComposer();
    $(`[data-ratio="${CSS.escape(state.ratio)}"]`).focus({ preventScroll: true });
    actions.saveDraft();
  };
  $('#counts').onclick = (e) => {
    const b = e.target.closest('[data-count]');
    if (!b) return;
    state.count = Number(b.dataset.count);
    actions.renderComposer();
    $(`[data-count="${state.count}"]`).focus({ preventScroll: true });
    actions.saveDraft();
  };
}
