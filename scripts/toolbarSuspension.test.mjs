import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'rolldown/experimental';
import i18next from 'i18next';
import { runner } from './reactHookDriver.mjs';
import { createTestI18n } from './i18nTestSetup.mjs';

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('.') && context.parentURL?.includes('/src/')) {
      const base = new URL(specifier, context.parentURL);
      for (const extension of ['', '.js', '.jsx']) {
        if (existsSync(fileURLToPath(base) + extension)) return next(base.href + extension, context);
      }
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true };
    if (url.endsWith('.jsx')) return {
      format: 'module', shortCircuit: true,
      source: `import * as InteractionReact from '${new URL('../node_modules/react/index.js', import.meta.url).href}';\n`
        + transformSync(fileURLToPath(url), readFileSync(fileURLToPath(url), 'utf8'), {
          jsx: { runtime: 'classic', pragma: 'InteractionReact.createElement', pragmaFrag: 'InteractionReact.Fragment' },
        }).code,
    };
    return next(url, context);
  },
});

const { Toolbar } = await import('../src/components/layout/Toolbar.jsx');
const { Tooltip } = await import('../src/components/common/Tooltip.jsx');
const { buildToolbarInventory } = await import('../src/store/toolbarModel.js');

test('suspension keeps the full translated live status and tooltip when its visual text shrinks', async () => {
  await i18next.init({ ...createTestI18n().options, initAsync: false });
  for (const language of ['fr', 'en', 'it']) {
    await i18next.changeLanguage(language);
    for (const suspensionNotice of [null, 'common:toolbar.gesture.suspended', 'common:toolbar.export.suspended']) {
      const hook = runner(() => Toolbar({ inventory: buildToolbarInventory({ workspaceMode: 'advanced' }), suspensionNotice }));
      try {
        const toolbar = hook.render();
        const notice = toolbar.props.children[1].props.children[1];
        assert.equal(toolbar.props.className.includes('has-suspension-notice'), Boolean(suspensionNotice));
        if (!suspensionNotice) { assert.equal(notice, null); continue; }
        const text = i18next.t(suspensionNotice);
        assert.equal(notice.type, Tooltip);
        assert.equal(notice.props.asChild, true);
        assert.equal(notice.props.text, text);
        const status = notice.props.children;
        assert.equal(status.props.role, 'status');
        assert.equal(status.props['aria-live'], 'polite');
        // Le texte entier reste le contenu lu de la région vivante, comme avant la troncature visuelle.
        assert.equal(status.props['aria-label'], undefined);
        assert.equal(status.props.tabIndex, 0);
        assert.ok(status.props.children[0]);
        assert.equal(status.props.children[1].props.children, text);
        assert.equal(status.props.children[1].props['aria-hidden'], undefined);
      } finally { hook.unmount(); }
    }
  }
});
